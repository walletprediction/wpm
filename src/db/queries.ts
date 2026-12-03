/*
  Typed queries. Every read and write the watcher, the API and the gate do against the database lives here, with
  the row types next to them. All SQL is parameterised; nothing from a user, a feed or a chain memo is ever
  put into a statement. Business rules (who wins, what is paid) stay in markets/service.ts; this file only
  fetches and stores rows.
*/
import type { DB } from "../db.ts";

/* ---------- row types ---------- */

export type MarketRow = {
  id: string; symbol: string; name: string; image_url: string | null; launchpad: string | null; pool: string | null;
  graduated_at: number; opened_at: number; closes_at: number; mcap_usd: number | null; liq_usd: number | null; vol24_usd?: number | null;
  fees_sol?: number | null; fees_to_mcap?: number | null; price_change_1h?: number | null; price_change_24h?: number | null; liq_change_1h?: number | null;
  quality_fail?: string | null; quality_at?: number | null;
  status: "open" | "closed"; void_reason: string | null; closed_at: number | null; source: string | null; created_at: number; token_program?: string | null;
};
export type RoundRow = {
  id: number; market_id: string; number: number; opened_at: number; closes_at: number; status: "open" | "settled" | "void";
  winner: string | null; winners?: string | null; proof_sig: string | null; proof_slot: number | null; proof_time: number | null; settled_at: number | null;
  void_reason: string | null; pool: number; winnings: number; fee: number;
  round_pda?: string | null; vault_address?: string | null; resolve_tx_sig?: string | null;
};
export type BetRow = {
  id: number; market_id: string; round_id: number; wallet: string; kol: string; amount: number; placed_at: number;
  status: "open" | "won" | "lost" | "refunded" | "held"; payout: number; fee: number;
  position_address?: string | null; deposit_tx_sig?: string | null; claim_tx_sig?: string | null;
};
export type Buyer = { kol: string; signature: string; slot: number; block_time: number; round_id: number | null };
export type KolRow = { id: string; handle: string; name: string; wallet: string; pfp: string; lane: string; active: number };
export type SeenBuy = { signature: string; wallet: string; mint: string; slot: number; tx_index: number; block_time: number; amount: string; paid_lamports: string | null; paid_stable: string | null };
export type SettlementRow = {
  id: number; round_id: number; market_id: string; round_number: number; winning_kol: string; winners: string; buy_sig: string; slot: number;
  block_time: number; solscan_url: string; pool: number; winnings: number; fee: number; payout_tx_sig: string | null; resolve_tx_sig: string | null; settled_at: number;
};
export type RoundHistoryRow = {
  market_id: string; symbol: string; round: number; status: string; opened_at: number; settled_at: number | null; winning_kol: string | null; winner_name: string | null;
  winners: string | null; buy_sig: string | null; slot: number | null; block_time: number | null; solscan_url: string | null; pool: number; paid: number; void_reason: string | null;
};
export type WalletCheck = { wallet: string; verdict: "ok" | "fresh" | "linked" | "kol" | "error"; reason: string | null; first_tx_time: number | null; funders: string | null; checked_at: number };
export type PayoutHold = { id: number; bet_id: number; wallet: string; round_id: number; amount: number; stake: number; reason: string; status: "held" | "released" | "rejected"; created_at: number; reviewed_at: number | null; note: string | null };

/* ---------- markets and rounds ---------- */

export const getMarket = (db: DB, id: string) => db.prepare("select * from markets where id = ?").get(id) as MarketRow | undefined;
export const openMarkets = (db: DB) => db.prepare("select * from markets where status = 'open' order by opened_at").all() as MarketRow[];
export const setTokenProgram = (db: DB, mint: string, program: string) => { db.prepare("update markets set token_program = ? where id = ?").run(program, mint); };
export const currentRound = (db: DB, marketId: string) =>
  db.prepare("select * from rounds where market_id = ? and status = 'open' order by number desc limit 1").get(marketId) as RoundRow | undefined;
export const getRound = (db: DB, marketId: string, number: number) =>
  db.prepare("select * from rounds where market_id = ? and number = ?").get(marketId, number) as RoundRow | undefined;
export const latestFinishedRound = (db: DB, marketId: string) =>
  db.prepare("select * from rounds where market_id = ? and status != 'open' order by number desc limit 1").get(marketId) as RoundRow | undefined;
export const buyersOf = (db: DB, marketId: string) =>
  db.prepare("select kol, signature, slot, block_time, round_id from market_buyers where market_id = ? order by block_time, slot").all(marketId) as Buyer[];
