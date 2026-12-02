/*
  Who may bet.

  Rules, checked before a bet is accepted:
    1. a listed wallet can never bet (static, no network)
    2. a wallet on the block list can never bet
    3. the wallet needs history: its oldest transaction must be at least GATE_MIN_AGE_DAYS old
    4. the wallet must not be funded, within GATE_HOPS hops, from a listed wallet. The funding graph is walked
       backwards: the oldest few transactions of the wallet show who sent it SOL, and the same is done for each
       of those senders. Exchange and bot addresses (a full page of signatures) are not walked, because they fund everyone.
  Rules 3 and 4 need the chain, so they run once per wallet before its first bet and the verdict is cached
  (wallet_checks). placeBet itself never touches the network: it only reads the cached verdict, so a bet can not
  slip through while a check is pending. A failed check fails closed.

  What this can not see: a listed wallet that funds a bettor through an exchange, through more hops than GATE_HOPS,
  or through a long lived wallet with thousands of signatures. Held payouts (gate/flags.ts) are the second line.
*/
import type { DB } from "../db.ts";
import * as q from "../db/queries.ts";
import { config } from "../config.ts";
import { KOL_BY_WALLET } from "../kols.ts";
import { HttpError } from "../escrow/index.ts";
import type { SigInfo } from "../watcher/rpc.ts";

export interface GateRpc {
  signatures(address: string, opts?: { limit?: number; before?: string }): Promise<SigInfo[]>;
  transaction(signature: string): Promise<any>;
}

const NOT_ELIGIBLE = "This wallet isn't eligible to bet.";
const PAGE = 1000;
const MAX_PAGES = 3;

/* ---------- pure parts ---------- */

/* accounts whose SOL went down in a tx that sent SOL to `wallet`, with how much, largest first */
export function fundersOf(tx: any, wallet: string, minLamports: number): { address: string; lamports: number }[] {
  if (!tx || tx.meta?.err) return [];
  const keys: string[] = [...(tx.transaction?.message?.accountKeys ?? []).map((k: any) => (typeof k === "string" ? k : k.pubkey)),
    ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];
  const i = keys.indexOf(wallet);
  const pre: number[] = tx.meta?.preBalances ?? [], post: number[] = tx.meta?.postBalances ?? [];
  if (i < 0 || post[i] === undefined || post[i] - pre[i] < minLamports) return [];
  const out: { address: string; lamports: number }[] = [];
  keys.forEach((k, j) => { const d = (pre[j] ?? 0) - (post[j] ?? 0); if (j !== i && d > 0) out.push({ address: k, lamports: d }); });
  return out.sort((a, b) => b.lamports - a.lamports);
}

/* ---------- chain parts ---------- */

type History = { sigs: SigInfo[]; complete: boolean; hub: boolean };
async function history(rpc: GateRpc, address: string): Promise<History> {
  const sigs: SigInfo[] = [];
  let before: string | undefined, complete = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await rpc.signatures(address, { limit: PAGE, ...(before ? { before } : {}) });
    sigs.push(...r);
    if (r.length < PAGE) { complete = true; break; }
    before = r[r.length - 1].signature;
  }
  return { sigs, complete, hub: sigs.length >= config.gate.hubSigs };
}

/* who sent this address SOL, read from its oldest transactions */
async function funding(rpc: GateRpc, address: string, h: History) {
  const oldest = h.sigs.filter((s) => !s.err).slice(-config.gate.txPerAddress).reverse();
  const found = new Map<string, number>();
  for (const s of oldest) {
    const t = await rpc.transaction(s.signature);
    for (const f of fundersOf(t, address, config.gate.minFundingLamports)) found.set(f.address, Math.max(found.get(f.address) ?? 0, f.lamports));
  }
  return [...found].sort((a, b) => b[1] - a[1]).slice(0, config.gate.branch).map(([a]) => a);
}

export type Verdict = { verdict: q.WalletCheck["verdict"]; reason: string | null; firstTxTime: number | null; funders: { address: string; hop: number }[] };

