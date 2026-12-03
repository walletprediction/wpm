/*
  Markets and rounds.

  A market is one graduated coin. It is made of rounds. In a round people bet $WPM on any listed KOL
  wallet that has not bought the coin yet. The first buy by any of those wallets settles the round
  (two wallets in the same slot are both winners): bettors on the winner split the pool (minus the fee
  on winnings), everyone else loses, and if nobody picked the winner every stake is refunded. A new round opens right away on the same coin
  without the wallets that already bought.

  All money movement here is plain code: it reads rows this server wrote and buys the watcher read
  from finalized chain data. No text from a user, a token feed or a memo ever reaches an amount,
  a recipient or a config value. Payouts and refunds go to the wallet stored on the bet row, and
  only to that wallet.
*/
import { saneCap } from "../feed/graduated.ts";
import { dexUrl } from "../feed/criteria.ts";
import { bigEnough } from "../watcher/parse.ts";
import type { DB } from "../db.ts";
import * as q from "../db/queries.ts";
import { assertMayBet } from "../gate/wallets.ts";
import { holdReason } from "../gate/flags.ts";
import type { MarketRow, RoundRow, BetRow, Buyer } from "../db/queries.ts";
import { tx } from "../db.ts";
import { config } from "../config.ts";
import { KOLS, KOL_BY_ID, laneLabel } from "../kols.ts";
import type { Escrow } from "../escrow/index.ts";
import { HttpError } from "../escrow/index.ts";
import { isSolanaAddress } from "../lib/base58.ts";
import { cleanLabel, safeImageUrl } from "../lib/text.ts";
import { quote, settlePool, shares, splitFee, totalPool, type Pools } from "./odds.ts";

export type { MarketRow, RoundRow, BetRow } from "../db/queries.ts";
export type Win = { kol: string; signature: string; slot: number; blockTime: number };

const UNIT = () => 10 ** config.wpmDecimals;
export const toUnits = (wpm: number) => Math.round(wpm * UNIT());
export const fromUnits = (u: number) => u / UNIT();
const windowMs = () => config.marketWindowHours * 3600_000;

export type NewMarket = {
  mint: string; symbol: string; name: string; imageUrl?: string | null; launchpad?: string | null; pool?: string | null;
  graduatedAt: number; mcapUsd?: number | null; liqUsd?: number | null; source: string; openedAt?: number;
};

/* $WPM is the site token, never a market people can bet on. */
export function isWpmCoin(symbol: string, mint?: string | null): boolean {
  if (symbol.replace(/^\$/, "").trim().toUpperCase() === "WPM") return true;
  return Boolean(config.wpmMint && mint && mint === config.wpmMint);
}

/* returns true when a new market was created. Anything that is not a real mint or ticker is refused. */
export function createMarket(db: DB, m: NewMarket): boolean {
  if (!isSolanaAddress(m.mint)) return false;
  const symbol = cleanLabel(m.symbol, 24), name = cleanLabel(m.name, 64) || symbol;
  if (!symbol || !Number.isFinite(m.graduatedAt) || isWpmCoin(symbol, m.mint)) return false;
  const now = Date.now();
  const opened = m.openedAt ?? Math.max(now, m.graduatedAt);
  return tx(db, () => {
    const res = db.prepare(`insert or ignore into markets
      (id, symbol, name, image_url, launchpad, pool, graduated_at, opened_at, closes_at, mcap_usd, liq_usd, status, source, created_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`).run(
      m.mint, symbol, name, safeImageUrl(m.imageUrl), cleanLabel(m.launchpad, 32) || null, isSolanaAddress(m.pool ?? "") ? m.pool! : null, m.graduatedAt, opened,
      opened + windowMs(), Number.isFinite(m.mcapUsd) ? m.mcapUsd! : null, Number.isFinite(m.liqUsd) ? m.liqUsd! : null, cleanLabel(m.source, 24), now);
    if (res.changes !== 1) return false;
    db.prepare("insert into rounds(market_id, number, opened_at, closes_at) values (?, 1, ?, ?)").run(m.mint, opened, opened + windowMs());
    return true;
  });
}

export function updateMarketStats(db: DB, mint: string, mcap: number | null, liq: number | null, vol24: number | null = null) {
  db.prepare("update markets set mcap_usd = coalesce(?, mcap_usd), liq_usd = coalesce(?, liq_usd), vol24_usd = coalesce(?, vol24_usd) where id = ?").run(mcap, liq, vol24, mint);
}

export function updateMarketQuality(db: DB, mint: string, row: {
  feesSol: number | null; feesToMcap: number | null; priceChange1h: number | null; priceChange24h: number | null;
  liqChange1h: number | null; fail: string | null;
}) {
  db.prepare(`update markets set fees_sol = ?, fees_to_mcap = ?, price_change_1h = ?, price_change_24h = ?,
    liq_change_1h = ?, quality_fail = ?, quality_at = ? where id = ?`).run(
    row.feesSol, row.feesToMcap, row.priceChange1h, row.priceChange24h, row.liqChange1h, row.fail, Date.now(), mint);
}

function hasOpenBets(db: DB, marketId: string): boolean {
  const n = (db.prepare(`select count(*) n from bets b join rounds r on r.id = b.round_id where r.market_id = ? and r.status = 'open'`).get(marketId) as { n: number }).n;
  return n > 0;
}

