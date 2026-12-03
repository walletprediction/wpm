import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { feesToMcap, parsePool, qualityFail } from "../src/feed/quality.ts";

const fix = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/pool_quality.json"), "utf8")) as Record<string, any>;
const SOL = 140;

test("qualityFail lets through a high-fee runner and a smaller one that clears the fees/mcap path", () => {
  const organic = parsePool(fix.organic)!;
  assert.equal(organic.feesSol, 24.5);
  assert.equal(qualityFail(organic, SOL), null);

  const small = parsePool(fix.smallOrganic)!;
  /* 2 SOL * $140 / $40k = 0.7%, above the 0.5% ratio, and above the 0.5 SOL floor */
  assert.ok((feesToMcap(small.feesSol, small.mcapUsd, SOL) ?? 0) >= 0.005);
  assert.equal(qualityFail(small, SOL), null);

  /* 6.4 SOL of fees at a $200k cap is under the 0.5% ratio, but clears the 4 SOL floor */
  assert.equal(qualityFail({
    mint: "x", feesSol: 6.4, mcapUsd: 200000, liqUsd: 20000,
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
