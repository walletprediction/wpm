/*
  Real (custodial) betting. The pot is one Solana wallet whose secret lives only in the POT_WALLET_SECRET environment variable.

  Deposit  the bettor signs an SPL transferChecked of $WPM into the pot's token account with a memo naming market, round and pick.
           verifyDeposit() re-reads that tx from a finalized block and checks everything; nothing the browser says is trusted.
  Payout   settleRound() and friends call credit(), which only queues a row in `payouts` (unique per bet). processPayouts() later sends
           it from the pot. The signed tx is stored before it is sent and a retry re-sends the same tx or proves it landed, so a crash
           can never pay twice. Caps, a pot balance check and a liability check stop a bug from draining the pot.
*/
import type { DB } from "../db.ts";
import { tx, setMeta, getMeta } from "../db.ts";
import { config } from "../config.ts";
import { HttpError, type Escrow } from "./index.ts";
import { Rpc } from "../watcher/rpc.ts";
import { b58decode, isSolanaAddress } from "../lib/base58.ts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "../lib/pda.ts";
import { currentRound, placeBet, toUnits } from "../markets/service.ts";
import { KOL_BY_ID } from "../kols.ts";
import { type Keypair, parseSecret, compileMessage, serializeTx, signSingle, transferChecked, createAtaIdempotent, memoIx } from "../lib/solana-tx.ts";

export interface Chain {
  transaction(sig: string): Promise<any | null>;
  mintInfo(mint: string): Promise<{ owner: string; decimals: number } | null>;
  latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  blockHeight(): Promise<number>;
  sendRaw(base64: string): Promise<string>;
  sigStatus(sig: string): Promise<{ err: unknown; confirmationStatus?: string } | null>;
  tokenBalance(ata: string): Promise<bigint | null>;
}

