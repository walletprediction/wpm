/*
  The rules that keep a round fair, with their real default settings:
  swap buys only, minimum buy size, same slot ties, bet cutoff, bet caps, no double settlement, locking and races,
  the hybrid audit, the credit budget, and keeping the board alive.
*/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type DB } from "../src/db.ts";
import { DemoEscrow, type Escrow } from "../src/escrow/index.ts";
import {
  createMarket, placeBet, settleRound, closeMarket, getMarket, currentRound, getRound, myBets, roundResult, buyersOf,
  evictWeakest, closeIfDead, updateMarketStats, marketDetail, quoteBet,
} from "../src/markets/service.ts";
import { KOLS } from "../src/kols.ts";
import { config } from "../src/config.ts";
import { Watcher } from "../src/watcher/watcher.ts";
import { Rpc } from "../src/watcher/rpc.ts";
import { detectBuys, WSOL } from "../src/watcher/parse.ts";
import { associatedTokenAddress, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "../src/lib/pda.ts";

const MINT = "w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump";
const A = "3yFi7bfsDaqer5pv3Q2yxW8wgbSSpaZcApCV5FFShFMx";
const B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const C = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const [k1, k2, k3, k4, k5] = KOLS.map((k) => k.id);
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const OTHER = "11111111111111111111111111111112";

function setup(openedAgo = 30_000) {
  const db = openDb(":memory:");
  const escrow = new DemoEscrow(db);
  createMarket(db, { mint: MINT, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - openedAgo, source: "test" });
  return { db, escrow };
}
const win = (kol: string, n: number, blockTime = Date.now()) => ({ kol, signature: `sig${n}`, slot: n, blockTime });
function money(db: DB) {
  const u = (db.prepare("select coalesce(sum(balance), 0) n from users").get() as { n: number }).n;
  const open = (db.prepare("select coalesce(sum(amount), 0) n from bets where status = 'open'").get() as { n: number }).n;
  const f = (db.prepare("select coalesce(sum(team + buybacks + winners_pot + marketing), 0) n from round_fees").get() as { n: number }).n;
  return u + open + f;
}
const backdate = (db: DB, ms: number) => db.prepare("update bets set placed_at = ?").run(ms);

/* ---------- 1. only a real swap buy counts, and only above the minimum size ---------- */

type TxOpts = { wallet: string; mint?: string; spend?: bigint; stable?: { mint: string; amount: bigint }; wsolOut?: bigint; gain?: bigint; payer?: string };
function mkTx(o: TxOpts) {
  const mint = o.mint ?? MINT, payer = o.payer ?? o.wallet;
  const keys = payer === o.wallet ? [o.wallet, "Prog111"] : [payer, o.wallet, "Prog111"];
  const idx = keys.indexOf(o.wallet), fee = 5000n;
  const pre = keys.map(() => 10_000_000_000n), post = [...pre];
  if (payer === o.wallet) post[idx] = pre[idx] - fee - (o.spend ?? 0n); else post[0] = pre[0] - fee;
  const tb = (amount: bigint, m: string) => ({ accountIndex: 5, mint: m, owner: o.wallet, uiTokenAmount: { amount: amount.toString() } });
  const preTB = [tb(0n, mint)], postTB = [tb(o.gain ?? 1000n, mint)];
  if (o.stable) { preTB.push(tb(o.stable.amount + 5n, o.stable.mint)); postTB.push(tb(5n, o.stable.mint)); }
  if (o.wsolOut) { preTB.push(tb(o.wsolOut + 7n, WSOL)); postTB.push(tb(7n, WSOL)); }
  return {
    slot: 500, blockTime: 1_800_000_000,
    transaction: { signatures: ["S1"], message: { accountKeys: keys, header: { numRequiredSignatures: payer === o.wallet ? 1 : 1 } } },
    meta: { err: null, fee: Number(fee), preBalances: pre.map(Number), postBalances: post.map(Number), preTokenBalances: preTB, postTokenBalances: postTB },
  };
}
const KW = KOLS[0].wallet;

test("a swap that spends at least 0.1 SOL counts; 0.0999 SOL does not (dust buys cannot take a round)", () => {
  assert.equal(detectBuys(mkTx({ wallet: KW, spend: 100_000_000n }), KW).length, 1, "exactly the minimum counts");
  assert.equal(detectBuys(mkTx({ wallet: KW, spend: 2_000_000_000n }), KW).length, 1);
  assert.equal(detectBuys(mkTx({ wallet: KW, spend: 99_999_999n }), KW).length, 0);
  assert.equal(detectBuys(mkTx({ wallet: KW, spend: 2_039_280n }), KW).length, 0, "a rent deposit sized spend is not a buy");
  assert.equal(detectBuys(mkTx({ wallet: KW, spend: 1n }), KW).length, 0);
});

test("a swap paid in USDC or USDT counts from 20 units, WSOL counts like SOL", () => {
  assert.equal(detectBuys(mkTx({ wallet: KW, stable: { mint: USDC, amount: 20_000_000n } }), KW).length, 1);
  assert.equal(detectBuys(mkTx({ wallet: KW, stable: { mint: USDT, amount: 25_000_000n } }), KW).length, 1);
  assert.equal(detectBuys(mkTx({ wallet: KW, stable: { mint: USDC, amount: 19_990_000n } }), KW).length, 0);
  assert.equal(detectBuys(mkTx({ wallet: KW, wsolOut: 200_000_000n }), KW).length, 1);
  assert.equal(detectBuys(mkTx({ wallet: KW, wsolOut: 50_000_000n }), KW).length, 0);
});

test("a token transfer or airdrop into a KOL wallet never counts, whoever signs and however big it is", () => {
  /* someone else pays the fee and sends tokens in: the wallet's SOL does not move */
  assert.equal(detectBuys(mkTx({ wallet: KW, payer: OTHER, gain: 10n ** 15n }), KW).length, 0);
  /* the KOL signs and pays only the network fee (a claim or a self transfer) */
  assert.equal(detectBuys(mkTx({ wallet: KW, spend: 0n, gain: 10n ** 15n }), KW).length, 0);
  /* a transfer where the KOL only receives while its stable balance is untouched */
  const t = mkTx({ wallet: KW, payer: OTHER, gain: 5n });
  t.meta.postBalances[1] = t.meta.preBalances[1] + 5_000_000_000;
  assert.equal(detectBuys(t, KW).length, 0, "receiving SOL as well is still not paying");
});

test("a sell and a failed tx are never buys", () => {
  const sell = mkTx({ wallet: KW, spend: 0n });
  sell.meta.postBalances[0] = sell.meta.preBalances[0] + 3_000_000_000;
  sell.meta.preTokenBalances = [{ accountIndex: 5, mint: MINT, owner: KW, uiTokenAmount: { amount: "900" } }];
  sell.meta.postTokenBalances = [{ accountIndex: 5, mint: MINT, owner: KW, uiTokenAmount: { amount: "0" } }];
  assert.equal(detectBuys(sell, KW).length, 0);
  const failed = mkTx({ wallet: KW, spend: 5_000_000_000n });
  (failed.meta as { err: unknown }).err = { InstructionError: [0, "Custom"] };
  assert.equal(detectBuys(failed, KW).length, 0);
});

test("every real KOL buy fixture clears the default minimum buy size", () => {
  for (const f of readdirSync(new URL("./fixtures/", import.meta.url)).filter((x) => x.startsWith("kol_"))) {
    const fx = JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8"));
    assert.ok(detectBuys(fx.tx, fx.wallet).length >= 1, f);
  }
});

/* ---------- 2. a same slot tie: every wallet that bought in the earliest slot wins ---------- */

test("two listed wallets buying in the same slot both win and their bettors split the pool", () => {
  const { db, escrow } = setup();
  const start = money(db);
  placeBet(db, escrow, A, MINT, k1, 300);
  placeBet(db, escrow, B, MINT, k2, 100);
  placeBet(db, escrow, C, MINT, k3, 200);
  backdate(db, Date.now() - 120_000);
  const t = Date.now();
  const r = settleRound(db, escrow, MINT, [win(k1, 7, t), win(k2, 7, t)]);
  assert.deepEqual(r!.winners, [k1, k2]);
  assert.equal(r!.fee, 4e6, "2% of the 200 won");
  assert.equal(escrow.balance(A), 700e6 + 300e6 + 150e6 - 3e6);
  assert.equal(escrow.balance(B), 900e6 + 100e6 + 50e6 - 1e6);
  assert.equal(escrow.balance(C), 800e6);
  assert.equal(myBets(db, C)[0].status, "lost");
  assert.deepEqual(buyersOf(db, MINT).map((b) => b.kol).sort(), [k1, k2].sort(), "both are now in");
  const d = marketDetail(db, MINT);
  assert.equal(d.rounds[0].winners.length, 2);
  assert.ok(d.rounds[0].winners.every((w) => w.solscan?.startsWith("https://solscan.io/tx/sig7")));
  assert.equal(roundResult(db, MINT, A).winners.length, 2);
  assert.equal(currentRound(db, MINT)!.number, 2);
  assert.equal(money(db), start + 3000e6, "no unit is created or lost (3 demo wallets of 1000 each)");
});

test("buys in different slots are not a tie: only the earlier slot wins", async () => {
  const { db, escrow } = setup();
  const t = Date.now();
  const ins = db.prepare("insert into seen_buys(signature, wallet, mint, slot, tx_index, block_time, amount, paid_lamports, paid_stable) values (?, ?, ?, ?, 0, ?, '1', '1000000000', '0')");
  ins.run("a", KOLS[0].wallet, MINT, 100, t - 5000); ins.run("b", KOLS[1].wallet, MINT, 100, t - 5000); ins.run("c", KOLS[2].wallet, MINT, 101, t + 60_000);
  const stub = { calls: 0, credits: 0, throttled: 0, async finalizedSlot() { return 1e7; }, async signatures() { return []; }, async transaction() { return null; } } as unknown as Rpc;
  const s = await new Watcher(db, stub, escrow, "wallet").cycle();
  assert.deepEqual(s.settled.map((x) => [x.round, x.kol]), [[1, k1], [1, k2], [2, k3]], "k1 and k2 tie in round 1, k3 settles round 2");
});

test("a tie where nobody backed either winner refunds everyone", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k3, 300);
  backdate(db, Date.now() - 120_000);
  const r = settleRound(db, escrow, MINT, [win(k1, 7), win(k2, 7)]);
  assert.equal(r!.refundedAll, true);
  assert.equal(escrow.balance(A), 1000e6);
});

