import { test } from "node:test";
import assert from "node:assert/strict";
import { shares, quote, settlePool, splitFee, feeOn, totalPool } from "../src/markets/odds.ts";

const U = 1_000_000; // 6 decimals

test("odds are each pool over the total pool", () => {
  const s = shares({ a: 300 * U, b: 100 * U, c: 0 });
  assert.equal(s.a, 0.75);
  assert.equal(s.b, 0.25);
  assert.equal(s.c, 0);
  assert.deepEqual(shares({ a: 0, b: 0 }), { a: 0, b: 0 });
  assert.equal(totalPool({ a: 1, b: 2 }), 3);
});

test("quote: stake back plus share of the losing side, minus 2% of winnings", () => {
  // pools: a 300, b 100. New 100 on b -> b pool 200, total 500, losing 300.
  const q = quote({ a: 300 * U, b: 100 * U }, "b", 100 * U, 200);
  assert.equal(q.winnings, 150 * U);   // 100/200 of 300
  assert.equal(q.fee, 3 * U);          // 2% of 150
  assert.equal(q.payout, 247 * U);     // 100 + 150 - 3
  assert.equal(q.share, 200 / 500);
});

test("quote on an empty market wins nothing extra", () => {
  const q = quote({ a: 0, b: 0 }, "a", 50 * U, 200);
  assert.equal(q.winnings, 0);
  assert.equal(q.payout, 50 * U);
});

test("fee is 2% of winnings only, never of the stake", () => {
  assert.equal(feeOn(1000 * U, 200), 20 * U);
  assert.equal(feeOn(0, 200), 0);
  assert.equal(feeOn(49, 200), 0); // floors on dust
});

test("settlement pays winners pro rata and conserves every unit", () => {
  const bets = [
    { id: 1, kol: "a", amount: 100 * U },
    { id: 2, kol: "a", amount: 300 * U },
    { id: 3, kol: "b", amount: 500 * U },
    { id: 4, kol: "c", amount: 101 * U + 7 },
  ];
  const r = settlePool(bets, "a", 200);
  const byId = Object.fromEntries(r.results.map((x) => [x.id, x]));
  const losing = 500 * U + 101 * U + 7;
  assert.equal(byId[3].status, "lost");
  assert.equal(byId[4].payout, 0);
  assert.equal(byId[1].status, "won");
  const w1 = Math.floor((100 * U * losing) / (400 * U));
  assert.equal(byId[1].payout, 100 * U + w1 - Math.floor(w1 * 0.02));
  const paidOut = r.results.reduce((s, x) => s + x.payout, 0);
  const total = bets.reduce((s, b) => s + b.amount, 0);
  assert.equal(paidOut + r.fee + r.dust, total, "payouts + fee + dust must equal the pool");
  assert.ok(r.dust >= 0 && r.dust < 2);
});

test("if nobody picked the winner every stake is refunded with no fee", () => {
  const r = settlePool([{ id: 1, kol: "a", amount: 10 * U }, { id: 2, kol: "b", amount: 20 * U }], "z", 200);
  assert.equal(r.refundedAll, true);
  assert.equal(r.fee, 0);
  assert.deepEqual(r.results.map((x) => [x.status, x.payout]), [["refunded", 10 * U], ["refunded", 20 * U]]);
});

test("if everyone picked the winner they get their stake back and pay no fee", () => {
  const r = settlePool([{ id: 1, kol: "a", amount: 10 * U }, { id: 2, kol: "a", amount: 30 * U }], "a", 200);
  assert.deepEqual(r.results.map((x) => x.payout), [10 * U, 30 * U]);
  assert.equal(r.fee, 0);
});

test("fee split adds up exactly and the team gets the remainder", () => {
  const split = { team: 6000, buybacks: 2000, winnersPot: 1000, marketing: 1000 };
  const f = splitFee(1_234_567, split);
  assert.equal(f.team + f.buybacks + f.winnersPot + f.marketing, 1_234_567);
  assert.equal(f.buybacks, 246_913);
  assert.equal(f.winnersPot, 123_456);
  assert.equal(f.marketing, 123_456);
  assert.ok(f.team > f.buybacks + f.winnersPot + f.marketing);
});