export async function checkOnChain(rpc: GateRpc, wallet: string, now = Date.now()): Promise<Verdict> {
  if (KOL_BY_WALLET.has(wallet)) return { verdict: "kol", reason: "listed wallet", firstTxTime: null, funders: [] };
  const h = await history(rpc, wallet);
  const real = h.sigs.filter((s) => s.blockTime);
  if (!real.length) return { verdict: "fresh", reason: "no transaction history", firstTxTime: null, funders: [] };
  const oldest = real[real.length - 1];
  const firstMs = (oldest.blockTime as number) * 1000;
  const ageOk = now - firstMs >= config.gate.minWalletAgeDays * 86400_000;
  if (!ageOk) return { verdict: "fresh", reason: `first transaction ${Math.floor((now - firstMs) / 86400_000)} days ago`, firstTxTime: firstMs, funders: [] };
  /* a wallet with thousands of signatures is an established wallet: its first transactions are out of reach, so the funding walk is skipped */
  const funders: { address: string; hop: number }[] = [];
  if (h.complete && !h.hub) {
    let frontier = [{ address: wallet, h }];
    for (let hop = 1; hop <= config.gate.hops; hop++) {
      const next: { address: string; h: History }[] = [];
      for (const node of frontier) {
        for (const f of await funding(rpc, node.address, node.h)) {
          if (f === wallet || funders.some((x) => x.address === f)) continue;
          funders.push({ address: f, hop });
          const k = KOL_BY_WALLET.get(f);
          if (k) return { verdict: "linked", reason: `funded by a listed wallet at hop ${hop}`, firstTxTime: firstMs, funders };
          if (hop < config.gate.hops) {
            const fh = await history(rpc, f);
            if (!fh.hub && fh.complete) next.push({ address: f, h: fh });
          }
        }
      }
      frontier = next;
      if (!frontier.length) break;
    }
  }
  return { verdict: "ok", reason: null, firstTxTime: firstMs, funders };
}

/* ---------- the gate ---------- */

const inflight = new Map<string, Promise<q.WalletCheck>>();
const recent: number[] = [];

function fresh(c: q.WalletCheck | undefined, now: number) {
  if (!c) return false;
  const ttl = c.verdict === "ok" ? config.gate.okTtlHours * 3600_000 : config.gate.retryMinutes * 60_000;
  return now - c.checked_at < ttl;
}

/* Runs the check if there is no fresh verdict, then throws unless the wallet may bet. Called by the API before placeBet. */
export async function ensureEligible(db: DB, rpc: GateRpc, wallet: string, now = Date.now()): Promise<void> {
  if (config.gate.mode === "off") return;
  assertStatic(db, wallet);
  if (config.gate.mode === "static") return;
  let c = q.getWalletCheck(db, wallet);
  if (!fresh(c, now)) {
    let p = inflight.get(wallet);
    if (!p) {
      while (recent.length && now - recent[0] > 60_000) recent.shift();
      if (recent.length >= config.gate.maxChecksPerMinute) throw new HttpError(429, "Lots of new wallets right now. Try again in a minute.");
      recent.push(now);
      p = (async () => {
        const v = await checkOnChain(rpc, wallet, now);
        q.putWalletCheck(db, { wallet, verdict: v.verdict, reason: v.reason, first_tx_time: v.firstTxTime, funders: JSON.stringify(v.funders), checked_at: Date.now() });
        if (v.verdict === "linked" || v.verdict === "kol") q.putWalletBlock(db, wallet, v.reason ?? v.verdict, v.verdict === "kol" ? "kol" : "funding");
        return q.getWalletCheck(db, wallet)!;
      })().finally(() => inflight.delete(wallet));
      inflight.set(wallet, p);
    }
    try { c = await p; } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(503, "Couldn't verify this wallet right now. Try again in a minute.");
    }
  }
  verdictToError(c);
}

function verdictToError(c: q.WalletCheck | undefined) {
  if (c?.verdict === "ok") return;
  if (c?.verdict === "fresh") throw new HttpError(403, `This wallet is too new to bet. It needs at least ${config.gate.minWalletAgeDays} days of history.`);
  throw new HttpError(403, NOT_ELIGIBLE);
}

/* no network: listed wallets and the block list */
export function assertStatic(db: DB, wallet: string) {
  if (KOL_BY_WALLET.has(wallet) || q.getWalletBlock(db, wallet)) throw new HttpError(403, NOT_ELIGIBLE);
}

/* what placeBet calls: reads only the stored verdict, so nothing can be accepted that the gate did not clear */
export function assertMayBet(db: DB, wallet: string, now = Date.now()) {
  if (config.gate.mode === "off") return;
  assertStatic(db, wallet);
  if (config.gate.mode === "static") return;
  const c = q.getWalletCheck(db, wallet);
  if (!c || !fresh(c, now)) throw new HttpError(409, "This wallet has not been checked yet. Try again.");
  verdictToError(c);
}