/* ---------- 3. bet cutoff buffer ---------- */

test("bets in the last 30 seconds before the settling buy, and any later bet, are refunded", () => {
  const { db, escrow } = setup(300_000);
  const buy = Date.now();
  placeBet(db, escrow, A, MINT, k1, 100); placeBet(db, escrow, B, MINT, k1, 100); placeBet(db, escrow, C, MINT, k1, 100);
  const put = db.prepare("update bets set placed_at = ? where wallet = ?");
  put.run(buy - 31_000, A); /* early enough, counts */
  put.run(buy - 29_000, B); /* inside the buffer */
  put.run(buy + 2_000, C);  /* after the buy landed */
  placeBet(db, escrow, "5ZWj7a1f8tWkjBESHKgrLmXshuVxYpYSQJ7ZUJ5Y9AVk", MINT, k2, 100);
  put.run(buy - 40_000, "5ZWj7a1f8tWkjBESHKgrLmXshuVxYpYSQJ7ZUJ5Y9AVk");
  const r = settleRound(db, escrow, MINT, win(k1, 1, buy));
  assert.equal(r!.late, 2);
  assert.equal(myBets(db, A)[0].status, "won");
  assert.equal(myBets(db, B)[0].status, "refunded");
  assert.equal(myBets(db, C)[0].status, "refunded");
  assert.equal(escrow.balance(B), 1000e6);
  assert.equal(escrow.balance(C), 1000e6);
  assert.equal(config.betCutoffSeconds, 30);
});

