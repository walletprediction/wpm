import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { feesToMcap, parsePool, qualityFail } from "../src/feed/quality.ts";
import { openDb } from "../src/db.ts";
import { DemoEscrow } from "../src/escrow/index.ts";
import { applyQualityFail, createMarket, currentRound, getMarket, listMarkets, myBets, placeBet, updateMarketQuality } from "../src/markets/service.ts";
import { qualityReasonText } from "../src/feed/quality.ts";
import { KOLS } from "../src/kols.ts";

const fix = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/pool_quality.json"), "utf8")) as Record<string, any>;
const SOL = 140;

test("qualityFail lets through a high-fee runner that also clears the fees/mcap ratio", () => {
  const organic = parsePool(fix.organic)!;
  assert.equal(organic.feesSol, 24.5);
  assert.ok((feesToMcap(organic.feesSol, organic.mcapUsd, SOL) ?? 0) >= 0.005);
  assert.equal(qualityFail(organic, SOL), null);
});

test("qualityFail treats the 4 SOL fee floor as hard, and the fees/mcap ratio as an extra requirement", () => {
  const small = parsePool(fix.smallOrganic)!;
  /* 2 SOL * $140 / $40k = 0.7%, above the 0.5% ratio, but under the 4 SOL hard floor */
  assert.ok((feesToMcap(small.feesSol, small.mcapUsd, SOL) ?? 0) >= 0.005);
  assert.equal(qualityFail(small, SOL), "fees");

  /* like $OAI: about 2.5 SOL of fees and a passing ratio still fails the hard floor */
  assert.equal(qualityFail({
    mint: "7AeEx38uRVENHJXT7JT9A7mTpp1rLyWptoRbBoLwpump",
    feesSol: 2.5, mcapUsd: 32000, liqUsd: 5800,
    priceChange1h: 0, priceChange6h: 0, priceChange24h: 0, liqChange1h: 0, fetched: true,
  }, SOL), "fees");

  /* 6.4 SOL at a $200k cap is over the floor but under the 0.5% ratio, so it fails */
  assert.equal(qualityFail({
    mint: "x", feesSol: 6.4, mcapUsd: 200000, liqUsd: 20000,
    priceChange1h: 0, priceChange6h: 0, priceChange24h: 0, liqChange1h: 0, fetched: true,
  }, SOL), "fees");

  /* 6.4 SOL at a $40k cap clears both the floor and the ratio */
  assert.equal(qualityFail({
    mint: "x", feesSol: 6.4, mcapUsd: 40000, liqUsd: 12000,
    priceChange1h: 0, priceChange6h: 0, priceChange24h: 0, liqChange1h: 0, fetched: true,
  }, SOL), null);
});

test("qualityFail rejects a high cap with almost no fees, a crash from a recent high, and draining liquidity", () => {
  assert.equal(qualityFail(parsePool(fix.noFees)!, SOL), "fees");
  assert.equal(qualityFail(parsePool(fix.crashed)!, SOL), "crash");
  assert.equal(qualityFail(parsePool(fix.draining)!, SOL), "drain");
});

test("a missing fetch does not fail a coin, and a zero fee field does", () => {
  assert.equal(qualityFail({
    mint: "x", feesSol: null, mcapUsd: 100000, liqUsd: 20000,
    priceChange1h: null, priceChange6h: null, priceChange24h: null, liqChange1h: null, fetched: false,
  }, SOL), null);
  assert.equal(qualityFail({
    mint: "x", feesSol: 0, mcapUsd: 100000, liqUsd: 20000,
    priceChange1h: 0, priceChange6h: 0, priceChange24h: 0, liqChange1h: 0, fetched: true,
  }, SOL), "fees");
});

test("a quality fail refunds open bets and closes the market, or hides it when nobody has bet", () => {
  const mint = "w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump";
  const wallet = "3yFi7bfsDaqer5pv3Q2yxW8wgbSSpaZcApCV5FFShFMx";
  const reason = qualityReasonText("fees");

  const db = openDb(":memory:");
  const escrow = new DemoEscrow(db);
  createMarket(db, { mint, symbol: "OAI", name: "OAI", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 30_000, source: "test" });
  updateMarketQuality(db, mint, { feesSol: 2.5, feesToMcap: 0.01, priceChange1h: 0, priceChange24h: 0, liqChange1h: 0, fail: "fees" });
  const howHidden = applyQualityFail(db, escrow, getMarket(db, mint)!, reason);
  assert.equal(howHidden, "hidden");
  assert.equal(getMarket(db, mint)!.status, "open");
  assert.equal(listMarkets(db, {}).length, 0);

  const db2 = openDb(":memory:");
  const escrow2 = new DemoEscrow(db2);
  createMarket(db2, { mint, symbol: "OAI", name: "OAI", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 30_000, source: "test" });
  placeBet(db2, escrow2, wallet, mint, KOLS[0].id, 250);
  assert.equal(escrow2.balance(wallet), 750e6);
  const howClosed = applyQualityFail(db2, escrow2, getMarket(db2, mint)!, reason);
  assert.equal(howClosed, "closed");
  assert.equal(getMarket(db2, mint)!.status, "closed");
  const bet = myBets(db2, wallet)[0];
  assert.equal(bet.status, "refunded");
  assert.equal(bet.payout, 250);
  assert.equal(escrow2.balance(wallet), 1000e6);
  assert.ok(currentRound(db2, mint) == null || currentRound(db2, mint)!.status !== "open");
  assert.equal(listMarkets(db2, {}).length, 0);
});