/* a failed quality check refunds and closes when people have bet; otherwise the market is only hidden and can come back */
export function applyQualityFail(db: DB, escrow: Escrow, m: MarketRow, reason: string): "closed" | "hidden" {
  if (hasOpenBets(db, m.id)) {
    closeMarket(db, escrow, m.id, reason);
    return "closed";
  }
  return "hidden";
}

import { getMarket, openMarkets, currentRound, getRound, latestFinishedRound, buyersOf } from "../db/queries.ts";
export { getMarket, openMarkets, currentRound, getRound, latestFinishedRound, buyersOf };

function poolsFor(db: DB, roundId: number): Pools {
  const p: Pools = {};
  for (const k of KOLS) p[k.id] = 0;
  for (const r of q.poolSums(db, roundId)) p[r.kol] = r.a;
  return p;
}

export function kolView(id: string) {
  const k = KOL_BY_ID.get(id)!;
  return { id: k.id, name: k.name, handle: k.handle, lane: laneLabel(k.lane), wallet: k.wallet, pfp: k.pfp };
}

export const solscan = (sig: string) => `https://solscan.io/tx/${sig}`;

export function proofOf(r: { proof_sig: string | null; proof_slot: number | null; proof_time: number | null; opened_at: number }) {
  return {
    signature: r.proof_sig, slot: r.proof_slot, time: r.proof_time,
    solscan: r.proof_sig ? solscan(r.proof_sig) : null,
    secondsAfterOpen: r.proof_time ? Math.max(0, Math.round((r.proof_time - r.opened_at) / 1000)) : null,
  };
}

/* every listed wallet, wallets that already bought last. Pools only cover the open round. */
/* how many real buys each listed wallet has made that the watcher has seen. Only used to order wallets nobody has bet on yet. */
export function buyCounts(db: DB): Map<string, number> {
  const rows = db.prepare("select wallet, count(*) n from seen_buys group by wallet").all() as { wallet: string; n: number }[];
  const byWallet = new Map(rows.map((r) => [r.wallet, r.n]));
  return new Map(KOLS.map((k) => [k.id, byWallet.get(k.wallet) ?? 0]));
}

/* a stable per coin shuffle, so wallets nobody has bet on do not appear in the same order on every card. It is not a prediction. */
const spread = (mint: string, kol: string) => { let h = 2166136261; for (const c of mint + kol) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };

function outcomes(p: Pools, buyers: Buyer[], seen: Map<string, number> = new Map(), mint = "", off: Set<string> = new Set()) {
  const s = shares(p);
  const bought = new Map(buyers.map((b) => [b.kol, b]));
  return KOLS.filter((k) => !off.has(k.id)).map((k) => {
    const b = bought.get(k.id);
    return {
      kol: kolView(k.id), pool: fromUnits(p[k.id] ?? 0), pct: b ? 0 : s[k.id] ?? 0, in: !!b,
      boughtAt: b ? b.block_time : null, proof: b ? solscan(b.signature) : null, buysSeen: seen.get(k.id) ?? 0,
    };
  }).sort((a, b) => Number(a.in) - Number(b.in) || b.pool - a.pool || b.buysSeen - a.buysSeen || spread(mint, a.kol.id) - spread(mint, b.kol.id) || a.kol.name.localeCompare(b.kol.name));
}

/* every wallet that won a round, each with its own proof. More than one only on a same slot tie. */
function winnersOf(r: RoundRow & { winners?: string | null }, buyers: Buyer[]) {
  const ids = (r.winners ?? r.winner ?? "").split(",").filter(Boolean);
  return ids.map((k) => { const b = buyers.find((x) => x.kol === k); return { kol: kolView(k), solscan: b ? solscan(b.signature) : null, at: b ? b.block_time : null }; });
}

export function marketSummary(db: DB, m: MarketRow, seen: Map<string, number> = buyCounts(db)) {
  const round = currentRound(db, m.id) ?? latestFinishedRound(db, m.id)!;
  const buyers = buyersOf(db, m.id);
  const p = round.status === "open" ? poolsFor(db, round.id) : poolsFor(db, round.id);
  const bettors = (db.prepare("select count(distinct wallet) n from bets where round_id = ?").get(round.id) as { n: number }).n;
  const last = db.prepare("select r.number, r.winner, r.proof_sig, r.proof_time from rounds r where r.market_id = ? and r.status = 'settled' order by r.number desc limit 1").get(m.id) as
    { number: number; winner: string; proof_sig: string; proof_time: number } | undefined;
  const off = q.inactiveKolIds(db);
  return {
    id: m.id, mint: m.id, symbol: m.symbol, name: m.name, image: `/img/coin/${m.id}`,
    launchpad: m.launchpad, graduatedAt: m.graduated_at, marketOpenedAt: m.opened_at,
    openedAt: round.opened_at, closesAt: round.closes_at, closedAt: m.closed_at,
    mcapUsd: saneCap(m.mcap_usd, m.liq_usd) ? m.mcap_usd : null, liqUsd: m.liq_usd, status: m.status,
    round: { id: round.id, number: round.number, status: round.status, openedAt: round.opened_at, closesAt: round.closes_at },
    roundsSettled: (db.prepare("select count(*) n from rounds where market_id = ? and status = 'settled'").get(m.id) as { n: number }).n,
    alreadyIn: buyers.length, listed: KOLS.filter((k) => !off.has(k.id)).length,
    volume: fromUnits(totalPool(p)), bettors,
    top: outcomes(p, buyers, seen, m.id, off).filter((o) => !o.in).slice(0, 3),
    lastBuy: last ? { kol: kolView(last.winner), round: last.number, at: last.proof_time, proof: solscan(last.proof_sig) } : null,
    closeReason: m.status === "closed" ? m.void_reason : null,
  };
}