test("a bet on a wallet that had already bought before the round opened is refunded, not lost", () => {
  const { db, escrow } = setup(300_000);
  placeBet(db, escrow, A, MINT, k2, 100); /* placed before the watcher noticed k2 had bought */
  placeBet(db, escrow, B, MINT, k1, 100);
  backdate(db, Date.now() - 200_000);
  db.prepare("insert into market_buyers(market_id, kol, signature, slot, block_time, round_id) values (?, ?, 'gap', 5, ?, null)").run(MINT, k2, Date.now() - 250_000);
  settleRound(db, escrow, MINT, win(k1, 9, Date.now()));
  assert.equal(myBets(db, A)[0].status, "refunded");
  assert.equal(escrow.balance(A), 1000e6);
  assert.equal(escrow.balance(B), 1000e6, "sole winner gets the stake back");
});

/* ---------- 4. bet limits ---------- */

test("a single bet, a wallet's total in a round, and a wallet's share of the pool are all capped", () => {
  const { db, escrow } = setup();
  assert.throws(() => placeBet(db, escrow, A, MINT, k1, config.maxBet + 1), /Bets are/);
  assert.throws(() => placeBet(db, escrow, A, MINT, k1, 9), /Bets are/);
  /* the first 500 $WPM in an empty round is fine; past the floor one wallet may not hold more than 40% of the pool */
  placeBet(db, escrow, A, MINT, k1, 500);
  assert.throws(() => placeBet(db, escrow, A, MINT, k1, 10), /at most 40%/);
  placeBet(db, escrow, B, MINT, k2, 400);
  placeBet(db, escrow, C, MINT, k3, 400); /* pool 1300, A holds 38% */
  assert.throws(() => placeBet(db, escrow, A, MINT, k1, 100), /at most 40%/, "600 of 1400 is 43%");
  placeBet(db, escrow, A, MINT, k1, 10); /* 510 of 1310 is 38.9% */
  /* the per wallet cap per round */
  const old = config.maxWalletRound; config.maxWalletRound = 600;
  try { assert.throws(() => placeBet(db, escrow, B, MINT, k2, 250), /at most 600/); } finally { config.maxWalletRound = old; }
  /* money for refused bets never moved */
  assert.equal(escrow.balance(A), 1000e6 - 510e6);
});

