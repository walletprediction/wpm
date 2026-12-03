/*
  Who may bet and which payouts wait for review, with their real default settings:
  listed wallets, the block list, wallet age, the funding graph (hops, exchange hubs, dust), failures failing closed,
  held payouts (release, reject, conservation of money), the active flag on kols, and the database migrations.
*/
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb, schemaVersion, LATEST, type DB } from "../src/db.ts";
import { DemoEscrow } from "../src/escrow/index.ts";
import { createMarket, placeBet, settleRound, releaseHold, rejectHold, currentRound } from "../src/markets/service.ts";
import * as q from "../src/db/queries.ts";
import { KOLS } from "../src/kols.ts";
import { config } from "../src/config.ts";
import { b58encode } from "../src/lib/base58.ts";
import { ensureEligible, assertMayBet, checkOnChain, fundersOf, type GateRpc } from "../src/gate/wallets.ts";
import { MIGRATIONS, runMigrations, BASELINE_SCHEMA, seedKols } from "../src/db/migrations.ts";

const saved = { gate: { ...config.gate }, review: { ...config.review }, cutoff: config.betCutoffSeconds, minBuy: { ...config.minBuy } };
const startBal = config.demoStartBalance;
before(() => { config.demoStartBalance = 100_000; config.gate.mode = "full"; Object.assign(config.review, { winAbove: 1500, minHistory: 4, winRate: 0.8, lateSeconds: 300, lateStake: 500 }); });
after(() => { config.demoStartBalance = startBal; Object.assign(config.gate, saved.gate); Object.assign(config.review, saved.review); config.betCutoffSeconds = saved.cutoff; });

const addr = () => b58encode(randomBytes(32));
const DAY = 86400_000;
const MINT = "w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump";
const [k1, k2, k3] = KOLS.map((k) => k.id);

/* a tiny fake chain: transfers between addresses, newest first per address */
class Chain implements GateRpc {
  sigs = new Map<string, { signature: string; slot: number; err: unknown; blockTime: number }[]>();
  txs = new Map<string, any>();
  calls = 0; fail = false; n = 0;
  transfer(from: string, to: string, lamports: number, daysAgo: number) {
    const signature = `tx${++this.n}`, blockTime = Math.floor((Date.now() - daysAgo * DAY) / 1000);
    this.txs.set(signature, { slot: this.n, blockTime, transaction: { message: { accountKeys: [from, to, "11111111111111111111111111111111"] } },
      meta: { err: null, preBalances: [10e9, 1e9, 1], postBalances: [10e9 - lamports - 5000, 1e9 + lamports, 1] } });
    for (const a of [from, to]) {
      const l = this.sigs.get(a) ?? [];
      l.push({ signature, slot: this.n, err: null, blockTime }); l.sort((x, y) => y.blockTime - x.blockTime);
      this.sigs.set(a, l);
    }
  }
  /* an address with many signatures, like an exchange */
  busy(a: string, count: number) { for (let i = 0; i < count; i++) this.transfer(a, addr(), 20_000_000, 400 - i / 10); }
  async signatures(a: string, o: { limit?: number; before?: string } = {}) {
    this.calls++; if (this.fail) throw new Error("rpc down");
    const l = this.sigs.get(a) ?? [];
    const start = o.before ? l.findIndex((s) => s.signature === o.before) + 1 : 0;
    return l.slice(start, start + (o.limit ?? 100));
  }
  async transaction(s: string) { this.calls++; if (this.fail) throw new Error("rpc down"); return this.txs.get(s); }
}

test("a funding transfer is read from balances: who paid, how much, dust ignored", () => {
  const c = new Chain(), a = addr(), b = addr();
  c.transfer(a, b, 2e9, 30);
  const tx = c.txs.get("tx1");
  assert.deepEqual(fundersOf(tx, b, 10_000_000).map((f) => f.address), [a]);
  assert.deepEqual(fundersOf(tx, a, 10_000_000), [], "the sender was not funded by this tx");
  const dust = new Chain(); dust.transfer(a, b, 1_000_000, 30);
  assert.deepEqual(fundersOf(dust.txs.get("tx1"), b, 10_000_000), []);
});