export function listMarkets(db: DB, opts: { sort?: string; status?: string; q?: string; limit?: number }) {
  const status = opts.status ?? "open";
  let rows = (status === "all"
    ? db.prepare("select * from markets order by graduated_at desc limit 200").all()
    : status === "settled"
      ? db.prepare("select * from markets where id in (select market_id from rounds where status = 'settled') order by graduated_at desc limit 200").all()
      : db.prepare("select * from markets where status = ? order by graduated_at desc limit 200").all(status === "closed" ? "closed" : "open")) as MarketRow[];
  if (status === "open") rows = rows.filter((m) => !offFilterReason(m) && !m.quality_fail);
  rows = rows.filter((m) => !isWpmCoin(m.symbol, m.id));
  const seen = buyCounts(db);
  let list = rows.map((m) => marketSummary(db, m, seen));
  const q = (opts.q ?? "").trim().toLowerCase().slice(0, 64);
  if (q) list = list.filter((m) => `${m.symbol} ${m.name} ${m.mint}`.toLowerCase().includes(q));
  if (opts.sort === "new") list.sort((a, b) => b.graduatedAt - a.graduatedAt);
  else if (opts.sort === "closing") list.sort((a, b) => a.closesAt - b.closesAt);
  else list.sort((a, b) => b.volume - a.volume || b.roundsSettled - a.roundsSettled || b.graduatedAt - a.graduatedAt);
  return list.slice(0, opts.limit ?? 60);
}

function betView(b: BetRow & { round_no?: number }) {
  return { id: b.id, round: b.round_no ?? null, kol: kolView(b.kol), amount: fromUnits(b.amount), placedAt: b.placed_at, status: b.status, payout: fromUnits(b.payout), fee: fromUnits(b.fee) };
}

export function marketDetail(db: DB, id: string, wallet?: string | null) {
  const m = getMarket(db, id);
  if (!m || isWpmCoin(m.symbol, m.id)) throw new HttpError(404, "No market for that coin.");
  const summary = marketSummary(db, m);
  const round = summary.round;
  const p = poolsFor(db, round.id);
  const buyers = buyersOf(db, id);
  const outs = outcomes(p, buyers, buyCounts(db), id, q.inactiveKolIds(db));
  const bets = db.prepare("select * from bets where round_id = ? order by placed_at").all(round.id) as BetRow[];
  /* odds history of the live round: share of the top 3 after each bet */
  const top = outs.filter((o) => !o.in).slice(0, 3).map((o) => o.kol.id);
  const run: Pools = {};
  const history: { t: number; pct: number[] }[] = [];
  for (const b of bets) {
    run[b.kol] = (run[b.kol] ?? 0) + b.amount;
    const s = shares(run);
    history.push({ t: b.placed_at, pct: top.map((k) => s[k] ?? 0) });
  }
  const activity = bets.slice(-8).reverse().map((b) => ({ wallet: b.wallet, kol: kolView(b.kol), amount: fromUnits(b.amount), at: b.placed_at }));
  const mine = wallet
    ? (db.prepare("select b.*, r.number round_no from bets b join rounds r on r.id = b.round_id where b.market_id = ? and b.wallet = ? order by b.placed_at").all(id, wallet) as (BetRow & { round_no: number })[]).map(betView)
    : [];
  const finished = db.prepare("select * from rounds where market_id = ? and status != 'open' order by number desc").all(id) as RoundRow[];
  const rounds = finished.map((r) => ({
    number: r.number, status: r.status, openedAt: r.opened_at, settledAt: r.settled_at,
    winner: r.winner ? kolView(r.winner) : null, proof: r.winner ? proofOf(r) : null, winners: winnersOf(r, buyers),
    pool: fromUnits(r.pool), paid: fromUnits(r.winnings), voidReason: r.void_reason,
  }));
  const alsoIn = buyers.filter((b) => b.round_id === null).map((b) => ({ kol: kolView(b.kol), at: b.block_time, solscan: solscan(b.signature) }));
  return { ...summary, limits: { minBet: config.minBet, maxBet: config.maxBet, maxWalletRound: config.maxWalletRound, maxWalletShare: config.maxWalletShare, shareCapFloor: config.shareCapFloor, cutoffSeconds: config.betCutoffSeconds, maxRounds: config.maxRoundsPerMarket }, poolTotal: fromUnits(totalPool(p)), outcomes: outs, history, historyKols: top, activity, myBets: mine, rounds, alsoIn, feeBps: config.feeBps, voidReason: m.void_reason };
}