test("the caps are per round: a new round starts every wallet from zero", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 500);
  backdate(db, Date.now() - 120_000);
  settleRound(db, escrow, MINT, win(k2, 1));
  placeBet(db, escrow, A, MINT, k3, 500);
  assert.equal(myBets(db, A).length, 2);
});

/* ---------- 5. no double settlement ---------- */

test("settling twice pays once, and the database itself refuses a second payout, a second refund or a second open round", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 300); placeBet(db, escrow, B, MINT, k2, 100);
  backdate(db, Date.now() - 120_000);
  const w = win(k1, 1);
  assert.ok(settleRound(db, escrow, MINT, w));
  const after = [escrow.balance(A), escrow.balance(B)];
  assert.equal(settleRound(db, escrow, MINT, w), null, "same buy again");
  assert.equal(settleRound(db, escrow, MINT, [w, win(k1, 2)]), null);
  assert.deepEqual([escrow.balance(A), escrow.balance(B)], after);
  const payouts = db.prepare("select ref, count(*) n from ledger where kind in ('payout', 'refund') group by ref").all() as { ref: string; n: number }[];
  assert.ok(payouts.length >= 1 && payouts.every((p) => p.n === 1 && p.ref.startsWith("bet#")));
  const ins = () => db.prepare("insert into ledger(wallet, kind, amount, ref, at) values (?, 'payout', 5, ?, 1)").run(A, payouts[0].ref);
  assert.throws(ins, /UNIQUE/);
  assert.throws(() => db.prepare("insert into rounds(market_id, number, opened_at, closes_at) values (?, 99, 1, 2)").run(MINT), /UNIQUE/, "a market never has two open rounds");
});

test("a watcher that restarts reads the same chain data again and still pays each bet exactly once", async () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 300); placeBet(db, escrow, B, MINT, k2, 100);
  backdate(db, Date.now() - 120_000);
  const t = Date.now();
  db.prepare("insert into seen_buys(signature, wallet, mint, slot, tx_index, block_time, amount, paid_lamports, paid_stable) values ('x1', ?, ?, 100, 0, ?, '1', '2000000000', '0')").run(KOLS[0].wallet, MINT, t - 5000);
  const stub = { calls: 0, credits: 0, throttled: 0, async finalizedSlot() { return 1e7; }, async signatures() { return []; }, async transaction() { return null; } } as unknown as Rpc;
  const first = await new Watcher(db, stub, escrow, "wallet").cycle();
  assert.equal(first.settled.length, 1);
  const bal = [escrow.balance(A), escrow.balance(B)], total = money(db);
  for (let i = 0; i < 3; i++) {
    const again = await new Watcher(db, stub, escrow, "wallet").cycle(); /* a fresh process each time */
    assert.equal(again.settled.length, 0);
  }
  assert.deepEqual([escrow.balance(A), escrow.balance(B)], bal);
  assert.equal(money(db), total);
});

test("a failure half way through settling rolls everything back: no payout, no state change", () => {
  const { db } = setup();
  const real = new DemoEscrow(db);
  let n = 0;
  const flaky: Escrow = {
    mode: "demo", ensureAccount: (w) => real.ensureAccount(w), balance: (w) => real.balance(w), debit: (w, a, r) => real.debit(w, a, r),
    credit: (w, a, kind, ref) => { if (++n === 2) throw new Error("disk full"); real.credit(w, a, kind, ref); },
  };
  placeBet(db, flaky, A, MINT, k1, 300); placeBet(db, flaky, B, MINT, k1, 100); placeBet(db, flaky, C, MINT, k2, 100);
  backdate(db, Date.now() - 120_000);
  const before = money(db), balances = [A, B, C].map((w) => real.balance(w));
  assert.throws(() => settleRound(db, flaky, MINT, win(k1, 1)), /disk full/);
  assert.equal(getRound(db, MINT, 1)!.status, "open");
  assert.equal(getMarket(db, MINT)!.status, "open");
  assert.deepEqual([A, B, C].map((w) => real.balance(w)), balances);
  assert.equal(money(db), before);
  assert.ok(settleRound(db, real, MINT, win(k1, 1)), "and it settles cleanly afterwards");
});

/* ---------- 6. races between a bet and a settlement ---------- */

