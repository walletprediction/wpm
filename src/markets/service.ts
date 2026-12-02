import { saneCap } from "../feed/graduated.ts";
import type { DB } from "../db.ts";
import { tx } from "../db.ts";
import { config } from "../config.ts";
import { KOLS, KOL_BY_ID, laneLabel } from "../kols.ts";
import type { Escrow } from "../escrow/index.ts";
import { HttpError } from "../escrow/index.ts";
import { quote, settlePool, shares, splitFee, totalPool, type Pools } from "./odds.ts";

export type MarketRow = {
  id: string; symbol: string; name: string; image_url: string | null; launchpad: string | null; pool: string | null;
  graduated_at: number; opened_at: number; closes_at: number; mcap_usd: number | null; liq_usd: number | null;
  status: "open" | "settled" | "void"; winner: string | null; proof_sig: string | null; proof_slot: number | null;
  proof_time: number | null; settled_at: number | null; void_reason: string | null; source: string | null; created_at: number; token_program?: string | null;
};
export type BetRow = { id: number; market_id: string; wallet: string; kol: string; amount: number; placed_at: number; status: string; payout: number; fee: number };

const UNIT = () => 10 ** config.wpmDecimals;
export const toUnits = (wpm: number) => Math.round(wpm * UNIT());
export const fromUnits = (u: number) => u / UNIT();

export type NewMarket = {
  mint: string; symbol: string; name: string; imageUrl?: string | null; launchpad?: string | null; pool?: string | null;
  graduatedAt: number; mcapUsd?: number | null; liqUsd?: number | null; source: string; openedAt?: number;
};

export function createMarket(db: DB, m: NewMarket): boolean {
  const now = Date.now();
  const opened = m.openedAt ?? Math.max(now, m.graduatedAt);
  const res = db.prepare(`insert or ignore into markets
    (id, symbol, name, image_url, launchpad, pool, graduated_at, opened_at, closes_at, mcap_usd, liq_usd, status, source, created_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`).run(
    m.mint, m.symbol, m.name, m.imageUrl ?? null, m.launchpad ?? null, m.pool ?? null, m.graduatedAt, opened,
    opened + config.marketWindowHours * 3600_000, m.mcapUsd ?? null, m.liqUsd ?? null, m.source, now);
  return res.changes === 1;
}

export function updateMarketStats(db: DB, mint: string, mcap: number | null, liq: number | null) {
  db.prepare("update markets set mcap_usd = coalesce(?, mcap_usd), liq_usd = coalesce(?, liq_usd) where id = ?").run(mcap, liq, mint);
}

export function getMarket(db: DB, id: string): MarketRow | undefined {
  return db.prepare("select * from markets where id = ?").get(id) as MarketRow | undefined;
}

export function openMarkets(db: DB): MarketRow[] {
  return db.prepare("select * from markets where status = 'open' order by opened_at").all() as MarketRow[];
}

function poolsFor(db: DB, id: string, before?: number): Pools {
  const p: Pools = {};
  for (const k of KOLS) p[k.id] = 0;
  const rows = (before
    ? db.prepare("select kol, sum(amount) a from bets where market_id = ? and placed_at < ? group by kol").all(id, before)
    : db.prepare("select kol, sum(amount) a from bets where market_id = ? group by kol").all(id)) as { kol: string; a: number }[];
  for (const r of rows) p[r.kol] = r.a;
  return p;
}

function kolView(id: string) {
  const k = KOL_BY_ID.get(id)!;
  return { id: k.id, name: k.name, handle: k.handle, lane: laneLabel(k.lane), wallet: k.wallet, pfp: k.pfp };
}

function outcomes(p: Pools) {
  const s = shares(p);
  return KOLS.map((k) => ({ kol: kolView(k.id), pool: fromUnits(p[k.id] ?? 0), pct: s[k.id] ?? 0 }))
    .sort((a, b) => b.pool - a.pool || a.kol.name.localeCompare(b.kol.name));
}

export function marketSummary(db: DB, m: MarketRow) {
  const p = poolsFor(db, m.id);
  const bettors = (db.prepare("select count(distinct wallet) n from bets where market_id = ?").get(m.id) as { n: number }).n;
  return {
    id: m.id, mint: m.id, symbol: m.symbol, name: m.name, image: `/img/coin/${m.id}`,
    launchpad: m.launchpad, graduatedAt: m.graduated_at, openedAt: m.opened_at, closesAt: m.closes_at,
    mcapUsd: saneCap(m.mcap_usd, m.liq_usd) ? m.mcap_usd : null, liqUsd: m.liq_usd, status: m.status,
    volume: fromUnits(totalPool(p)), bettors,
    top: outcomes(p).slice(0, 3),
    winner: m.winner ? kolView(m.winner) : null,
    proof: m.proof_sig ? proofOf(m) : null,
  };
}