/* the result of one finished round, with the caller's own bets on it */
export function roundResult(db: DB, id: string, wallet: string | null, number?: number) {
  const m = getMarket(db, id);
  if (!m) throw new HttpError(404, "No market for that coin.");
  const r = number ? getRound(db, id, number) : latestFinishedRound(db, id);
  if (!r) return { marketStatus: m.status, round: null, status: "none", winner: null, winners: [] as ReturnType<typeof winnersOf>, proof: null, voidReason: null, mine: [], staked: 0, paid: 0, pool: 0 };
  const mine = wallet
    ? (db.prepare("select b.*, ? round_no from bets b where b.round_id = ? and b.wallet = ? order by b.placed_at").all(r.number, r.id, wallet) as (BetRow & { round_no: number })[]).map(betView)
    : [];
  return {
    marketStatus: m.status, round: r.number, status: r.status, winner: r.winner ? kolView(r.winner) : null, winners: winnersOf(r, buyersOf(db, id)),
    proof: r.winner ? proofOf(r) : null, voidReason: r.void_reason ?? (m.status === "closed" ? m.void_reason : null), mine,
    staked: mine.reduce((a, b) => a + b.amount, 0), paid: mine.reduce((a, b) => a + b.payout, 0), pool: fromUnits(r.pool),
  };
}

export function quoteBet(db: DB, id: string, kol: string, amountWpm: number) {
  if (!KOL_BY_ID.has(kol)) throw new HttpError(400, "Unknown wallet.");
  const r = currentRound(db, id);
  if (!r) throw new HttpError(409, "This market is closed.");
  const q = quote(poolsFor(db, r.id), kol, toUnits(amountWpm), config.feeBps);
  return { stake: fromUnits(q.stake), winnings: fromUnits(q.winnings), fee: fromUnits(q.fee), payout: fromUnits(q.payout), share: q.share, feeBps: config.feeBps, round: r.number };
}

export function placeBet(db: DB, escrow: Escrow, wallet: string, id: string, kol: string, amountWpm: number) {
  if (typeof kol !== "string" || !KOL_BY_ID.has(kol)) throw new HttpError(400, "Unknown wallet.");
  if (!isSolanaAddress(wallet)) throw new HttpError(400, "That is not a Solana address.");
  if (!Number.isFinite(amountWpm) || amountWpm < config.minBet || amountWpm > config.maxBet) {
    throw new HttpError(400, `Bets are ${config.minBet} to ${config.maxBet.toLocaleString("en-US")} $WPM.`);
  }
  const amount = toUnits(Math.floor(amountWpm));
  return tx(db, () => {
    assertMayBet(db, wallet); /* listed wallets, the block list, and the stored on chain verdict (see gate/wallets.ts) */
    if (q.inactiveKolIds(db).has(kol)) throw new HttpError(409, "That wallet is not in play right now.");
    const m = getMarket(db, id);
    if (!m || isWpmCoin(m.symbol, m.id)) throw new HttpError(404, "No market for that coin.");
    const now = Date.now();
    const round = currentRound(db, id);
    if (m.status !== "open" || !round || now >= round.closes_at) throw new HttpError(409, "This market is closed.");
    if (db.prepare("select 1 from market_buyers where market_id = ? and kol = ?").get(id, kol)) {
      throw new HttpError(409, `${KOL_BY_ID.get(kol)!.name} already bought this coin. Pick a wallet that has not.`);
    }
    /* limits on insiders and whales: a cap per wallet per round, and a cap on one wallet's share of the pool */
    const row = db.prepare("select coalesce(sum(case when wallet = ? then amount else 0 end), 0) mine, coalesce(sum(amount), 0) total from bets where round_id = ?").get(wallet, round.id) as { mine: number; total: number };
    const mineAfter = row.mine + amount, totalAfter = row.total + amount;
    if (config.maxRoundPool > 0 && totalAfter > toUnits(config.maxRoundPool)) {
      throw new HttpError(409, `This round's pool is capped at ${config.maxRoundPool.toLocaleString("en-US")} $WPM while real betting is new. Try the next round.`);
    }
    if (mineAfter > toUnits(config.maxWalletRound)) {
      throw new HttpError(400, `One wallet can stake at most ${config.maxWalletRound.toLocaleString("en-US")} $WPM in a round. You have ${Math.floor(fromUnits(row.mine)).toLocaleString("en-US")} $WPM in this one.`);
    }
    if (mineAfter > toUnits(config.shareCapFloor) && mineAfter > totalAfter * config.maxWalletShare) {
      throw new HttpError(409, `One wallet can hold at most ${Math.round(config.maxWalletShare * 100)}% of a round's pool once it is past ${config.shareCapFloor.toLocaleString("en-US")} $WPM. Stake less, or wait for more bets.`);
    }
    escrow.ensureAccount(wallet);
    const r = db.prepare("insert into bets(market_id, round_id, wallet, kol, amount, placed_at) values (?, ?, ?, ?, ?, ?)").run(id, round.id, wallet, kol, amount, now);
    escrow.debit(wallet, amount, `bet ${r.lastInsertRowid} ${id} ${kol}`);
    return { id: Number(r.lastInsertRowid), round: round.number, balance: fromUnits(escrow.balance(wallet)) };
  });
}

/* remember that a listed wallet bought this coin. roundId is null for a buy that landed between rounds. */
export function recordBuyer(db: DB, marketId: string, win: Win, roundId: number | null) {
  db.prepare("insert or ignore into market_buyers(market_id, kol, signature, slot, block_time, round_id) values (?, ?, ?, ?, ?, ?)")
    .run(marketId, win.kol, win.signature, win.slot, win.blockTime, roundId);
}