test("two connections to one database: the write lock orders a bet and a settlement, nothing interleaves", () => {
  const dir = mkdtempSync(join(tmpdir(), "wpm-race-"));
  try {
    const file = join(dir, "r.db");
    const db1 = openDb(file), db2 = openDb(file);
    db2.exec("pragma busy_timeout = 150");
    const e1 = new DemoEscrow(db1), e2 = new DemoEscrow(db2);
    createMarket(db1, { mint: MINT, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 300_000, source: "test" });
    placeBet(db1, e1, A, MINT, k1, 100); placeBet(db1, e1, B, MINT, k2, 100);
    db1.prepare("update bets set placed_at = ?").run(Date.now() - 200_000);
    /* settlement holds the write lock: a bet from the other connection cannot slip in half way */
    db1.exec("begin immediate");
    assert.throws(() => placeBet(db2, e2, C, MINT, k3, 50), /locked|busy/i);
    db1.exec("rollback");
    /* a bet that wins the lock first is part of the round, and settles with it */
    placeBet(db2, e2, C, MINT, k3, 50);
    const buy = Date.now() + 40_000; /* more than 30s after that bet */
    assert.ok(settleRound(db1, e1, MINT, win(k3, 1, buy)));
    assert.equal(myBets(db1, C)[0].status, "won");
    /* a bet on the wallet that just bought is refused on the other connection, and a bet on a live wallet goes to round 2 */
    assert.throws(() => placeBet(db2, e2, A, MINT, k3, 50), /already bought/);
    placeBet(db2, e2, A, MINT, k4, 50);
    assert.equal(myBets(db1, A).find((b) => b.status === "open")!.round, 2);
    db1.close(); db2.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a long random mix of bets, settlements, ties and closes across two connections never creates or loses money", () => {
  const dir = mkdtempSync(join(tmpdir(), "wpm-fuzz-"));
  try {
    const file = join(dir, "f.db");
    const dbs = [openDb(file), openDb(file)];
    const es = dbs.map((d) => new DemoEscrow(d));
    createMarket(dbs[0], { mint: MINT, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 600_000, source: "test" });
    const wallets = [A, B, C, "5ZWj7a1f8tWkjBESHKgrLmXshuVxYpYSQJ7ZUJ5Y9AVk", "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs"];
    let seed = 12345; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (const w of wallets) es[0].ensureAccount(w);
    const total = money(dbs[0]);
    let slot = 1, settled = 0;
    for (let i = 0; i < 400; i++) {
      const c = rnd(2), db = dbs[c], e = es[c], op = rnd(10);
      try {
        if (op < 6) placeBet(db, e, wallets[rnd(5)], MINT, KOLS[rnd(8)].id, 10 + rnd(300));
        else if (op < 9) {
          const live = KOLS.slice(0, 8).filter((k) => !buyersOf(db, MINT).some((b) => b.kol === k.id));
          if (live.length) {
            const wins = [win(live[rnd(live.length)].id, ++slot, Date.now() + 40_000)];
            if (rnd(4) === 0 && live.length > 1) wins.push({ ...win(live[rnd(live.length)].id, slot, wins[0].blockTime) });
            if (settleRound(db, e, MINT, wins)) settled++;
          }
        } else if (rnd(6) === 0) closeMarket(db, e, MINT, "fuzz");
      } catch (err) { assert.match(String(err), /Not enough|closed|already bought|at most|Bets are/); }
      assert.equal(money(db), total, `step ${i}`);
    }
    assert.ok(settled >= 1);
    dbs.forEach((d) => d.close());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ---------- 7. the hybrid watcher: audit before a round settles or expires ---------- */

function swapTx(base: any, wallet: string, sig: string, slot: number, timeMs: number) {
  const tx = JSON.parse(JSON.stringify(base.tx).replaceAll(base.wallet, wallet));
  tx.transaction.signatures[0] = sig; tx.slot = slot; tx.blockTime = Math.floor(timeMs / 1000);
  tx.meta.preBalances[0] += 200_000_000; /* the fixture swap spent 0.04 SOL, make it a real 0.24 SOL buy */
  return tx;
}
const fixture = () => JSON.parse(readFileSync(new URL("./fixtures/real_buy_pumpswap.json", import.meta.url), "utf8"));

/* a fake chain: token accounts that exist, signature histories per address, transactions by signature */
function fakeChain(opts: { present?: Record<string, string>; history?: Record<string, { signature: string; slot: number; blockTime: number }[]>; txs: Record<string, any>; slot: number; failAudit?: string }) {
  const sigCalls: string[] = [];
  const rpc = {
    calls: 0, credits: 0, throttled: 0,
    async finalizedSlot() { return opts.slot; },
    async multipleAccounts(addrs: string[]) {
      return { context: { slot: opts.slot }, value: addrs.map((a) => a === MINT ? { owner: TOKEN_PROGRAM, data: {}, lamports: 1 }
        : opts.present?.[a] ? { owner: TOKEN_PROGRAM, lamports: 1, data: { parsed: { info: { tokenAmount: { amount: opts.present[a] } } } } } : null) };
    },
    async signatures(a: string) {
      sigCalls.push(a);
      if (opts.failAudit === a) throw new Error("rpc 500");
      return (opts.history?.[a] ?? []).map((h) => ({ ...h, err: null })).reverse();
    },
    async transaction(s: string) { return opts.txs[s]; },
  } as unknown as Rpc;
  return { rpc, sigCalls };
}
const ataOf = (k: number) => associatedTokenAddress(KOLS[k].wallet, MINT, TOKEN_PROGRAM);

test("hybrid: a wallet that bought and closed its token account is found by the audit and settles first; plain ata mode would miss it", async () => {
  const fx = fixture(), t = Date.now();
  const mk = () => {
    const { db, escrow } = setup(600_000);
    placeBet(db, escrow, A, MINT, k5, 100); placeBet(db, escrow, B, MINT, k2, 100);
    backdate(db, t - 400_000);
    return { db, escrow };
  };
  const txs = { zsig: swapTx(fx, KOLS[4].wallet, "zsig", 90, t - 60_000), ysig: swapTx(fx, KOLS[1].wallet, "ysig", 100, t - 50_000) };
  const chain = () => fakeChain({
    slot: 500, txs,
    present: { [ataOf(1)]: "77" },                                                                     /* k2 still holds, so its account changed */
    history: { [ataOf(4)]: [{ signature: "zsig", slot: 90, blockTime: Math.floor((t - 60_000) / 1000) }], /* k5 bought earlier, then closed the account */
      [ataOf(1)]: [{ signature: "ysig", slot: 100, blockTime: Math.floor((t - 50_000) / 1000) }] },
  });
  const h = mk(), c1 = chain();
  const s = await new Watcher(h.db, c1.rpc, h.escrow, "hybrid").cycle();
  assert.deepEqual(s.settled.map((x) => [x.round, x.kol]), [[1, k5]], "k5 bought first");
  assert.equal(buyersOf(h.db, MINT).find((b) => b.kol === k2)!.round_id, null, "k2 bought 10s later, before round 2 opened, so it is only marked as in");
  assert.equal(myBets(h.db, A)[0].status, "won");
  assert.equal(s.audits, 1);
  assert.ok(c1.sigCalls.includes(ataOf(4)), "the closed account history was read");
  const a = mk(), c2 = chain();
  const s2 = await new Watcher(a.db, c2.rpc, a.escrow, "ata").cycle();
  assert.deepEqual(s2.settled.map((x) => [x.round, x.kol]), [[1, k2]], "ata mode settles the wrong wallet: this is the gap the audit closes");
});

test("hybrid: an audit that cannot finish blocks settlement, nothing is guessed", async () => {
  const fx = fixture(), t = Date.now();
  const { db, escrow } = setup(600_000);
  const chain = fakeChain({ slot: 500, txs: { ysig: swapTx(fx, KOLS[1].wallet, "ysig", 100, t - 50_000) }, present: { [ataOf(1)]: "5" },
    history: { [ataOf(1)]: [{ signature: "ysig", slot: 100, blockTime: Math.floor((t - 50_000) / 1000) }] }, failAudit: ataOf(7) });
  const s = await new Watcher(db, chain.rpc, escrow, "hybrid").cycle();
  assert.equal(s.settled.length, 0);
  assert.ok(s.errors.some((e) => e.startsWith("audit")));
  assert.equal(currentRound(db, MINT)!.number, 1);
});

test("hybrid: a quiet market costs no audit and no signature reads", async () => {
  const { db, escrow } = setup();
  const chain = fakeChain({ slot: 500, txs: {} });
  const s = await new Watcher(db, chain.rpc, escrow, "hybrid").cycle();
  assert.equal(s.audits, 0);
  assert.equal(chain.sigCalls.length, 0);
});

test("hybrid: a round past its deadline is audited first: a buy before the deadline settles it, otherwise it is refunded", async () => {
  const fx = fixture(), t = Date.now();
  const build = (withBuy: boolean, fail = false) => {
    const { db, escrow } = setup(7_200_000);
    placeBet(db, escrow, A, MINT, k5, 100); placeBet(db, escrow, B, MINT, k2, 100);
    backdate(db, t - 6_000_000);
    db.prepare("update rounds set closes_at = ? where market_id = ?").run(t - 1000, MINT);
    const history = withBuy ? { [ataOf(4)]: [{ signature: "zsig", slot: 90, blockTime: Math.floor((t - 3_000_000) / 1000) }] } : {};
    const chain = fakeChain({ slot: 500, txs: { zsig: swapTx(fx, KOLS[4].wallet, "zsig", 90, t - 3_000_000) }, history, failAudit: fail ? ataOf(9) : undefined });
    return { db, escrow, chain };
  };
  const a = build(true);
  const s = await new Watcher(a.db, a.chain.rpc, a.escrow, "hybrid").cycle();
  assert.equal(s.settled[0].kol, k5, "the buy the cheap pass never saw settles the round");
  assert.equal(getRound(a.db, MINT, 1)!.status, "settled");
  assert.equal(getMarket(a.db, MINT)!.status, "open");
  const b = build(false);
  await new Watcher(b.db, b.chain.rpc, b.escrow, "hybrid").cycle();
  assert.equal(getRound(b.db, MINT, 1)!.status, "void");
  assert.equal(getMarket(b.db, MINT)!.status, "closed");
  assert.equal(b.escrow.balance(A), 1000e6);
  const c = build(false, true);
  await new Watcher(c.db, c.chain.rpc, c.escrow, "hybrid").cycle();
  assert.equal(getRound(c.db, MINT, 1)!.status, "open", "an audit that failed does not refund early, it retries next cycle");
});

test("a buy after the round's deadline can never settle it", async () => {
  const { db, escrow } = setup(7_200_000);
  const t = Date.now();
  db.prepare("update rounds set closes_at = ? where market_id = ?").run(t - 1000, MINT);
  db.prepare("insert into seen_buys(signature, wallet, mint, slot, tx_index, block_time, amount, paid_lamports, paid_stable) values ('late', ?, ?, 100, 0, ?, '1', '2000000000', '0')").run(KOLS[0].wallet, MINT, t + 5000);
  const stub = { calls: 0, credits: 0, throttled: 0, async finalizedSlot() { return 1e7; }, async signatures() { return []; }, async transaction() { return null; } } as unknown as Rpc;
  const s = await new Watcher(db, stub, escrow, "wallet").cycle();
  assert.equal(s.settled.length, 0);
});

test("a stored buy below the minimum size never settles, even if it got into the table", async () => {
  const { db, escrow } = setup();
  const t = Date.now();
  const ins = db.prepare("insert into seen_buys(signature, wallet, mint, slot, tx_index, block_time, amount, paid_lamports, paid_stable) values (?, ?, ?, ?, 0, ?, '1', ?, ?)");
  ins.run("dust", KOLS[0].wallet, MINT, 100, t - 5000, "10000000", "0");
  ins.run("legacy", KOLS[1].wallet, MINT, 101, t - 5000, null, null);
  const stub = { calls: 0, credits: 0, throttled: 0, async finalizedSlot() { return 1e7; }, async signatures() { return []; }, async transaction() { return null; } } as unknown as Rpc;
  assert.equal((await new Watcher(db, stub, escrow, "wallet").cycle()).settled.length, 0);
  ins.run("real", KOLS[2].wallet, MINT, 102, t - 4000, "100000000", "0");
  assert.equal((await new Watcher(db, stub, escrow, "wallet").cycle()).settled[0].kol, k3);
});

/* ---------- 8. the rpc credit budget ---------- */

test("idle credit use: one pass over 12 open markets is 5 credits, which is about 432k a month at a 30s interval", async () => {
  const db = openDb(":memory:"); const escrow = new DemoEscrow(db);
  const mints = Array.from({ length: 12 }, (_, i) => KOLS[i].wallet); /* real base58 addresses stand in for 12 coin mints */
  mints.forEach((m, i) => createMarket(db, { mint: m, symbol: "C" + i, name: "C" + i, graduatedAt: Date.now() - 60_000, source: "test" }));
  const methods: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body); methods.push(body.method);
    const addrs: string[] = body.params[0];
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { context: { slot: 99 }, value: addrs.map((a) => mints.includes(a) ? { owner: TOKEN_PROGRAM, data: {}, lamports: 1 } : null) } }));
  }) as typeof fetch;
  try {
    const rpc = new Rpc("http://rpc.test", 1000);
    const w = new Watcher(db, rpc, escrow, "hybrid");
    await w.cycle(); /* the first pass also looks up each coin's token program once */
    const first = rpc.credits;
    const s = await w.cycle();
    assert.equal(s.credits, Math.ceil(KOLS.length * 12 / 100), "one getMultipleAccounts credit per 100 accounts");
    assert.equal(s.accountsChecked, KOLS.length * 12);
    assert.ok(first <= 6 + 1);
    const perMonth = s.credits * (30 * 86400 * 1000 / 30_000); /* the default interval */
    assert.ok(perMonth <= 450_000, `monthly ${perMonth}`);
    assert.equal(methods.filter((m) => m !== "getMultipleAccounts").length, 0, "no signature or transaction reads while idle");
  } finally { globalThis.fetch = realFetch; }
});