export function proofOf(m: MarketRow) {
  return {
    signature: m.proof_sig, slot: m.proof_slot, time: m.proof_time,
    solscan: `https://solscan.io/tx/${m.proof_sig}`,
    secondsAfterOpen: m.proof_time ? Math.max(0, Math.round((m.proof_time - m.opened_at) / 1000)) : null,
  };
}

export function listMarkets(db: DB, opts: { sort?: string; status?: string; q?: string; limit?: number }) {
  const status = opts.status ?? "open";
  const rows = (status === "all"
    ? db.prepare("select * from markets order by graduated_at desc limit 200").all()
    : db.prepare("select * from markets where status = ? order by graduated_at desc limit 200").all(status)) as MarketRow[];
  let list = rows.map((m) => marketSummary(db, m));
  const q = (opts.q ?? "").trim().toLowerCase();
  if (q) list = list.filter((m) => `${m.symbol} ${m.name} ${m.mint}`.toLowerCase().includes(q));
  if (opts.sort === "new") list.sort((a, b) => b.graduatedAt - a.graduatedAt);
  else if (opts.sort === "closing") list.sort((a, b) => a.closesAt - b.closesAt);
  else list.sort((a, b) => b.volume - a.volume || b.graduatedAt - a.graduatedAt);
  return list.slice(0, opts.limit ?? 60);
}

export function marketDetail(db: DB, id: string, wallet?: string | null) {
  const m = getMarket(db, id);
  if (!m) throw new HttpError(404, "No market for that coin.");
  const p = poolsFor(db, id);
  const bets = db.prepare("select * from bets where market_id = ? order by placed_at").all(id) as BetRow[];
  /* odds history: share of the top 3 after each bet */
  const top = outcomes(p).slice(0, 3).map((o) => o.kol.id);
  const run: Pools = {};
  const history: { t: number; pct: number[] }[] = [];
  for (const b of bets) {
    run[b.kol] = (run[b.kol] ?? 0) + b.amount;
    const s = shares(run);
    history.push({ t: b.placed_at, pct: top.map((k) => s[k] ?? 0) });
  }
  const activity = bets.slice(-8).reverse().map((b) => ({ wallet: b.wallet, kol: kolView(b.kol), amount: fromUnits(b.amount), at: b.placed_at }));
  const mine = wallet ? bets.filter((b) => b.wallet === wallet).map(betView) : [];
  return { ...marketSummary(db, m), outcomes: outcomes(p), history, historyKols: top, activity, myBets: mine, feeBps: config.feeBps, voidReason: m.void_reason };
}

function betView(b: BetRow) {
  return { id: b.id, kol: kolView(b.kol), amount: fromUnits(b.amount), placedAt: b.placed_at, status: b.status, payout: fromUnits(b.payout), fee: fromUnits(b.fee) };
}

export function quoteBet(db: DB, id: string, kol: string, amountWpm: number) {
  if (!KOL_BY_ID.has(kol)) throw new HttpError(400, "Unknown wallet.");
  const q = quote(poolsFor(db, id), kol, toUnits(amountWpm), config.feeBps);
  return { stake: fromUnits(q.stake), winnings: fromUnits(q.winnings), fee: fromUnits(q.fee), payout: fromUnits(q.payout), share: q.share, feeBps: config.feeBps };
}

export function placeBet(db: DB, escrow: Escrow, wallet: string, id: string, kol: string, amountWpm: number) {
  if (!KOL_BY_ID.has(kol)) throw new HttpError(400, "Unknown wallet.");
  if (!Number.isFinite(amountWpm) || amountWpm < config.minBet || amountWpm > config.maxBet) {
    throw new HttpError(400, `Bets are ${config.minBet} to ${config.maxBet.toLocaleString("en-US")} $WPM.`);
  }
  const amount = toUnits(Math.floor(amountWpm));
  return tx(db, () => {
    const m = getMarket(db, id);
    if (!m) throw new HttpError(404, "No market for that coin.");
    const now = Date.now();
    if (m.status !== "open" || now >= m.closes_at) throw new HttpError(409, "This market is closed.");
    escrow.ensureAccount(wallet);
    const r = db.prepare("insert into bets(market_id, wallet, kol, amount, placed_at) values (?, ?, ?, ?, ?)").run(id, wallet, kol, amount, now);
    escrow.debit(wallet, amount, `bet ${r.lastInsertRowid} ${id} ${kol}`);
    return { id: Number(r.lastInsertRowid), balance: fromUnits(escrow.balance(wallet)) };
  });
}