export const betsOfRound = (db: DB, roundId: number, status?: string) =>
  (status ? db.prepare("select * from bets where round_id = ? and status = ? order by placed_at").all(roundId, status)
    : db.prepare("select * from bets where round_id = ? order by placed_at").all(roundId)) as BetRow[];
export const poolSums = (db: DB, roundId: number) =>
  db.prepare("select kol, sum(amount) a from bets where round_id = ? group by kol").all(roundId) as { kol: string; a: number }[];
export const walletRoundTotals = (db: DB, roundId: number, wallet: string) =>
  db.prepare("select coalesce(sum(case when wallet = ? then amount else 0 end), 0) mine, coalesce(sum(amount), 0) total from bets where round_id = ?").get(wallet, roundId) as { mine: number; total: number };
export const roundsSettledCount = (db: DB, marketId: string) =>
  (db.prepare("select count(*) n from rounds where market_id = ? and status = 'settled'").get(marketId) as { n: number }).n;

/* ---------- kols ---------- */

export const listKols = (db: DB) => db.prepare("select * from kols order by rowid").all() as KolRow[];
export const inactiveKolIds = (db: DB) => new Set((db.prepare("select id from kols where active = 0").all() as { id: string }[]).map((r) => r.id));
export const setKolActive = (db: DB, id: string, active: boolean) => { db.prepare("update kols set active = ?, updated_at = ? where id = ?").run(active ? 1 : 0, Date.now(), id); };

/* ---------- chain data the watcher stores ---------- */