test("past 85% of the monthly credit budget the cheap pass slows to once per 5 minutes; the settling audit is not slowed", async () => {
  const { db, escrow } = setup();
  const chain = fakeChain({ slot: 500, txs: {} });
  const key = "rpc_credits_" + new Date().toISOString().slice(0, 7);
  db.prepare("insert into meta(k, v) values (?, ?)").run(key, JSON.stringify(config.rpcCreditBudget * 0.9));
  const w = new Watcher(db, chain.rpc, escrow, "hybrid");
  const first = await w.cycle(); /* the first pass always runs */
  assert.equal(first.slowed, true);
  assert.equal(first.accountsChecked, KOLS.length);
  const second = await w.cycle();
  assert.equal(second.accountsChecked, 0, "skipped inside the 5 minute window");
});

/* ---------- 9. keeping the board alive ---------- */

test("dead coins close, young or unknown ones stay", () => {
  const { db, escrow } = setup(3 * 3600_000);
  placeBet(db, escrow, A, MINT, k1, 100);
  assert.equal(closeIfDead(db, escrow, getMarket(db, MINT)!), false, "volume unknown, stays");
  updateMarketStats(db, MINT, null, null, 120_000);
  assert.equal(closeIfDead(db, escrow, getMarket(db, MINT)!), false, "healthy volume stays");
  updateMarketStats(db, MINT, null, null, 900);
  assert.equal(closeIfDead(db, escrow, getMarket(db, MINT)!), true);
  assert.equal(escrow.balance(A), 1000e6, "the open round was refunded");
  assert.match(getMarket(db, MINT)!.void_reason!, /stopped trading/);
  const young = setup(30 * 60_000); updateMarketStats(young.db, MINT, null, null, 10);
  assert.equal(closeIfDead(young.db, young.escrow, getMarket(young.db, MINT)!), false, "under 2h old gets time");
});