/*
  Settle on the first buy. Bets placed at or after the buy's block time are refunded,
  because they could have been placed by someone who already saw the buy on chain.
*/
export function settleMarket(db: DB, escrow: Escrow, id: string, win: { kol: string; signature: string; slot: number; blockTime: number }) {
  return tx(db, () => {
    const m = getMarket(db, id);
    if (!m || m.status !== "open") return null;
    const all = db.prepare("select * from bets where market_id = ? and status = 'open'").all(id) as BetRow[];
    const late = all.filter((b) => b.placed_at >= win.blockTime);
    const fair = all.filter((b) => b.placed_at < win.blockTime);
    const s = settlePool(fair.map((b) => ({ id: b.id, kol: b.kol, amount: b.amount })), win.kol, config.feeBps);
    const upd = db.prepare("update bets set status = ?, payout = ?, fee = ? where id = ?");
    const byId = new Map(fair.map((b) => [b.id, b]));
    for (const r of s.results) {
      const b = byId.get(r.id)!;
      upd.run(r.status, r.payout, r.fee, r.id);
      if (r.payout > 0) escrow.credit(b.wallet, r.payout, r.status === "won" ? "payout" : "refund", `market ${id}`);
    }
    for (const b of late) { upd.run("refunded", b.amount, 0, b.id); escrow.credit(b.wallet, b.amount, "refund", `late bet ${id}`); }
    const f = splitFee(s.fee, config.feeSplitBps);
    db.prepare("insert or replace into fees(market_id, total, team, buybacks, winners_pot, marketing, at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(id, s.fee, f.team, f.buybacks, f.winnersPot + s.dust, f.marketing, Date.now());
    db.prepare("update markets set status = 'settled', winner = ?, proof_sig = ?, proof_slot = ?, proof_time = ?, settled_at = ? where id = ?")
      .run(win.kol, win.signature, win.slot, win.blockTime, Date.now(), id);
    return { winner: win.kol, fee: s.fee, split: f, dust: s.dust, refundedAll: s.refundedAll, late: late.length };
  });
}

export function voidMarket(db: DB, escrow: Escrow, id: string, reason: string) {
  return tx(db, () => {
    const m = getMarket(db, id);
    if (!m || m.status !== "open") return false;
    const all = db.prepare("select * from bets where market_id = ? and status = 'open'").all(id) as BetRow[];
    for (const b of all) {
      db.prepare("update bets set status = 'refunded', payout = ? where id = ?").run(b.amount, b.id);
      escrow.credit(b.wallet, b.amount, "refund", `void ${id}`);
    }
    db.prepare("update markets set status = 'void', void_reason = ?, settled_at = ? where id = ?").run(reason, Date.now(), id);
    return true;
  });
}

export function closeExpired(db: DB, escrow: Escrow) {
  const now = Date.now();
  const rows = db.prepare("select id from markets where status = 'open' and closes_at <= ?").all(now) as { id: string }[];
  for (const r of rows) voidMarket(db, escrow, r.id, `No listed wallet bought within ${config.marketWindowHours} hours, so every bet was refunded.`);
  return rows.length;
}

export function myBets(db: DB, wallet: string) {
  const rows = db.prepare(`select b.*, m.symbol, m.status m_status, m.winner, m.proof_sig from bets b join markets m on m.id = b.market_id
    where b.wallet = ? order by b.placed_at desc limit 200`).all(wallet) as (BetRow & { symbol: string; m_status: string; winner: string | null; proof_sig: string | null })[];
  return rows.map((r) => ({
    ...betView(r), marketId: r.market_id, symbol: r.symbol, image: `/img/coin/${r.market_id}`, marketStatus: r.m_status,
    winner: r.winner ? kolView(r.winner) : null, proof: r.proof_sig ? `https://solscan.io/tx/${r.proof_sig}` : null,
  }));
}

export function recentPaid(db: DB, limit = 3) {
  const rows = db.prepare(`select m.id, m.symbol, m.winner, m.proof_sig, coalesce(sum(case when b.status = 'won' then b.payout - b.amount end), 0) paid
    from markets m left join bets b on b.market_id = m.id where m.status = 'settled' group by m.id order by m.settled_at desc limit ?`).all(limit) as { id: string; symbol: string; winner: string; proof_sig: string; paid: number }[];
  return rows.map((r) => ({ marketId: r.id, symbol: r.symbol, kol: kolView(r.winner), paid: fromUnits(r.paid), proof: `https://solscan.io/tx/${r.proof_sig}` }));
}