/*
  Settle the open round on the earliest buy(s). `wins` is one buy, or several when listed wallets bought in the same
  slot: the order inside a block cannot be proven from public data, so a same slot tie makes all of them winners and
  their bettors split the pool together.
  Refunded instead of settled:
    bets placed within BET_CUTOFF_SECONDS before the buy's block time or later (someone may have seen the buy land),
    bets on a wallet that had already bought before this round could be settled (that wallet can never win it).
  Opens the next round unless every listed wallet has bought or the coin hit the round limit.
  opts.nextOpenedAt lets a replay open the next round at a past time; live it is always now.
  Safe to call twice: a round that is no longer open, or a wallet that is already in, returns null and changes nothing.
*/
export function settleRound(db: DB, escrow: Escrow, id: string, wins: Win | Win[], opts: { nextOpenedAt?: number } = {}) {
  const list = (Array.isArray(wins) ? wins : [wins]).filter((w) => KOL_BY_ID.has(w.kol));
  if (!list.length) return null;
  return tx(db, () => {
    const m = getMarket(db, id);
    const round = m && m.status === "open" ? currentRound(db, id) : undefined;
    if (!m || !round) return null;
    const inBefore = new Set((db.prepare("select kol from market_buyers where market_id = ?").all(id) as { kol: string }[]).map((r) => r.kol));
    const fresh = list.filter((w, i) => !inBefore.has(w.kol) && list.findIndex((x) => x.kol === w.kol) === i);
    if (!fresh.length) return null; /* already in, cannot settle again */
    const win = fresh[0];
    const cutoff = Math.min(...fresh.map((w) => w.blockTime)) - config.betCutoffSeconds * 1000;
    const all = db.prepare("select * from bets where round_id = ? and status = 'open'").all(round.id) as BetRow[];
    const winKols = new Set(fresh.map((w) => w.kol));
    const refund = all.filter((b) => b.placed_at >= cutoff || (inBefore.has(b.kol) && !winKols.has(b.kol)));
    const refundIds = new Set(refund.map((b) => b.id));
    const fair = all.filter((b) => !refundIds.has(b.id));
    const s = settlePool(fair.map((b) => ({ id: b.id, kol: b.kol, amount: b.amount })), fresh.map((w) => w.kol), config.feeBps);
    const upd = db.prepare("update bets set status = ?, payout = ?, fee = ? where id = ?");
    const byId = new Map(fair.map((b) => [b.id, b]));
    const ctx = { roundId: round.id, kol: win.kol, buyTime: Math.min(...fresh.map((w) => w.blockTime)) };
    const winning = s.results.filter((r) => r.status === "won").map((r) => byId.get(r.id)!);
    let winnings = 0, held = 0, heldAmount = 0;
    for (const r of s.results) {
      const b = byId.get(r.id)!;
      if (r.status === "won") winnings += r.payout - b.amount;
      /* a winning bet that trips a review flag is neither paid nor refunded: it waits as 'held' until a person releases or rejects it */
      const why = r.status === "won" ? holdReason(db, b, r.payout, ctx, winning) : null;
      if (why) {
        upd.run("held", 0, r.fee, r.id);
        db.prepare("insert into payout_holds(bet_id, wallet, round_id, amount, stake, reason, created_at) values (?, ?, ?, ?, ?, ?, ?)").run(b.id, b.wallet, round.id, r.payout, b.amount, why, Date.now());
        held++; heldAmount += r.payout;
        continue;
      }
      upd.run(r.status, r.payout, r.fee, r.id);
      /* the only recipient is the wallet on the bet row, and the ledger allows one credit per bet */
      if (r.payout > 0) escrow.credit(b.wallet, r.payout, r.status === "won" ? "payout" : "refund", `bet#${b.id} ${r.status === "won" ? "payout" : "refund"}`);
    }
    for (const b of refund) { upd.run("refunded", b.amount, 0, b.id); escrow.credit(b.wallet, b.amount, "refund", `bet#${b.id} refund`); }
    const f = splitFee(s.fee, config.feeSplitBps);
    const now = Date.now();
    db.prepare("insert or replace into round_fees(round_id, market_id, total, team, buybacks, winners_pot, marketing, at) values (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(round.id, id, s.fee, f.team, f.buybacks, f.winnersPot + s.dust, f.marketing, now);
    db.prepare("update rounds set status = 'settled', winner = ?, winners = ?, proof_sig = ?, proof_slot = ?, proof_time = ?, settled_at = ?, pool = ?, winnings = ?, fee = ? where id = ?")
      .run(win.kol, fresh.map((w) => w.kol).join(","), win.signature, win.slot, win.blockTime, now, s.total, winnings, s.fee, round.id);
    for (const w of fresh) recordBuyer(db, id, w, round.id);
    q.insertSettlement(db, { round_id: round.id, market_id: id, round_number: round.number, winning_kol: win.kol, winners: fresh.map((w) => w.kol).join(","), buy_sig: win.signature, slot: win.slot,
      block_time: win.blockTime, solscan_url: solscan(win.signature), pool: s.total, winnings, fee: s.fee, settled_at: now });
    let next: number | null = null, closed = false;
    const inCount = (db.prepare("select count(*) n from market_buyers where market_id = ?").get(id) as { n: number }).n;
    const settledCount = (db.prepare("select count(*) n from rounds where market_id = ? and status = 'settled'").get(id) as { n: number }).n;
    if (inCount >= KOLS.length || settledCount >= config.maxRoundsPerMarket) {
      const why = inCount >= KOLS.length ? "Every listed wallet has bought this coin, so the market is done." : `This coin has had ${config.maxRoundsPerMarket} rounds, so the market is done and its slot goes to a fresh coin.`;
      db.prepare("update markets set status = 'closed', closed_at = ?, void_reason = ? where id = ?").run(now, why, id);
      closed = true;
    } else {
      const opened = opts.nextOpenedAt ?? now;
      next = round.number + 1;
      db.prepare("insert into rounds(market_id, number, opened_at, closes_at) values (?, ?, ?, ?)").run(id, next, opened, opened + windowMs());
      db.prepare("update markets set closes_at = ? where id = ?").run(opened + windowMs(), id);
    }
    return { round: round.number, winner: win.kol, winners: fresh.map((w) => w.kol), fee: s.fee, split: f, dust: s.dust, refundedAll: s.refundedAll, late: refund.length, next, closed, winnings, held, heldAmount };
  });
}

/*
  Review of held payouts (a person runs these through scripts/review-holds.ts; there is no HTTP route for them).
  release: the bet is paid exactly as it would have been.
  reject:  the stake is refunded, the winnings are forfeited into the round's winners pot, and the wallet is blocked.
  Either way the hold is closed in the same transaction that moves the money, so it can not be done twice.
*/
export function releaseHold(db: DB, escrow: Escrow, holdId: number, note = "") {
  return tx(db, () => {
    const h = q.getHold(db, holdId);
    if (!h || h.status !== "held") return null;
    const b = db.prepare("select * from bets where id = ?").get(h.bet_id) as BetRow;
    db.prepare("update bets set status = 'won', payout = ? where id = ?").run(h.amount, b.id);
    escrow.credit(b.wallet, h.amount, "payout", `bet#${b.id} payout`);
    db.prepare("update payout_holds set status = 'released', reviewed_at = ?, note = ? where id = ?").run(Date.now(), note, h.id);
    return { bet: b.id, wallet: b.wallet, paid: h.amount };
  });
}
export function rejectHold(db: DB, escrow: Escrow, holdId: number, note = "") {
  return tx(db, () => {
    const h = q.getHold(db, holdId);
    if (!h || h.status !== "held") return null;
    const b = db.prepare("select * from bets where id = ?").get(h.bet_id) as BetRow;
    db.prepare("update bets set status = 'refunded', payout = ?, fee = 0 where id = ?").run(h.stake, b.id);
    escrow.credit(b.wallet, h.stake, "refund", `bet#${b.id} refund`);
    db.prepare("update round_fees set winners_pot = winners_pot + ? where round_id = ?").run(h.amount - h.stake, h.round_id);
    db.prepare("update payout_holds set status = 'rejected', reviewed_at = ?, note = ? where id = ?").run(Date.now(), note, h.id);
    q.putWalletBlock(db, b.wallet, `payout rejected: ${h.reason}`, "review");
    return { bet: b.id, wallet: b.wallet, refunded: h.stake, forfeited: h.amount - h.stake };
  });
}

/* close the market: the open round is refunded in full and no new round opens */
export function closeMarket(db: DB, escrow: Escrow, id: string, reason: string) {
  return tx(db, () => {
    const m = getMarket(db, id);
    if (!m || m.status !== "open") return false;
    const round = currentRound(db, id);
    const now = Date.now();
    if (round) {
      const all = db.prepare("select * from bets where round_id = ? and status = 'open'").all(round.id) as BetRow[];
      for (const b of all) {
        db.prepare("update bets set status = 'refunded', payout = ? where id = ?").run(b.amount, b.id);
        escrow.credit(b.wallet, b.amount, "refund", `bet#${b.id} refund`);
      }
      db.prepare("update rounds set status = 'void', void_reason = ?, settled_at = ? where id = ?").run(reason, now, round.id);
    }
    db.prepare("update markets set status = 'closed', closed_at = ?, void_reason = ? where id = ?").run(now, reason, id);
    return true;
  });
}

export function closeExpired(db: DB, escrow: Escrow, now = Date.now()) {
  const rows = db.prepare(`select m.id from markets m join rounds r on r.market_id = m.id and r.status = 'open'
    where m.status = 'open' and r.closes_at <= ?`).all(now) as { id: string }[];
  for (const r of rows) closeMarket(db, escrow, r.id, `No listed wallet bought within ${config.marketWindowHours} hours of this round, so every bet was refunded and the market closed.`);
  return rows.length;
}

/* expire these markets' open rounds, but only the ones that really are past their deadline now */
export function closeExpiredIds(db: DB, escrow: Escrow, ids: string[], now = Date.now()) {
  let n = 0;
  for (const id of ids) {
    const r = currentRound(db, id);
    if (r && r.closes_at <= now && closeMarket(db, escrow, id, `No listed wallet bought within ${config.marketWindowHours} hours of this round, so every bet was refunded and the market closed.`)) n++;
  }
  return n;
}

/* why a live market should come off the board: too old since graduation, or live cap/liquidity no longer pass. */
export type FilterRules = {
  minMcapUsd: number; minLiquidityUsd: number; maxMcapToLiq: number; maxKeepAgeMin: number;
};

export function offFilterReason(
  m: { graduated_at: number; mcap_usd: number | null; liq_usd: number | null },
  now = Date.now(),
  rules: FilterRules = config.feed,
): "age" | "filters" | null {
  if (Number.isFinite(m.graduated_at) && now - m.graduated_at > rules.maxKeepAgeMin * 60_000) return "age";
  const mcap = m.mcap_usd, liq = m.liq_usd;
  if (mcap != null && mcap < rules.minMcapUsd) return "filters";
  if (liq != null && liq < rules.minLiquidityUsd) return "filters";
  if (mcap && liq && mcap / liq > rules.maxMcapToLiq) return "filters";
  return null;
}

function closeReason(why: "age" | "filters") {
  if (why === "age") {
    const hours = Math.round(config.feed.maxKeepAgeMin / 60);
    return `This coin graduated more than ${hours} hours ago, so the open round was refunded and the market closed.`;
  }
  return "This coin no longer passes the market filters (market cap or liquidity), so the open round was refunded and the market closed.";
}

export function closeIfOffFilters(db: DB, escrow: Escrow, m: MarketRow, now = Date.now()) {
  const why = offFilterReason(m, now);
  if (!why) return false;
  return closeMarket(db, escrow, m.id, closeReason(why));
}

/*
  Keeping the board alive. A market slot is worth keeping only while the coin trades:
    dead coin: fresh stats show less than FEED_MIN_VOL24H_USD of volume in 24h and the market is at least 2h old, so it closes.
    full board: a better coin (liquidity at least FEED_EVICT_LIQ_RATIO times larger) replaces the weakest market, but only a
    market with no bets in its open round, at least 1h old, with no round settled in the last 3h. Markets people are playing stay.
    round limit: a coin closes after MAX_ROUNDS_PER_MARKET settled rounds (see settleRound).
*/
export function closeIfDead(db: DB, escrow: Escrow, m: MarketRow, now = Date.now()) {
  const v = m.vol24_usd;
  if (v == null || v >= config.feed.minVolume24hUsd || now - m.opened_at < 2 * 3600_000) return false;
  return closeMarket(db, escrow, m.id, `This coin stopped trading (under $${config.feed.minVolume24hUsd.toLocaleString("en-US")} in 24 hours), so the open round was refunded and the market closed.`);
}

export function evictWeakest(db: DB, escrow: Escrow, incomingLiqUsd: number, now = Date.now()): string | null {
  const rows = db.prepare(`select m.* from markets m where m.status = 'open'
    and m.opened_at <= ? 
    and not exists (select 1 from bets b join rounds r on r.id = b.round_id where r.market_id = m.id and r.status = 'open')
    and not exists (select 1 from rounds r where r.market_id = m.id and r.status = 'settled' and r.settled_at > ?)
    order by coalesce(m.liq_usd, 0) asc, m.opened_at asc limit 1`).all(now - 3600_000, now - 3 * 3600_000) as MarketRow[];
  const w = rows[0];
  if (!w || incomingLiqUsd < (w.liq_usd ?? 0) * config.feed.evictLiqRatio) return null;
  return closeMarket(db, escrow, w.id, "A stronger coin took this slot, and nobody had bet on this round, so the market closed.") ? w.id : null;
}

export function myBets(db: DB, wallet: string) {
  const rows = db.prepare(`select b.*, r.number round_no, r.status r_status, r.winner, r.proof_sig, m.symbol, m.status m_status
    from bets b join rounds r on r.id = b.round_id join markets m on m.id = b.market_id
    where b.wallet = ? order by b.placed_at desc limit 200`).all(wallet) as (BetRow & { round_no: number; r_status: string; winner: string | null; proof_sig: string | null; symbol: string; m_status: string })[];
  return rows.map((r) => ({
    ...betView(r), marketId: r.market_id, symbol: r.symbol, image: `/img/coin/${r.market_id}`, marketStatus: r.m_status, roundStatus: r.r_status,
    winner: r.winner ? kolView(r.winner) : null, proof: r.proof_sig ? solscan(r.proof_sig) : null,
  }));
}

export type PortfolioBet = ReturnType<typeof myBets>[number] & {
  share: number | null;
  potentialPayout: number | null;
  pnl: number | null;
};

/* open bets include the pick's current pool share and what this stake would pay if it won now.
   settled bets carry a realized pnl; held wins are listed but not counted until they are released.
   pnl is null when nothing has settled yet, so the page does not invent a zero. */
export function portfolio(db: DB, wallet: string) {
  const rows = db.prepare(`select b.*, r.number round_no, r.status r_status, r.winner, r.proof_sig, m.symbol, m.status m_status
    from bets b join rounds r on r.id = b.round_id join markets m on m.id = b.market_id
    where b.wallet = ? order by b.placed_at desc limit 200`).all(wallet) as (BetRow & { round_no: number; r_status: string; winner: string | null; proof_sig: string | null; symbol: string; m_status: string })[];
  const open: PortfolioBet[] = [];
  const settled: PortfolioBet[] = [];
  let pnl = 0;
  let realized = false;
  for (const r of rows) {
    const base = {
      ...betView(r), marketId: r.market_id, symbol: r.symbol, image: `/img/coin/${r.market_id}`, marketStatus: r.m_status, roundStatus: r.r_status,
      winner: r.winner ? kolView(r.winner) : null, proof: r.proof_sig ? solscan(r.proof_sig) : null,
      share: null as number | null, potentialPayout: null as number | null, pnl: null as number | null,
    };
    if (r.status === "open") {
      const p = poolsFor(db, r.round_id);
      const p0 = { ...p, [r.kol]: Math.max(0, (p[r.kol] ?? 0) - r.amount) };
      const q = quote(p0, r.kol, r.amount, config.feeBps);
      open.push({ ...base, share: shares(p)[r.kol] ?? 0, potentialPayout: fromUnits(q.payout) });
    } else {
      let one: number | null = null;
      if (r.status === "won") { one = fromUnits(r.payout) - fromUnits(r.amount); pnl += one; realized = true; }
      else if (r.status === "lost") { one = -fromUnits(r.amount); pnl += one; realized = true; }
      else if (r.status === "refunded") { one = 0; realized = true; }
      settled.push({ ...base, pnl: one });
    }
  }
  return { open, settled, pnl: realized ? pnl : null };
}

export function recentPaid(db: DB, limit = 3) {
  const rows = db.prepare(`select r.market_id id, r.number, m.symbol, r.winner, r.proof_sig, r.winnings paid
    from rounds r join markets m on m.id = r.market_id where r.status = 'settled' order by r.settled_at desc limit ?`).all(limit) as
    { id: string; number: number; symbol: string; winner: string; proof_sig: string; paid: number }[];
  return rows.map((r) => ({ marketId: r.id, round: r.number, symbol: r.symbol, kol: kolView(r.winner), paid: fromUnits(r.paid), proof: solscan(r.proof_sig) }));
}

/* real buys by listed wallets, newest first. A row is shown when the watcher stored a
   quality snapshot that passed (fresh at the buy, market cap, liquidity, hard fee floor,
   no crash) or, for older rows, when it is a buy of a coin we already have as a market.
   The coin does not have to be on the Open Markets board. open is true only while a
   market for it is still listed there, so the page can link to it; otherwise the page
   links the coin to DexScreener. Settlement still uses the open-round window. */
export function recentBuys(db: DB, limit = 30) {
  const cap = Math.max(1, Math.min(50, Math.floor(Number(limit) || 30)));
  const rows = db.prepare(`select s.wallet, s.signature, s.block_time t, s.paid_lamports, s.paid_stable,
      s.mint, s.quality_ok, s.symbol s_symbol, s.image_url, s.mcap_usd s_mcap, s.liq_usd s_liq, s.graduated_at s_grad,
      m.id market_id, m.symbol m_symbol, m.status, m.mcap_usd, m.liq_usd, m.graduated_at, m.quality_fail
    from seen_buys s left join markets m on m.id = s.mint
    where s.paid_lamports is not null and s.paid_stable is not null
      and (s.quality_ok = 1 or (s.quality_ok is null and m.id is not null and s.block_time >= m.graduated_at))
    order by s.block_time desc, s.slot desc, s.tx_index desc, s.signature desc
    limit ?`).all(cap * 8) as {
      wallet: string; signature: string; t: number; paid_lamports: string; paid_stable: string;
      mint: string; quality_ok: number | null; s_symbol: string | null; image_url: string | null;
      s_mcap: number | null; s_liq: number | null; s_grad: number | null;
      market_id: string | null; m_symbol: string | null; status: string | null;
      mcap_usd: number | null; liq_usd: number | null; graduated_at: number | null; quality_fail: string | null;
    }[];
  const out: {
    kol: ReturnType<typeof kolView>; symbol: string; marketId: string; image: string; at: number; proof: string;
    paidSol: number | null; paidUsdc: number | null; mcapUsd: number | null; open: boolean; coinUrl: string;
  }[] = [];
  for (const r of rows) {
    if (out.length >= cap) break;
    const symbol = r.s_symbol || r.m_symbol;
    if (!symbol || isWpmCoin(symbol, r.mint)) continue;
    const k = KOLS.find((x) => x.wallet === r.wallet);
    if (!k) continue;
    let lamports = 0n, stable = 0n;
    try { lamports = BigInt(r.paid_lamports); stable = BigInt(r.paid_stable); } catch { continue; }
    if (!bigEnough(lamports, stable)) continue;
    const paidSol = lamports > 0n ? Number(lamports) / 1e9 : null;
    const paidUsdc = stable > 0n ? Number(stable) / 1e6 : null;
    const mcap = r.s_mcap ?? r.mcap_usd;
    const liq = r.s_liq ?? r.liq_usd;
    const listed = !!r.market_id && r.status === "open" && !r.quality_fail && !offFilterReason({ graduated_at: r.graduated_at ?? r.s_grad ?? 0, mcap_usd: r.mcap_usd, liq_usd: r.liq_usd });
    out.push({
      kol: kolView(k.id), symbol, marketId: r.mint, image: `/img/coin/${r.mint}`, at: r.t, proof: solscan(r.signature),
      paidSol, paidUsdc, mcapUsd: saneCap(mcap, liq) ? mcap : null, open: listed, coinUrl: dexUrl(r.mint),
    });
  }
  return out;
}