export class RpcChain implements Chain {
  private rpc: Rpc;
  constructor(rpc: Rpc) { this.rpc = rpc; }
  transaction(sig: string) { return this.rpc.call<any>("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "finalized" }]); }
  async mintInfo(mint: string) {
    const r = await this.rpc.call<any>("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "finalized" }]);
    const v = r?.value;
    return v?.data?.parsed?.info ? { owner: v.owner as string, decimals: Number(v.data.parsed.info.decimals) } : null;
  }
  async latestBlockhash() { const r = await this.rpc.call<any>("getLatestBlockhash", [{ commitment: "finalized" }]); return { blockhash: r.value.blockhash as string, lastValidBlockHeight: Number(r.value.lastValidBlockHeight) }; }
  blockHeight() { return this.rpc.call<number>("getBlockHeight", [{ commitment: "finalized" }]); }
  sendRaw(b64: string) { return this.rpc.call<string>("sendTransaction", [b64, { encoding: "base64", skipPreflight: false, preflightCommitment: "finalized", maxRetries: 3 }]); }
  async sigStatus(sig: string) { const r = await this.rpc.call<any>("getSignatureStatuses", [[sig], { searchTransactionHistory: true }]); return r?.value?.[0] ?? null; }
  async tokenBalance(ata: string) {
    try { const r = await this.rpc.call<any>("getTokenAccountBalance", [ata, { commitment: "finalized" }]); return BigInt(r.value.amount); }
    catch { return null; }
  }
}

export const memoFor = (marketId: string, round: number, kol: string) => `wpm1:${marketId}:${round}:${kol}`;

/* the pot secret comes only from the environment. Reading it never logs or returns it. */
export function loadPot(): Keypair {
  const raw = process.env.POT_WALLET_SECRET ?? "";
  if (!raw.trim()) throw new Error("BETTING_MODE=real needs POT_WALLET_SECRET in the environment.");
  return parseSecret(raw);
}

export class RealEscrow implements Escrow {
  mode = "real" as const;
  pot: Keypair;
  mint: string;
  decimals: number;
  tokenProgram: string;
  potAta: string;
  private incoming: { sig: string; memo: { market: string; round: number; kol: string } } | null = null;
  db: DB;
  constructor(db: DB, pot: Keypair, mint: string, decimals: number, tokenProgram = TOKEN_PROGRAM) {
    this.db = db; this.pot = pot; this.mint = mint; this.decimals = decimals; this.tokenProgram = tokenProgram;
    this.potAta = associatedTokenAddress(pot.address, mint, tokenProgram);
  }
  /* run one bet with the verified deposit it is paid by. debit() inside consumes it in the same db transaction. */
  withDeposit<T>(dep: { sig: string; market: string; round: number; kol: string }, fn: () => T): T {
    this.incoming = { sig: dep.sig, memo: { market: dep.market, round: dep.round, kol: dep.kol } };
    try { return fn(); } finally { this.incoming = null; }
  }
  ensureAccount(_w: string) { /* the bettor's own token account is theirs */ }
  balance(_w: string) { return 0; }
  debit(wallet: string, amount: number, ref: string) {
    const d = this.incoming;
    if (!d) throw new HttpError(400, "Real bets need a finalized $WPM transfer.");
    const betId = Number(ref.match(/^bet (\d+) /)?.[1]);
    if (!Number.isInteger(betId)) throw new HttpError(500, "bad bet ref");
    try {
      this.db.prepare("insert into deposits(sig, wallet, amount, market_id, round_number, kol, bet_id, status, at) values (?, ?, ?, ?, ?, ?, ?, 'bet', ?)")
        .run(d.sig, wallet, amount, d.memo.market, d.memo.round, d.memo.kol, betId, Date.now());
    } catch { throw new HttpError(409, "That transfer was already used for a bet."); }
    this.db.prepare("update bets set deposit_tx_sig = ? where id = ?").run(d.sig, betId);
  }
  credit(wallet: string, amount: number, kind: "payout" | "refund", ref: string) {
    if (amount <= 0) return;
    const betId = Number(ref.match(/^bet#(\d+) /)?.[1]);
    const now = Date.now();
    this.db.prepare("insert or ignore into payouts(key, bet_id, wallet, amount, kind, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(ref, Number.isInteger(betId) ? betId : null, wallet, amount, kind, now, now);
  }
}

export function queueRefundForDeposit(db: DB, esc: RealEscrow, sig: string, wallet: string, amount: number, d: { market: string; round: number; kol: string }) {
  tx(db, () => {
    db.prepare("insert or ignore into deposits(sig, wallet, amount, market_id, round_number, kol, bet_id, status, at) values (?, ?, ?, ?, ?, ?, null, 'refund_queued', ?)").run(sig, wallet, amount, d.market, d.round, d.kol, Date.now());
    esc.credit(wallet, amount, "refund", `dep:${sig} refund`);
  });
}

/* ---------- deposit verification ---------- */

export type DepositCheck = { sig: string; wallet: string; amountUnits: number; memo: string };

export async function verifyDeposit(db: DB, chain: Chain, esc: RealEscrow, c: DepositCheck, nowMs = Date.now()) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(c.sig) || b58decode(c.sig).length !== 64) throw new HttpError(400, "That is not a transaction signature.");
  if (db.prepare("select 1 from deposits where sig = ?").get(c.sig)) throw new HttpError(409, "That transfer was already used for a bet.");
  const t = await chain.transaction(c.sig);
  if (!t) throw new HttpError(202, "Waiting for the transfer to finalize.");
  if (t.meta?.err) throw new HttpError(400, "That transfer failed on chain.");
  const msg = t.transaction?.message;
  if (!msg || t.transaction.signatures?.[0] !== c.sig) throw new HttpError(400, "Transaction does not match its signature.");
  const keys: { pubkey: string; signer: boolean }[] = msg.accountKeys ?? [];
  if (!keys[0]?.signer || keys[0].pubkey !== c.wallet) throw new HttpError(400, "That transfer was not signed by your wallet.");
  if (!t.blockTime || nowMs / 1000 - t.blockTime > 3600) throw new HttpError(400, "That transfer is too old. Send a new one.");
  const ixs: any[] = msg.instructions ?? [];
  const toPot = ixs.filter((i) => i.parsed?.type && (i.program === "spl-token" || i.program === "spl-token-2022") && i.parsed.info?.destination === esc.potAta);
  if (toPot.length !== 1) throw new HttpError(400, "Expected exactly one $WPM transfer to the pot.");
  const p = toPot[0].parsed;
  if (p.type !== "transferChecked") throw new HttpError(400, "Use a checked token transfer.");
  const i = p.info;
  if (toPot[0].programId !== esc.tokenProgram) throw new HttpError(400, "Wrong token program.");
  if (i.mint !== esc.mint) throw new HttpError(400, "That is not $WPM.");
  if (i.authority !== c.wallet || !keys.some((k) => k.pubkey === c.wallet && k.signer)) throw new HttpError(400, "That transfer was not signed by your wallet.");
  if (i.tokenAmount?.amount !== String(c.amountUnits)) throw new HttpError(400, "The transferred amount does not match your bet.");
  if (Number(i.tokenAmount?.decimals) !== esc.decimals) throw new HttpError(400, "Wrong decimals.");
  const memos = ixs.filter((x) => x.program === "spl-memo" && typeof x.parsed === "string").map((x) => x.parsed as string);
  if (memos.length !== 1 || memos[0] !== c.memo) throw new HttpError(400, "The transfer memo does not match this bet.");
}

/* the unsigned deposit tx the wallet signs: create the pot's token account if it does not exist yet (idempotent), then the checked transfer and the memo */
export async function buildBetTx(esc: RealEscrow, ch: Chain, wallet: string, marketId: string, round: number, kol: string, amountUnits: number) {
  const bh = await ch.latestBlockhash();
  const src = associatedTokenAddress(wallet, esc.mint, esc.tokenProgram);
  const memo = memoFor(marketId, round, kol);
  const msg = compileMessage(wallet, [
    createAtaIdempotent({ payer: wallet, ata: esc.potAta, owner: esc.pot.address, mint: esc.mint, tokenProgram: esc.tokenProgram }),
    transferChecked({ source: src, mint: esc.mint, dest: esc.potAta, authority: wallet, amount: BigInt(amountUnits), decimals: esc.decimals, tokenProgram: esc.tokenProgram }),
    memoIx(memo),
  ], bh.blockhash);
  return { msg, tx: serializeTx(msg, [new Uint8Array(64)]), memo, lastValidBlockHeight: bh.lastValidBlockHeight };
}

/* one real bet: verify the finalized transfer, then record the bet and the deposit together.
   A verified transfer that cannot become a bet is refunded automatically. */
export async function realBet(db: DB, esc: RealEscrow, ch: Chain, wallet: string, marketId: string, b: Record<string, unknown>) {
  const kol = String(b.kol ?? ""), sig = String(b.sig ?? ""), amount = Number(b.amount);
  if (!KOL_BY_ID.has(kol)) throw new HttpError(400, "Unknown wallet.");
  if (!Number.isInteger(amount) || amount < config.minBet || amount > config.maxBet) throw new HttpError(400, `Bets are ${config.minBet} to ${config.maxBet.toLocaleString("en-US")} $WPM, in whole $WPM.`);
  const round = currentRound(db, marketId);
  if (!round) throw new HttpError(409, "This market is closed.");
  const units = toUnits(amount);
  await verifyDeposit(db, ch, esc, { sig, wallet, amountUnits: units, memo: memoFor(marketId, round.number, kol) });
  /* no await from here to the insert, so the round cannot change under us */
  const still = currentRound(db, marketId);
  try {
    if (!still || still.number !== round.number) throw new HttpError(409, "The round changed while your transfer was confirming.");
    const r = esc.withDeposit({ sig, market: marketId, round: round.number, kol }, () => placeBet(db, esc, wallet, marketId, kol, amount));
    return { id: r.id, round: r.round }; /* no ledger balance in real mode: the wallet's own balance is read from chain */
  } catch (e) {
    if (!db.prepare("select 1 from deposits where sig = ?").get(sig)) {
      queueRefundForDeposit(db, esc, sig, wallet, units, { market: marketId, round: round.number, kol });
      throw new HttpError((e as HttpError).status ?? 409, `${(e as Error).message} Your $WPM transfer will be refunded automatically.`);
    }
    throw e;
  }
}

/* ---------- payouts ---------- */

type PayoutRow = { id: number; key: string; bet_id: number | null; wallet: string; amount: number; kind: string; status: string; attempts: number; raw_tx: string | null; tx_sig: string | null; last_valid_height: number | null };

function alert(db: DB, msg: string) { setMeta(db, "pot_alert", { at: Date.now(), msg }); console.error("[pot] " + msg); }

let running = false;
export async function processPayouts(db: DB, chain: Chain, esc: RealEscrow, opts: { now?: () => number } = {}) {
  if (running) return { skipped: true, sent: 0 };
  running = true;
  let sent = 0;
  try {
    const now = opts.now ?? Date.now;
    const rows = db.prepare("select * from payouts where status in ('pending','sending') order by id").all() as PayoutRow[];
    for (const row of rows) {
      try {
        if (row.status === "sending") { if (await resumeSending(db, chain, row)) sent++; continue; }
        const r = await sendNew(db, chain, esc, row, now());
        if (r === "stop") break;
        if (r === "sent") sent++;
      } catch (e) {
        db.prepare("update payouts set note = ?, updated_at = ? where id = ?").run(String((e as Error).message).slice(0, 200), now(), row.id);
        console.error(`[pot] payout ${row.id}: ${(e as Error).message}`);
      }
    }
  } finally { running = false; }
  return { skipped: false, sent };
}

async function resumeSending(db: DB, chain: Chain, row: PayoutRow): Promise<boolean> {
  const st = row.tx_sig ? await chain.sigStatus(row.tx_sig) : null;
  const done = st && !st.err && (st.confirmationStatus === "finalized" || st.confirmationStatus === "confirmed");
  if (done) { db.prepare("update payouts set status = 'sent', updated_at = ? where id = ? and status = 'sending'").run(Date.now(), row.id); return true; }
  if (st?.err) { db.prepare("update payouts set status = 'pending', raw_tx = null, tx_sig = null, updated_at = ? where id = ? and status = 'sending'").run(Date.now(), row.id); return false; }
  const h = await chain.blockHeight();
  if (row.last_valid_height != null && h > row.last_valid_height) {
    /* the blockhash expired and the signature is unknown even in history, so this tx can never land: safe to build a new one */
    db.prepare("update payouts set status = 'pending', raw_tx = null, tx_sig = null, updated_at = ? where id = ? and status = 'sending'").run(Date.now(), row.id);
    return false;
  }
  if (row.raw_tx) { try { await chain.sendRaw(row.raw_tx); } catch { /* already known or still propagating; checked again next pass */ } }
  return false;
}

async function sendNew(db: DB, chain: Chain, esc: RealEscrow, row: PayoutRow, nowMs: number): Promise<"sent" | "skip" | "stop"> {
  const block = (why: string) => { db.prepare("update payouts set status = 'blocked', note = ?, updated_at = ? where id = ? and status = 'pending'").run(why, nowMs, row.id); alert(db, `payout ${row.id} blocked: ${why}`); return "skip" as const; };
  if (!isSolanaAddress(row.wallet)) return block("bad recipient address");
  /* liability: a payout must be backed by a bet row (or an unspent deposit refund) for no more than it is owed */
  if (row.key.startsWith("dep:")) {
    const d = db.prepare("select * from deposits where sig = ?").get(row.key.slice(4, -7)) as { wallet: string; amount: number; bet_id: number | null } | undefined;
    if (!d || d.bet_id !== null || d.wallet !== row.wallet || d.amount !== row.amount) return block("refund does not match its deposit");
  } else {
    const b = db.prepare("select wallet, amount, payout, status from bets where id = ?").get(row.bet_id) as { wallet: string; amount: number; payout: number; status: string } | undefined;
    const owed = !b ? 0 : b.status === "refunded" ? b.amount : b.status === "won" || b.status === "lost" ? b.payout : b.status === "held" ? 0 : 0;
    let ok = !!b && b.wallet === row.wallet && row.amount <= Math.max(owed, 0);
    if (!ok && b && row.kind === "payout") { const h = db.prepare("select amount from payout_holds where bet_id = ? and status = 'released'").get(row.bet_id) as { amount: number } | undefined; ok = !!h && b.wallet === row.wallet && row.amount <= h.amount; }
    if (!ok && b && row.kind === "refund") { const h = db.prepare("select stake from payout_holds where bet_id = ? and status = 'rejected'").get(row.bet_id) as { stake: number } | undefined; ok = !!h && b.wallet === row.wallet && row.amount <= h.stake; }
    if (!ok) return block("payout is not backed by its bet");
    if (!db.prepare("select 1 from deposits where bet_id = ?").get(row.bet_id)) return block("bet has no verified deposit");
  }
  const unit = 10 ** esc.decimals;
  if (row.amount > config.maxPayoutWpm * unit) return block("over the single payout cap, needs a manual look");
  const day = db.prepare("select coalesce(sum(amount), 0) s from payouts where status in ('sent','sending') and updated_at > ?").get(nowMs - 86_400_000) as { s: number };
  if (day.s + row.amount > config.dailyPayoutCapWpm * unit) { alert(db, "daily payout cap reached, payouts paused until it frees up"); return "stop"; }
  const inflight = db.prepare("select coalesce(sum(amount), 0) s from payouts where status = 'sending'").get() as { s: number };
  const bal = await chain.tokenBalance(esc.potAta);
  if (bal === null || bal < BigInt(row.amount + inflight.s) + BigInt(Math.round(config.potMinBufferWpm * unit))) { alert(db, `pot balance too low to pay payout ${row.id}; top up the pot (not overdrawing)`); return "stop"; }
  /* claim it: only one worker can move a row from pending to sending */
  const c = db.prepare("update payouts set status = 'sending', attempts = attempts + 1, updated_at = ? where id = ? and status = 'pending'").run(nowMs, row.id);
  if (Number(c.changes) !== 1) return "skip";
  const bh = await chain.latestBlockhash();
  const dest = associatedTokenAddress(row.wallet, esc.mint, esc.tokenProgram);
  const ixs = [
    createAtaIdempotent({ payer: esc.pot.address, ata: dest, owner: row.wallet, mint: esc.mint, tokenProgram: esc.tokenProgram }),
    transferChecked({ source: esc.potAta, mint: esc.mint, dest, authority: esc.pot.address, amount: BigInt(row.amount), decimals: esc.decimals, tokenProgram: esc.tokenProgram }),
    memoIx(row.key.slice(0, 60)),
  ];
  const { raw, signature } = signSingle(esc.pot, compileMessage(esc.pot.address, ixs, bh.blockhash));
  const b64 = Buffer.from(raw).toString("base64");
  /* persist the signed tx BEFORE sending: from here on a retry can only re-send this exact tx or prove it landed */
  db.prepare("update payouts set raw_tx = ?, tx_sig = ?, last_valid_height = ?, updated_at = ? where id = ?").run(b64, signature, bh.lastValidBlockHeight, nowMs, row.id);
  try { await chain.sendRaw(b64); } catch (e) { console.error(`[pot] send ${row.id}: ${(e as Error).message}`); return "skip"; }
  const st = await chain.sigStatus(signature);
  if (st && !st.err && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
    db.prepare("update payouts set status = 'sent', updated_at = ? where id = ?").run(nowMs, row.id);
    if (row.bet_id != null) db.prepare("update bets set claim_tx_sig = ? where id = ?").run(signature, row.bet_id);
    return "sent";
  }
  return "skip"; /* stays 'sending'; the next pass confirms it */
}

/* ---------- pot status and sweep ---------- */

export function liabilities(db: DB): number {
  const open = (db.prepare("select coalesce(sum(amount), 0) s from bets where status = 'open'").get() as { s: number }).s;
  const held = (db.prepare("select coalesce(sum(amount), 0) s from payout_holds where status = 'held'").get() as { s: number }).s;
  const queued = (db.prepare("select coalesce(sum(amount), 0) s from payouts where status in ('pending','sending','blocked')").get() as { s: number }).s;
  return open + held + queued;
}

export async function potStatus(db: DB, chain: Chain, esc: RealEscrow) {
  const unit = 10 ** esc.decimals;
  const bal = await chain.tokenBalance(esc.potAta);
  const n = (s: string) => (db.prepare("select count(*) n from payouts where status = ?").get(s) as { n: number }).n;
  return { pot: esc.pot.address, potTokenAccount: esc.potAta, balance: bal === null ? null : Number(bal) / unit, liabilities: liabilities(db) / unit, pending: n("pending"), sending: n("sending"), blocked: n("blocked"), alert: getMeta(db, "pot_alert") };
}

/* move pot funds above liabilities (plus buffer) to the cold/multisig address. Manual only: scripts/pot-sweep.ts */
export async function sweepExcess(db: DB, chain: Chain, esc: RealEscrow, dest: string, opts: { keepWpm?: number; execute?: boolean } = {}) {
  if (!isSolanaAddress(dest) || dest === esc.pot.address) throw new Error("bad sweep address");
  const unit = 10 ** esc.decimals;
  const bal = await chain.tokenBalance(esc.potAta);
  if (bal === null) throw new Error("pot token account not found");
  const keep = BigInt(liabilities(db)) + BigInt(Math.round((opts.keepWpm ?? 0) * unit));
  const excess = bal - keep;
  if (excess <= 0n) return { excess: 0, sig: null as string | null };
  if (!opts.execute) return { excess: Number(excess) / unit, sig: null as string | null };
  const destAta = associatedTokenAddress(dest, esc.mint, esc.tokenProgram);
  const bh = await chain.latestBlockhash();
  const ixs = [createAtaIdempotent({ payer: esc.pot.address, ata: destAta, owner: dest, mint: esc.mint, tokenProgram: esc.tokenProgram }),
    transferChecked({ source: esc.potAta, mint: esc.mint, dest: destAta, authority: esc.pot.address, amount: excess, decimals: esc.decimals, tokenProgram: esc.tokenProgram })];
  const { raw, signature } = signSingle(esc.pot, compileMessage(esc.pot.address, ixs, bh.blockhash));
  await chain.sendRaw(Buffer.from(raw).toString("base64"));
  return { excess: Number(excess) / unit, sig: signature };
}