test("a full board swaps its weakest idle market for a clearly stronger coin, and never one people are betting on", () => {
  const db = openDb(":memory:"); const escrow = new DemoEscrow(db);
  const m = [KOLS[0].wallet, KOLS[1].wallet, KOLS[2].wallet];
  const liqs = [12_000, 30_000, 20_000];
  m.forEach((id, i) => { createMarket(db, { mint: id, symbol: "C" + i, name: "C" + i, graduatedAt: Date.now() - 5 * 3600_000, openedAt: Date.now() - 5 * 3600_000, liqUsd: liqs[i], source: "test" }); });
  assert.equal(evictWeakest(db, escrow, 15_000), null, "15k is not 1.5x the weakest 12k");
  placeBet(db, escrow, A, m[0], k1, 50);
  assert.equal(evictWeakest(db, escrow, 100_000), m[2], "the 12k market has a bet in its round, so the next weakest goes");
  assert.equal(getMarket(db, m[2])!.status, "closed");
  assert.equal(getMarket(db, m[0])!.status, "open");
  /* a market that just settled a round is protected for 3 hours */
  settleRound(db, escrow, m[1], win(k2, 1));
  assert.equal(evictWeakest(db, escrow, 1_000_000), null, "m0 has a bet, m1 just settled");
  /* a fresh market (under 1h) is never evicted */
  const db2 = openDb(":memory:");
  createMarket(db2, { mint: m[0], symbol: "N", name: "N", graduatedAt: Date.now(), liqUsd: 11_000, source: "test" });
  assert.equal(evictWeakest(db2, new DemoEscrow(db2), 900_000), null);
});

