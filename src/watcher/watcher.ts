/*
  Buy watcher. Reads finalized chain data only; nothing else can settle a round.

  Default mode "ata" (works on the free public RPC):
    Some KOL wallets get thousands of spam transactions an hour, so reading every wallet transaction
    does not scale. Instead, for every (listed wallet, open market) pair we derive the wallet's
    associated token account for that coin locally, then check all of them with getMultipleAccounts
    (100 per call). Only when an account appears, disappears or changes balance do we read that
    account's own signatures and parse those transactions with detectBuys(). A coin's token account
    only sees that wallet's trades of that coin, so there is almost nothing to read.

  Mode "wallet" (for a paid RPC): walks every new signature of every listed wallet and parses all of them.
    Catches buys into non-standard token accounts too, at a much higher RPC cost.

  Settling: every candidate buy is stored in seen_buys. The open round of a market settles on its earliest
  stored buy by a listed wallet that has not bought this coin yet (lowest slot, then lowest index in the
  block), but only once the cycle has looked at every wallet at a finalized slot at or past that buy, so a
  slower wallet cannot hold an earlier buy we missed. Then the next round opens, and later buys by wallets
  that are not yet in settle it the same way. A buy that landed before a round opened cannot settle it
  (nobody could have bet on it), so that wallet is just marked as already in.
*/
import type { DB } from "../db.ts";
import { setMeta } from "../db.ts";
import { KOLS, KOL_BY_WALLET } from "../kols.ts";
import { Rpc, type SigInfo } from "./rpc.ts";
import { detectBuys } from "./parse.ts";
import { buyersOf, closeExpired, currentRound, getMarket, openMarkets, recordBuyer, settleRound, type MarketRow } from "../markets/service.ts";
import type { Escrow } from "../escrow/index.ts";
import { associatedTokenAddress, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "../lib/pda.ts";

export type CycleStats = {
  mode: string; startedAt: number; ms: number; wallets: number; markets: number; accountsChecked: number; accountsChanged: number;
  newSigs: number; txFetched: number; buysSeen: number; settled: { market: string; round: number; kol: string; signature: string }[];
  expired: number; rpcCalls: number; throttled: number; safeSlot: number; errors: string[];
};

const MAX_TX_PER_WALLET = Number(process.env.WATCH_MAX_TX_PER_WALLET ?? 40);

export type WatcherOpts = {
  /* replay of a past coin: rounds open at the winning buy's time and expiry is off */
  replay?: boolean;
  /* read and store buys but settle nothing */
  scanOnly?: boolean;
  /* called right after a round settles, before the next one is looked at */
  onSettle?: (marketId: string, r: NonNullable<ReturnType<typeof settleRound>>) => void;
};

export class Watcher {
  db: DB; rpc: Rpc; escrow: Escrow; mode: "ata" | "wallet"; opts: WatcherOpts;
  private done = new Set<string>();
  private ataCache = new Map<string, string>();
  last: CycleStats | null = null;
  constructor(db: DB, rpc: Rpc, escrow: Escrow, mode: "ata" | "wallet" = "ata", opts: WatcherOpts = {}) { this.db = db; this.rpc = rpc; this.escrow = escrow; this.mode = mode; this.opts = opts; }

  private remember(sig: string) {
    this.done.add(sig);
    if (this.done.size > 50000) this.done = new Set([...this.done].slice(-25000));
  }

  private record(st: CycleStats, tx: unknown, wallet: string, s: SigInfo, mints: Map<string, MarketRow>) {
    const insert = this.db.prepare(`insert or ignore into seen_buys(signature, wallet, mint, slot, tx_index, block_time, amount) values (?, ?, ?, ?, ?, ?, ?)`);
    for (const b of detectBuys(tx, wallet)) {
      const m = mints.get(b.mint);
      if (!m || b.blockTime < m.opened_at) continue;
      const r = insert.run(b.signature, wallet, b.mint, b.slot, s.transactionIndex ?? 0, b.blockTime, b.amount.toString());
      if (r.changes) st.buysSeen++;
    }
  }

  /* signatures of an address newer than `until`, oldest first, stopping once older than sinceMs */
  private async sigsSince(address: string, until: string | undefined, sinceMs: number, pages = 3): Promise<SigInfo[]> {
    const out: SigInfo[] = [];
    let before: string | undefined;
    for (let page = 0; page < pages; page++) {
      const list = await this.rpc.signatures(address, { limit: 1000, before, until });
      out.push(...list);
      const oldest = list[list.length - 1];
      if (list.length < 1000 || !oldest || (oldest.blockTime ?? 0) * 1000 < sinceMs) break;
      before = oldest.signature;
    }
    return out.reverse();
  }

  private async ensureTokenPrograms(open: MarketRow[]) {
    const need = open.filter((m) => !m.token_program);
    for (let i = 0; i < need.length; i += 100) {
      const chunk = need.slice(i, i + 100);
      const r = await this.rpc.multipleAccounts(chunk.map((m) => m.id));
      r.value.forEach((acc, j) => {
        const prog = acc?.owner === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
        if (acc) { this.db.prepare("update markets set token_program = ? where id = ?").run(prog, chunk[j].id); chunk[j].token_program = prog; }
      });
    }
  }

  private async ataPass(st: CycleStats, open: MarketRow[], mints: Map<string, MarketRow>) {
    await this.ensureTokenPrograms(open);
    type Pair = { ata: string; wallet: string; kol: string; market: MarketRow };
    const pairs: Pair[] = [];
    for (const m of open) {
      if (!m.token_program) continue;
      const already = new Set(buyersOf(this.db, m.id).map((b) => b.kol));
      for (const k of KOLS) {
        if (already.has(k.id)) continue; /* already bought this coin, nothing more to watch */
        const key = `${k.wallet}:${m.id}`;
        let ata = this.ataCache.get(key);
        if (!ata) { ata = associatedTokenAddress(k.wallet, m.id, m.token_program); this.ataCache.set(key, ata); }
        pairs.push({ ata, wallet: k.wallet, kol: k.id, market: m });
      }
    }
    let safe = Number.MAX_SAFE_INTEGER;
    const getPrev = this.db.prepare("select present, amount, last_sig from ata_watch where ata = ?");
    const upsert = this.db.prepare(`insert into ata_watch(ata, market_id, kol, wallet, present, amount, last_sig, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(ata) do update set present = excluded.present, amount = excluded.amount, last_sig = coalesce(excluded.last_sig, ata_watch.last_sig), updated_at = excluded.updated_at`);
    for (let i = 0; i < pairs.length; i += 100) {
      const chunk = pairs.slice(i, i + 100);
      const r = await this.rpc.multipleAccounts(chunk.map((p) => p.ata));
      safe = Math.min(safe, r.context.slot);
      st.accountsChecked += chunk.length;
      for (let j = 0; j < chunk.length; j++) {
        const p = chunk[j], acc = r.value[j];
        const parsed = (acc?.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } } | undefined)?.parsed;
        const present = acc ? 1 : 0;
        const amount = parsed?.info?.tokenAmount?.amount ?? "0";
        const prev = getPrev.get(p.ata) as { present: number; amount: string; last_sig: string | null } | undefined;
        const changed = prev ? prev.present !== present || prev.amount !== amount : present === 1;
        if (!changed) continue;
        st.accountsChanged++;
        try {
          const sigs = await this.sigsSince(p.ata, prev?.last_sig ?? undefined, p.market.opened_at, 1);
          st.newSigs += sigs.length;
          let newest: string | null = null;
          for (const s of sigs) {
            newest = s.signature;
            if (s.err || (s.blockTime ?? 0) * 1000 < p.market.opened_at || this.done.has(s.signature)) continue;
            st.txFetched++;
            const tx = await this.rpc.transaction(s.signature);
            this.remember(s.signature);
            this.record(st, tx, p.wallet, s, mints);
          }
          upsert.run(p.ata, p.market.id, p.kol, p.wallet, present, amount, newest, Date.now());
        } catch (e) {
          st.errors.push(`${p.kol}/${p.market.symbol}: ${(e as Error).message}`);
        }
      }
    }
    return safe === Number.MAX_SAFE_INTEGER ? 0 : safe;
  }

  private async walletPass(st: CycleStats, open: MarketRow[], mints: Map<string, MarketRow>) {
    const since = open.length ? Math.min(...open.map((m) => m.opened_at)) : Date.now();
    const getCur = this.db.prepare("select last_sig from watch_cursor where wallet = ?");
    const setCur = this.db.prepare(`insert into watch_cursor(wallet, last_sig, last_slot, updated_at) values (?, ?, ?, ?)
      on conflict(wallet) do update set last_sig = excluded.last_sig, last_slot = excluded.last_slot, updated_at = excluded.updated_at`);
    let safe = Number.MAX_SAFE_INTEGER;
    for (const k of KOLS) {
      st.wallets++;
      try {
        const cur = getCur.get(k.wallet) as { last_sig: string } | undefined;
        const sigs = await this.sigsSince(k.wallet, cur?.last_sig, since);
        st.newSigs += sigs.length;
        let fetched = 0, lastDone: SigInfo | undefined, capped = false;
        for (const s of sigs) {
          if (s.err || (s.blockTime ?? 0) * 1000 < since || this.done.has(s.signature)) { lastDone = s; continue; }
          if (fetched >= MAX_TX_PER_WALLET) { capped = true; break; }
          fetched++; st.txFetched++;
          const tx = await this.rpc.transaction(s.signature);
          this.remember(s.signature); lastDone = s;
          this.record(st, tx, k.wallet, s, mints);
        }
        if (lastDone) setCur.run(k.wallet, lastDone.signature, lastDone.slot, Date.now());
        /* if this wallet still has unread signatures, nothing after its cursor is proven absent */
        if (capped && lastDone) safe = Math.min(safe, lastDone.slot);
      } catch (e) {
        st.errors.push(`${k.handle}: ${(e as Error).message}`);
        safe = 0;
      }
    }
    return safe;
  }


  /* wallets that bought before the open round started cannot settle it; mark them as already in */
  private absorbGaps(marketId: string) {
    const m = getMarket(this.db, marketId), round = m && currentRound(this.db, marketId);
    if (!m || !round || round.opened_at <= m.opened_at) return;
    const known = new Set(buyersOf(this.db, marketId).map((b) => b.kol));
    const rows = this.db.prepare(`select * from seen_buys where mint = ? and block_time >= ? and block_time < ? order by slot, tx_index, signature`)
      .all(marketId, m.opened_at, round.opened_at) as { signature: string; wallet: string; slot: number; block_time: number }[];
    for (const r of rows) {
      const kol = KOL_BY_WALLET.get(r.wallet);
      if (!kol || known.has(kol.id)) continue;
      known.add(kol.id);
      recordBuyer(this.db, marketId, { kol: kol.id, signature: r.signature, slot: r.slot, blockTime: r.block_time }, null);
    }
  }

  private settleLoop(marketId: string, st: CycleStats) {
    for (let guard = 0; guard < KOLS.length + 2; guard++) {
      const m = getMarket(this.db, marketId), round = m && m.status === "open" ? currentRound(this.db, marketId) : undefined;
      if (!m || !round) return;
      this.absorbGaps(marketId);
      const known = new Set(buyersOf(this.db, marketId).map((b) => b.kol));
      const rows = this.db.prepare(`select * from seen_buys where mint = ? and block_time >= ? order by slot, tx_index, signature limit 400`)
        .all(marketId, round.opened_at) as { signature: string; wallet: string; slot: number; block_time: number }[];
      const first = rows.find((r) => { const k = KOL_BY_WALLET.get(r.wallet); return !!k && !known.has(k.id); });
      if (!first || this.opts.scanOnly) return;
      if (st.errors.length || first.slot > st.safeSlot) return; /* wait until every wallet is proven past this slot */
      const kol = KOL_BY_WALLET.get(first.wallet)!;
      const win = { kol: kol.id, signature: first.signature, slot: first.slot, blockTime: first.block_time };
      const r = settleRound(this.db, this.escrow, marketId, win, this.opts.replay ? { nextOpenedAt: first.block_time + 1000 } : {});
      if (!r) return;
      st.settled.push({ market: marketId, round: r.round, kol: kol.id, signature: first.signature });
      this.opts.onSettle?.(marketId, r);
      if (r.closed) return;
    }
  }

  async cycle(): Promise<CycleStats> {
    const st: CycleStats = { mode: this.mode, startedAt: Date.now(), ms: 0, wallets: KOLS.length, markets: 0, accountsChecked: 0, accountsChanged: 0, newSigs: 0, txFetched: 0, buysSeen: 0, settled: [], expired: 0, rpcCalls: this.rpc.calls, throttled: this.rpc.throttled, safeSlot: 0, errors: [] };
    try {
      st.expired = this.opts.replay ? 0 : closeExpired(this.db, this.escrow);
      const open = openMarkets(this.db);
      st.markets = open.length;
      if (!open.length) return st;
      const mints = new Map(open.map((m) => [m.id, m]));
      st.safeSlot = this.mode === "wallet" ? await this.walletPass(st, open, mints) : await this.ataPass(st, open, mints);
      if (this.mode === "wallet") st.wallets = KOLS.length;

      for (const m of open) this.settleLoop(m.id, st);
    } finally {
      st.ms = Date.now() - st.startedAt;
      st.rpcCalls = this.rpc.calls - st.rpcCalls;
      st.throttled = this.rpc.throttled - st.throttled;
      this.last = st;
      setMeta(this.db, "watcher_last", st);
    }
    return st;
  }
}