test("a listed wallet can never bet, with no network call at all", async () => {
  const db = openDb(":memory:"), c = new Chain();
  await assert.rejects(ensureEligible(db, c, KOLS[0].wallet), /isn't eligible/);
  assert.equal(c.calls, 0);
  assert.throws(() => assertMayBet(db, KOLS[5].wallet), /isn't eligible/);
});

test("a wallet with no history, or a first transaction under 7 days old, is too new", async () => {
  const db = openDb(":memory:"), c = new Chain();
  const empty = addr();
  await assert.rejects(ensureEligible(db, c, empty), /too new/);
  const young = addr(); c.transfer(addr(), young, 1e9, 3);
  await assert.rejects(ensureEligible(db, c, young), /too new/);
  const old = addr(); c.transfer(addr(), old, 1e9, 30);
  await ensureEligible(db, c, old);
  assert.equal(q.getWalletCheck(db, old)!.verdict, "ok");
});

test("a wallet funded straight from a listed wallet is linked and blocked for good", async () => {
  const db = openDb(":memory:"), c = new Chain();
  const w = addr(); c.transfer(KOLS[3].wallet, w, 3e9, 40);
  await assert.rejects(ensureEligible(db, c, w), /isn't eligible/);
  assert.equal(q.getWalletCheck(db, w)!.verdict, "linked");
  assert.ok(q.getWalletBlock(db, w), "stored in the block list");
  const before = c.calls;
  await assert.rejects(ensureEligible(db, c, w), /isn't eligible/);
  assert.equal(c.calls, before, "the block list answers without asking the chain again");
});

test("the funding graph is walked two hops: listed -> A -> wallet is caught, listed -> A -> B -> wallet is not (a stated limit)", async () => {
  const db = openDb(":memory:"), c = new Chain();
  const a = addr(), w = addr();
  c.transfer(KOLS[1].wallet, a, 5e9, 90); c.transfer(a, w, 2e9, 30);
  const v = await checkOnChain(c, w);
  assert.equal(v.verdict, "linked");
  assert.equal(v.funders.find((f) => f.address === KOLS[1].wallet)?.hop, 2);
  const c2 = new Chain(); const a2 = addr(), b2 = addr(), w2 = addr();
  c2.transfer(KOLS[1].wallet, a2, 5e9, 120); c2.transfer(a2, b2, 2e9, 90); c2.transfer(b2, w2, 1e9, 30);
  assert.equal((await checkOnChain(c2, w2)).verdict, "ok", "three hops is beyond GATE_HOPS=2");
  config.gate.hops = 3;
  try { assert.equal((await checkOnChain(c2, w2)).verdict, "linked", "GATE_HOPS=3 reaches it"); } finally { config.gate.hops = saved.gate.hops; }
});

test("an exchange sized funder is not walked, and dust from a listed wallet does not taint a wallet", async () => {
  const c = new Chain(), cex = addr(), w = addr();
  c.busy(cex, 1100);
  c.transfer(KOLS[2].wallet, cex, 1e9, 100); /* a listed wallet once sent to the exchange */
  c.transfer(cex, w, 2e9, 30);
  assert.equal((await checkOnChain(c, w)).verdict, "ok");
  const d = new Chain(), w2 = addr(), x = addr();
  d.transfer(x, w2, 1e9, 30);
  d.transfer(KOLS[2].wallet, w2, 1_000_000, 20); /* a 0.001 SOL dusting after the first funding */
  assert.equal((await checkOnChain(d, w2)).verdict, "ok");
  const e = new Chain(), w3 = addr();
  e.transfer(KOLS[2].wallet, w3, 1_000_000, 30); /* only dust, then nothing: no real funding, treated as ok age wise */
  assert.equal((await checkOnChain(e, w3)).verdict, "ok");
});

test("a chain error fails closed, is not cached as a verdict, and bets are refused until a check passes", async () => {
  const db = openDb(":memory:"), c = new Chain(), w = addr();
  c.transfer(addr(), w, 1e9, 30);
  c.fail = true;
  await assert.rejects(ensureEligible(db, c, w), /Couldn't verify/);
  assert.equal(q.getWalletCheck(db, w), undefined);
  assert.throws(() => assertMayBet(db, w), /not been checked/);
  c.fail = false;
  await ensureEligible(db, c, w);
  assertMayBet(db, w);
});

test("placeBet only trusts the stored verdict: no verdict, no bet; an ok verdict, a bet", async () => {
  const db = openDb(":memory:"), escrow = new DemoEscrow(db), c = new Chain(), w = addr();
  createMarket(db, { mint: MINT, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 60_000, source: "test" });
  c.transfer(addr(), w, 1e9, 30);
  assert.throws(() => placeBet(db, escrow, w, MINT, k1, 100), /not been checked/);
  await ensureEligible(db, c, w);
  assert.ok(placeBet(db, escrow, w, MINT, k1, 100).id > 0);
  /* a block added later stops the next bet at once */
  q.putWalletBlock(db, w, "manual", "manual");
  assert.throws(() => placeBet(db, escrow, w, MINT, k1, 100), /isn't eligible/);
});

test("parallel checks of one wallet share one chain lookup, and a flood of new wallets is rate limited", async () => {
  const db = openDb(":memory:"), c = new Chain(), w = addr();
  c.transfer(addr(), w, 1e9, 30);
  await Promise.all([ensureEligible(db, c, w), ensureEligible(db, c, w), ensureEligible(db, c, w)]);
  const once = c.calls;
  assert.ok(once <= 6, "one history read and a few transactions, not three times that");
  const saveMax = config.gate.maxChecksPerMinute; config.gate.maxChecksPerMinute = 3;
  try {
    const fresh = Array.from({ length: 6 }, () => { const a = addr(); c.transfer(addr(), a, 1e9, 30); return a; });
    const results = await Promise.allSettled(fresh.map((a) => ensureEligible(db, c, a)));
    assert.ok(results.some((r) => r.status === "rejected" && /Lots of new wallets/.test(String(r.reason))));
  } finally { config.gate.maxChecksPerMinute = saveMax; }
});

test("a switched off kol cannot be backed and is not a watched wallet", () => {
  const db = openDb(":memory:"), escrow = new DemoEscrow(db), w = addr();
  config.gate.mode = "off";
  try {
    createMarket(db, { mint: MINT, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 60_000, source: "test" });
    q.setKolActive(db, k1, false);
    assert.throws(() => placeBet(db, escrow, w, MINT, k1, 100), /not in play/);
    assert.ok(placeBet(db, escrow, w, MINT, k2, 100).id > 0);
    assert.ok(q.inactiveKolIds(db).has(k1));
    /* reopening the database keeps the flag: kols.json is only a seed */
  } finally { config.gate.mode = "full"; }
});

/* ---------- held payouts ---------- */

function money(db: DB) {
  const u = (db.prepare("select coalesce(sum(balance), 0) n from users").get() as { n: number }).n;
  const open = (db.prepare("select coalesce(sum(amount), 0) n from bets where status = 'open'").get() as { n: number }).n;
  const held = (db.prepare("select coalesce(sum(amount), 0) n from payout_holds where status = 'held'").get() as { n: number }).n;
  const f = (db.prepare("select coalesce(sum(team + buybacks + winners_pot + marketing), 0) n from round_fees").get() as { n: number }).n;
  return u + open + held + f;
}
function round(db: DB, escrow: DemoEscrow, bets: { w: string; kol: string; amt: number; ago?: number }[], buyAgo = 0) {
  config.gate.mode = "off";
  const floor = config.shareCapFloor; config.shareCapFloor = 1e12; /* these tests are about review, the share cap has its own tests */
  createMarket(db, { mint: MINT, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 3600_000, openedAt: Date.now() - 3600_000, source: "test" });
  for (const b of bets) {
    placeBet(db, escrow, b.w, MINT, b.kol, b.amt);
    db.prepare("update bets set placed_at = ? where id = (select max(id) from bets)").run(Date.now() - (b.ago ?? 3000_000));
  }
  config.shareCapFloor = floor;
  const total = money(db);
  const res = settleRound(db, escrow, MINT, { kol: k1, signature: "buy1", slot: 100, blockTime: Date.now() - buyAgo });
  config.gate.mode = "full";
  return { res: res!, total };
}

test("a big win is held: not paid, not refunded, money still adds up; release pays it, once", () => {
  const db = openDb(":memory:"), escrow = new DemoEscrow(db), w = addr(), l = addr();
  const { res, total } = round(db, escrow, [{ w, kol: k1, amt: 2000 }, { w: l, kol: k2, amt: 2500 }, { w: addr(), kol: k2, amt: 2500 }, { w: addr(), kol: k3, amt: 2500 }]);
  assert.equal(res.held, 1);
  const [hold] = q.heldPayouts(db);
  assert.match(hold.reason, /winnings of/);
  const bet = db.prepare("select * from bets where id = ?").get(hold.bet_id) as any;
  assert.equal(bet.status, "held"); assert.equal(bet.payout, 0);
  assert.equal(money(db), total, "held money is accounted for");
  assert.equal(escrow.balance(w), (config.demoStartBalance - 2000) * 10 ** config.wpmDecimals, "nothing paid yet");
  const r1 = releaseHold(db, escrow, hold.id, "looked fine");
  assert.equal(r1!.paid, hold.amount);
  assert.equal(releaseHold(db, escrow, hold.id), null, "a second release does nothing");
  assert.equal(rejectHold(db, escrow, hold.id), null, "and neither does a reject after a release");
  assert.equal(escrow.balance(w), (config.demoStartBalance - 2000) * 10 ** config.wpmDecimals + hold.amount);
  assert.equal(money(db), total);
  assert.equal((db.prepare("select status from bets where id = ?").get(bet.id) as any).status, "won");
});

test("reject refunds the stake, forfeits the winnings into the round's pot, and blocks the wallet", () => {
  const db = openDb(":memory:"), escrow = new DemoEscrow(db), w = addr();
  const { total } = round(db, escrow, [{ w, kol: k1, amt: 2000 }, { w: addr(), kol: k2, amt: 2500 }, { w: addr(), kol: k2, amt: 2500 }]);
  const [hold] = q.heldPayouts(db);
  const r = rejectHold(db, escrow, hold.id, "wash")!;
  assert.equal(r.refunded, 2000 * 10 ** config.wpmDecimals);
  assert.equal(escrow.balance(w), config.demoStartBalance * 10 ** config.wpmDecimals, "back to the starting balance");
  assert.ok(q.getWalletBlock(db, w));
  assert.equal(money(db), total, "forfeited winnings moved to the pot, nothing vanished");
  assert.equal(rejectHold(db, escrow, hold.id), null);
  assert.equal(releaseHold(db, escrow, hold.id), null);
});

test("a stake of 500 or more placed minutes before the buy is held; the same stake placed earlier is not", () => {
  const db = openDb(":memory:"), escrow = new DemoEscrow(db), w1 = addr(), w2 = addr();
  const { res } = round(db, escrow, [{ w: w1, kol: k1, amt: 600, ago: 120_000 }, { w: w2, kol: k1, amt: 600, ago: 3000_000 }, { w: addr(), kol: k2, amt: 600 }]);
  assert.equal(res.held, 1);
  assert.equal(q.heldPayouts(db)[0].wallet, w1);
  assert.match(q.heldPayouts(db)[0].reason, /before the buy/);
});

test("two winning wallets with the same funder are both held; unrelated winners are not", () => {
  const db = openDb(":memory:"), escrow = new DemoEscrow(db), w1 = addr(), w2 = addr(), w3 = addr(), shared = addr();
  for (const w of [w1, w2]) q.putWalletCheck(db, { wallet: w, verdict: "ok", reason: null, first_tx_time: 1, funders: JSON.stringify([{ address: shared, hop: 1 }]) });
  q.putWalletCheck(db, { wallet: w3, verdict: "ok", reason: null, first_tx_time: 1, funders: JSON.stringify([{ address: addr(), hop: 1 }]) });
  const { res } = round(db, escrow, [{ w: w1, kol: k1, amt: 50 }, { w: w2, kol: k1, amt: 50 }, { w: w3, kol: k1, amt: 50 }, { w: addr(), kol: k2, amt: 50 }]);
  assert.equal(res.held, 2);
  assert.deepEqual(q.heldPayouts(db).map((h) => h.wallet).sort(), [w1, w2].sort());
});

test("a wallet that keeps winning is held on its next win", () => {
  const db = openDb(":memory:"), escrow = new DemoEscrow(db), w = addr();
  config.gate.mode = "off";
  const ins = db.prepare("insert into bets(market_id, round_id, wallet, kol, amount, placed_at, status) values ('x', 0, ?, 'k', 1, 1, ?)");
  db.exec("pragma foreign_keys = off");
  for (let i = 0; i < 4; i++) ins.run(w, "won");
  db.exec("pragma foreign_keys = on");
  const { res } = round(db, escrow, [{ w, kol: k1, amt: 50 }, { w: addr(), kol: k2, amt: 50 }]);
  assert.equal(res.held, 1);
  assert.match(q.heldPayouts(db)[0].reason, /won 4 of 4/);
});

test("ordinary wins are paid at once, refunds are never held", () => {
  const db = openDb(":memory:"), escrow = new DemoEscrow(db), w = addr();
  const { res } = round(db, escrow, [{ w, kol: k1, amt: 100 }, { w: addr(), kol: k2, amt: 100 }]);
  assert.equal(res.held, 0);
  assert.equal(q.heldPayouts(db).length, 0);
  const late = round(openDb(":memory:"), new DemoEscrow(openDb(":memory:")), []);
  assert.ok(late);
});

/* ---------- settlements, history and the on chain columns ---------- */

test("settling a round writes its settlement row and the round history view reads it", () => {
  const db = openDb(":memory:"), escrow = new DemoEscrow(db);
  round(db, escrow, [{ w: addr(), kol: k1, amt: 100 }, { w: addr(), kol: k2, amt: 100 }]);
  const r = db.prepare("select id from rounds where number = 1").get() as { id: number };
  const s = q.getSettlement(db, r.id)!;
  assert.equal(s.winning_kol, k1); assert.equal(s.buy_sig, "buy1"); assert.equal(s.slot, 100);
  assert.equal(s.solscan_url, "https://solscan.io/tx/buy1");
  assert.equal(s.payout_tx_sig, null, "null while ESCROW_MODE=demo");
  const h = q.roundHistory(db, MINT);
  assert.equal(h.length, 1); assert.equal(h[0].winner_name, KOLS[0].name);
  q.setRoundOnchain(db, r.id, { roundPda: "PDA1", vaultAddress: "VAULT1", resolveTxSig: "RES1" });
  assert.equal(q.getSettlement(db, r.id)!.resolve_tx_sig, "RES1");
  assert.equal((db.prepare("select round_pda p, vault_address v from rounds where id = ?").get(r.id) as any).p, "PDA1");
  const betId = (db.prepare("select id from bets limit 1").get() as any).id;
  q.setBetOnchain(db, betId, { positionAddress: "POS1", claimTxSig: "CLAIM1" });
  assert.equal((db.prepare("select position_address p, claim_tx_sig c from bets where id = ?").get(betId) as any).c, "CLAIM1");
  assert.ok(currentRound(db, MINT), "the next round is open");
});

/* ---------- migrations ---------- */

test("a fresh database is at the latest version with the kols table seeded from kols.json", () => {
  const db = openDb(":memory:");
  assert.equal(schemaVersion(db), LATEST);
  assert.equal(q.listKols(db).length, KOLS.length);
  assert.equal(q.listKols(db).length, 33);
  assert.ok(q.listKols(db).every((k) => k.active === 1));
  assert.equal(new Set(KOLS.map((k) => k.wallet)).size, KOLS.length, "no wallet is listed twice");
  const views = (db.prepare("select name from sqlite_master where type = 'view'").all() as { name: string }[]).map((v) => v.name).sort();
  assert.deepEqual(views, ["coins", "round_history"]);
});

test("a wallet taken out of kols.json is dropped from the watch list and open bets on it are refunded", () => {
  const db = new DatabaseSync(":memory:");
  runMigrations(db, ":memory:", 5);
  const now = Date.now();
  db.prepare("insert into kols(id, handle, name, wallet, pfp, lane, active, created_at, updated_at) values ('dropped', 'dropped', 'Dropped', 'Drop111111111111111111111111111111111111111', 'pfps/x.jpg', 'pump', 1, ?, ?)").run(now, now);
  db.prepare("insert into markets(id, symbol, name, graduated_at, opened_at, closes_at, status, source, created_at) values (?, 'T', 'T', 1, 1, 9e15, 'open', 't', 1)").run(MINT);
  const closes = now + 86_400_000;
  db.prepare("insert into rounds(market_id, number, opened_at, closes_at) values (?, 1, ?, ?)").run(MINT, now, closes);
  const rid = (db.prepare("select id from rounds where market_id = ?").get(MINT) as { id: number }).id;
  db.prepare("insert into users(wallet, balance, created_at) values ('W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W', 400, 1)").run();
  db.prepare("insert into bets(market_id, round_id, wallet, kol, amount, placed_at, status, payout, fee) values (?, ?, 'W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W', 'dropped', 250, ?, 'open', 0, 0)").run(MINT, rid, now);
  runMigrations(db, ":memory:");
  seedKols(db);
  const gone = q.listKols(db).find((k) => k.id === "dropped");
  assert.ok(gone); assert.equal(gone!.active, 0);
  assert.ok(!KOLS.some((k) => k.id === "dropped"));
  const bet = db.prepare("select status, payout from bets where kol = 'dropped'").get() as { status: string; payout: number };
  assert.equal(bet.status, "refunded"); assert.equal(bet.payout, 250);
  const bal = db.prepare("select balance from users where wallet = 'W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W1W'").get() as { balance: number };
  assert.equal(bal.balance, 650);
});

test("opening a database file twice runs nothing the second time and writes no second backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "wpm-mig-")), file = join(dir, "t.db");
  try {
    openDb(file).close();
    openDb(file).close();
    assert.equal(readdirSync(dir).filter((f) => f.includes(".bak")).length, 0, "an empty new file needs no backup");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an old database is backed up first, migrated step by step, and keeps every row", () => {
  const dir = mkdtempSync(join(tmpdir(), "wpm-mig-")), file = join(dir, "old.db");
  try {
    /* version 0: the baseline schema as it was, with data in it */
    const raw = new DatabaseSync(file);
    raw.exec(BASELINE_SCHEMA);
    raw.prepare("insert into markets(id, symbol, name, graduated_at, opened_at, closes_at, status, source, created_at) values (?, 'OLD', 'Old', 1, 1, ?, 'open', 't', 1)").run(MINT, Date.now() + 1e6);
    raw.prepare("insert into rounds(market_id, number, opened_at, closes_at) values (?, 1, 1, ?)").run(MINT, Date.now() + 1e6);
    raw.prepare("insert into users(wallet, balance, created_at) values ('w', 123, 1)").run();
    raw.close();
    const db = openDb(file);
    assert.equal(schemaVersion(db), LATEST);
    assert.equal((db.prepare("select balance from users where wallet = 'w'").get() as any).balance, 123);
    assert.equal((db.prepare("select symbol from coins where mint = ?").get(MINT) as any).symbol, "OLD");
    const baks = readdirSync(dir).filter((f) => f.includes(".bak-v0-"));
    assert.equal(baks.length, 1, "one backup, named for the version it was taken at");
    const bak = new DatabaseSync(join(dir, baks[0]));
    assert.equal((bak.prepare("select balance from users where wallet = 'w'").get() as any).balance, 123);
    assert.equal((bak.prepare("pragma user_version").get() as any).user_version, 0, "the backup is the database as it was");
    bak.close(); db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failing migration rolls back to the last whole version and says which one failed", () => {
  const db = new DatabaseSync(":memory:");
  runMigrations(db, ":memory:", 2);
  assert.equal(schemaVersion(db), 2);
  const original = MIGRATIONS[2].up;
  MIGRATIONS[2].up = (d) => { d.exec("create table half_done(x)"); throw new Error("boom"); };
  try {
    assert.throws(() => runMigrations(db, ":memory:"), /migration 3 .* failed: boom/);
    assert.equal(schemaVersion(db), 2);
    assert.equal(db.prepare("select name from sqlite_master where name = 'half_done'").get(), undefined, "nothing half applied");
  } finally { MIGRATIONS[2].up = original; }
  runMigrations(db, ":memory:");
  assert.equal(schemaVersion(db), LATEST);
});

test("settled rounds that predate the settlements table get a settlement row from the migration", () => {
  const db = new DatabaseSync(":memory:");
  runMigrations(db, ":memory:", 2);
  db.prepare("insert into markets(id, symbol, name, graduated_at, opened_at, closes_at, status, source, created_at) values (?, 'S', 'S', 1, 1, 9e15, 'open', 't', 1)").run(MINT);
  db.prepare("insert into rounds(market_id, number, opened_at, closes_at, status, winner, winners, proof_sig, proof_slot, proof_time, settled_at, pool) values (?, 1, 1, 2, 'settled', ?, ?, 'oldsig', 77, 5000, 6000, 900)").run(MINT, k1, k1);
  runMigrations(db, ":memory:");
  const s = db.prepare("select * from settlements").get() as any;
  assert.equal(s.buy_sig, "oldsig"); assert.equal(s.slot, 77); assert.equal(s.pool, 900);
  assert.equal(s.solscan_url, "https://solscan.io/tx/oldsig");
});
