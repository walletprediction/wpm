import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { openDb } from "../src/db.ts";
import { DemoEscrow } from "../src/escrow/index.ts";
import { closeMarket, createMarket, placeBet, portfolio, settleRound } from "../src/markets/service.ts";
import { KOLS } from "../src/kols.ts";
import { shares } from "../src/markets/odds.ts";

const A = "3yFi7bfsDaqer5pv3Q2yxW8wgbSSpaZcApCV5FFShFMx";
const B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const [k1, k2] = [KOLS[0].id, KOLS[1].id];
const WIN = "w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump";
const OPEN = "So11111111111111111111111111111111111111112";
const LOSE = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const REFUND = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

function open(mint: string, symbol: string) {
  const db = openDb(":memory:");
  const escrow = new DemoEscrow(db);
  createMarket(db, { mint, symbol, name: symbol, graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 30_000, source: "test" });
  return { db, escrow };
}

test("portfolio lists open bets with the live share, settled bets with win or loss, and a realized pnl", () => {
  const db = openDb(":memory:");
  const escrow = new DemoEscrow(db);
  const mk = (mint: string, symbol: string) =>
    createMarket(db, { mint, symbol, name: symbol, graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 30_000, source: "test" });

  mk(WIN, "WIN");
  placeBet(db, escrow, A, WIN, k1, 200);
  placeBet(db, escrow, B, WIN, k2, 100);
  settleRound(db, escrow, WIN, { kol: k1, signature: "sigWin", slot: 1, blockTime: Date.now() + 120_000 });

  mk(LOSE, "LOSE");
  placeBet(db, escrow, A, LOSE, k1, 150);
  placeBet(db, escrow, B, LOSE, k2, 50);
  settleRound(db, escrow, LOSE, { kol: k2, signature: "sigLose", slot: 2, blockTime: Date.now() + 120_000 });

  mk(REFUND, "BACK");
  placeBet(db, escrow, A, REFUND, k1, 80);
  closeMarket(db, escrow, REFUND, "test refund");

  mk(OPEN, "OPEN");
  placeBet(db, escrow, A, OPEN, k1, 100);
  placeBet(db, escrow, B, OPEN, k2, 300);

  const empty = portfolio(db, B);
  /* B lost the WIN round, won the LOSE round, has an open bet, no refund. */
  assert.ok(empty.open.length === 1);
  assert.ok(empty.settled.length >= 1);

  const p = portfolio(db, A);
  assert.equal(p.open.length, 1);
  assert.equal(p.open[0].symbol, "OPEN");
  assert.equal(p.open[0].kol.id, k1);
  assert.equal(p.open[0].amount, 100);
  assert.equal(p.open[0].share, 0.25);
  assert.equal(p.open[0].status, "open");
  assert.ok((p.open[0].potentialPayout ?? 0) > 100);
  assert.equal(p.open[0].pnl, null);

  const won = p.settled.find((b) => b.symbol === "WIN");
  const lost = p.settled.find((b) => b.symbol === "LOSE");
  const back = p.settled.find((b) => b.symbol === "BACK");
  assert.ok(won && lost && back);
  assert.equal(won.status, "won");
  assert.equal(won.pnl, won.payout - won.amount);
  assert.ok((won.pnl ?? 0) > 0);
  assert.equal(lost.status, "lost");
  assert.equal(lost.pnl, -150);
  assert.equal(back.status, "refunded");
  assert.equal(back.pnl, 0);

  assert.equal(p.pnl, (won.pnl ?? 0) + (lost.pnl ?? 0) + (back.pnl ?? 0));
  assert.equal(p.pnl, (won.payout - 200) - 150);
});

test("portfolio pnl is null when a wallet has no settled bets, and the share follows the live pool", () => {
  const { db, escrow } = open(OPEN, "OPEN");
  assert.deepEqual(portfolio(db, A), { open: [], settled: [], pnl: null });
  placeBet(db, escrow, A, OPEN, k1, 100);
  const alone = portfolio(db, A);
  assert.equal(alone.pnl, null);
  assert.equal(alone.settled.length, 0);
  assert.equal(alone.open.length, 1);
  assert.equal(alone.open[0].share, 1);
  placeBet(db, escrow, B, OPEN, k2, 300);
  const split = portfolio(db, A);
  assert.equal(split.open[0].share, 0.25);
  assert.equal(split.pnl, null);
  assert.equal(shares({ [k1]: 100, [k2]: 300 })[k1], 0.25);
});

test("the portfolio route is signed in the same way as betting, and only reads", () => {
  const server = readFileSync(resolve(import.meta.dirname, "../src/server.ts"), "utf8");
  const i = server.indexOf('p === "/api/me/portfolio"');
  assert.ok(i > 0);
  const block = server.slice(i, i + 500);
  assert.match(block, /Connect your wallet first/);
  assert.match(block, /portfolio\(db, wallet\)/);
  assert.ok(!/M === "(POST|PUT|PATCH|DELETE)" && p === "\/api\/me\/portfolio"/.test(server));
});