export function insertSeenBuy(db: DB, b: {
  signature: string; wallet: string; mint: string; slot: number; txIndex: number; blockTime: number; amount: string; paidLamports: string; paidStable: string;
  symbol?: string | null; imageUrl?: string | null; mcapUsd?: number | null; liqUsd?: number | null; feesSol?: number | null; graduatedAt?: number | null; qualityOk?: number | null;
}) {
  return db.prepare(`insert or ignore into seen_buys(signature, wallet, mint, slot, tx_index, block_time, amount, paid_lamports, paid_stable, symbol, image_url, mcap_usd, liq_usd, fees_sol, graduated_at, quality_ok)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(b.signature, b.wallet, b.mint, b.slot, b.txIndex, b.blockTime, b.amount, b.paidLamports, b.paidStable,
      b.symbol ?? null, b.imageUrl ?? null, b.mcapUsd ?? null, b.liqUsd ?? null, b.feesSol ?? null, b.graduatedAt ?? null, b.qualityOk ?? null).changes > 0;
}
export const coinFeedHint = (db: DB, mint: string) =>
  db.prepare("select symbol, image_url from seen_buys where mint = ? and (symbol is not null or image_url is not null) order by block_time desc limit 1").get(mint) as { symbol: string | null; image_url: string | null } | undefined;
export const seenBuysBetween = (db: DB, mint: string, fromMs: number, toMs: number, limit = 600) =>
  db.prepare("select * from seen_buys where mint = ? and block_time >= ? and block_time < ? order by slot, tx_index, signature limit ?").all(mint, fromMs, toMs, limit) as SeenBuy[];

export const getAtaWatch = (db: DB, ata: string) =>
  db.prepare("select present, amount, last_sig from ata_watch where ata = ?").get(ata) as { present: number; amount: string; last_sig: string | null } | undefined;
export const upsertAtaWatch = (db: DB, r: { ata: string; marketId: string; kol: string; wallet: string; present: number; amount: string; lastSig: string | null }) => {
  db.prepare(`insert into ata_watch(ata, market_id, kol, wallet, present, amount, last_sig, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(ata) do update set present = excluded.present, amount = excluded.amount, last_sig = coalesce(excluded.last_sig, ata_watch.last_sig), updated_at = excluded.updated_at`)
    .run(r.ata, r.marketId, r.kol, r.wallet, r.present, r.amount, r.lastSig, Date.now());
};
export const getAuditCursor = (db: DB, ata: string) => (db.prepare("select last_sig from audit_cursor where ata = ?").get(ata) as { last_sig: string | null } | undefined)?.last_sig ?? null;
export const setAuditCursor = (db: DB, ata: string, sig: string) => {
  db.prepare(`insert into audit_cursor(ata, last_sig, updated_at) values (?, ?, ?) on conflict(ata) do update set last_sig = excluded.last_sig, updated_at = excluded.updated_at`).run(ata, sig, Date.now());
};
export const getWalletCursor = (db: DB, wallet: string) => (db.prepare("select last_sig from watch_cursor where wallet = ?").get(wallet) as { last_sig: string | null } | undefined)?.last_sig ?? null;
export const setWalletCursor = (db: DB, wallet: string, sig: string, slot: number) => {
  db.prepare(`insert into watch_cursor(wallet, last_sig, last_slot, updated_at) values (?, ?, ?, ?)
    on conflict(wallet) do update set last_sig = excluded.last_sig, last_slot = excluded.last_slot, updated_at = excluded.updated_at`).run(wallet, sig, slot, Date.now());
};

/* ---------- settlements and history ---------- */

export function insertSettlement(db: DB, s: Omit<SettlementRow, "id" | "payout_tx_sig" | "resolve_tx_sig">) {
  db.prepare(`insert or ignore into settlements(round_id, market_id, round_number, winning_kol, winners, buy_sig, slot, block_time, solscan_url, pool, winnings, fee, settled_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(s.round_id, s.market_id, s.round_number, s.winning_kol, s.winners, s.buy_sig, s.slot, s.block_time, s.solscan_url, s.pool, s.winnings, s.fee, s.settled_at);
}
export const getSettlement = (db: DB, roundId: number) => db.prepare("select * from settlements where round_id = ?").get(roundId) as SettlementRow | undefined;
export const roundHistory = (db: DB, marketId?: string, limit = 100) =>
  (marketId ? db.prepare("select * from round_history where market_id = ? order by round desc limit ?").all(marketId, limit)
    : db.prepare("select * from round_history order by settled_at desc limit ?").all(limit)) as RoundHistoryRow[];
/* where the escrow program records its side of a settlement, null while ESCROW_MODE=demo */
export const setRoundOnchain = (db: DB, roundId: number, l: { roundPda?: string; vaultAddress?: string; resolveTxSig?: string }) => {
  db.prepare("update rounds set round_pda = coalesce(?, round_pda), vault_address = coalesce(?, vault_address), resolve_tx_sig = coalesce(?, resolve_tx_sig) where id = ?").run(l.roundPda ?? null, l.vaultAddress ?? null, l.resolveTxSig ?? null, roundId);
  if (l.resolveTxSig) db.prepare("update settlements set resolve_tx_sig = ? where round_id = ?").run(l.resolveTxSig, roundId);
};
export const setBetOnchain = (db: DB, betId: number, l: { positionAddress?: string; depositTxSig?: string; claimTxSig?: string }) => {
  db.prepare("update bets set position_address = coalesce(?, position_address), deposit_tx_sig = coalesce(?, deposit_tx_sig), claim_tx_sig = coalesce(?, claim_tx_sig) where id = ?").run(l.positionAddress ?? null, l.depositTxSig ?? null, l.claimTxSig ?? null, betId);
};

/* ---------- wallet gate ---------- */

export const getWalletCheck = (db: DB, wallet: string) => db.prepare("select * from wallet_checks where wallet = ?").get(wallet) as WalletCheck | undefined;
export const putWalletCheck = (db: DB, c: Omit<WalletCheck, "checked_at"> & { checked_at?: number }) => {
  db.prepare(`insert into wallet_checks(wallet, verdict, reason, first_tx_time, funders, checked_at) values (?, ?, ?, ?, ?, ?)
    on conflict(wallet) do update set verdict = excluded.verdict, reason = excluded.reason, first_tx_time = excluded.first_tx_time, funders = excluded.funders, checked_at = excluded.checked_at`)
    .run(c.wallet, c.verdict, c.reason, c.first_tx_time, c.funders, c.checked_at ?? Date.now());
};
export const getWalletBlock = (db: DB, wallet: string) => db.prepare("select * from wallet_blocks where wallet = ?").get(wallet) as { wallet: string; reason: string; source: string; created_at: number } | undefined;
export const putWalletBlock = (db: DB, wallet: string, reason: string, source: "kol" | "funding" | "review" | "manual") => {
  db.prepare("insert into wallet_blocks(wallet, reason, source, created_at) values (?, ?, ?, ?) on conflict(wallet) do update set reason = excluded.reason, source = excluded.source").run(wallet, reason, source, Date.now());
};

/* ---------- payout holds ---------- */

export const heldPayouts = (db: DB, status: PayoutHold["status"] = "held") => db.prepare("select * from payout_holds where status = ? order by id").all(status) as PayoutHold[];
export const getHold = (db: DB, id: number) => db.prepare("select * from payout_holds where id = ?").get(id) as PayoutHold | undefined;
export const heldTotal = (db: DB) => (db.prepare("select coalesce(sum(amount), 0) n from payout_holds where status = 'held'").get() as { n: number }).n;