test("a coin closes after the round limit so its slot turns over", () => {
  const old = config.maxRoundsPerMarket; config.maxRoundsPerMarket = 3;
  try {
    const { db, escrow } = setup();
    placeBet(db, escrow, A, MINT, k4, 100);
    assert.equal(settleRound(db, escrow, MINT, win(k1, 1))!.closed, false);
    assert.equal(settleRound(db, escrow, MINT, win(k2, 2))!.closed, false);
    const last = settleRound(db, escrow, MINT, win(k3, 3));
    assert.equal(last!.closed, true);
    assert.equal(getMarket(db, MINT)!.status, "closed");
    assert.match(getMarket(db, MINT)!.void_reason!, /3 rounds/);
    assert.equal(escrow.balance(A), 1000e6, "the bet that never won was refunded when its round settled with no winner");
  } finally { config.maxRoundsPerMarket = old; }
});

/* ---------- 10. what the market page needs for an empty round ---------- */

test("an empty round reports an empty pool, and a lone bettor quotes the whole pool back rather than a broken zero", () => {
  const { db, escrow } = setup();
  const d = marketDetail(db, MINT);
  assert.equal(d.poolTotal, 0);
  assert.equal(d.bettors, 0);
  const q = quoteBet(db, MINT, k1, 100);
  assert.equal(q.winnings, 0);
  assert.equal(q.payout, 100, "the only bettor gets the stake back, no fee on nothing");
  placeBet(db, escrow, B, MINT, k2, 100);
  const q2 = quoteBet(db, MINT, k1, 100);
  assert.ok(q2.winnings > 0 && q2.payout > 100);
});
