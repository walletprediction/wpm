import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { detectBuys, earliest, accountKeys, type MinBuy } from "../src/watcher/parse.ts";

/* the real 0.04 SOL fixture swap is below the live 0.1 SOL floor, so the tests that only check detection use no floor */
const NO_MIN: MinBuy = { lamports: 0n, stableUnits: 0n };

const load = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8"));

test("real mainnet buy on a pump swap pool is detected for the buyer", () => {
  const fx = load("real_buy_pumpswap.json");
  const buys = detectBuys(fx.tx, fx.wallet, NO_MIN);
  assert.equal(buys.length, 1);
  assert.equal(buys[0].mint, fx.mint);
  assert.equal(buys[0].signature, fx.signature);
  assert.ok(buys[0].amount > 0n);
  assert.ok(buys[0].paidLamports > 0n);
  assert.equal(buys[0].slot, fx.tx.slot);
  assert.equal(buys[0].blockTime, fx.tx.blockTime * 1000);
});

test("the same tx is not a buy for any other wallet in it", () => {
  const fx = load("real_buy_pumpswap.json");
  const { keys } = accountKeys(fx.tx);
  for (const k of keys) if (k !== fx.wallet) assert.equal(detectBuys(fx.tx, k, NO_MIN).length, 0, k);
});

test("a failed tx never counts", () => {
  const fx = load("real_buy_pumpswap.json");
  const t = structuredClone(fx.tx);
  t.meta.err = { InstructionError: [0, { Custom: 6001 }] };
  assert.equal(detectBuys(t, fx.wallet, NO_MIN).length, 0);
});

test("tokens arriving without the wallet paying (airdrop or transfer in) do not count", () => {
  const fx = load("real_buy_pumpswap.json");
  const t = structuredClone(fx.tx);
  // keep the token gain, but make the wallet's SOL only drop by the fee
  t.meta.postBalances[0] = t.meta.preBalances[0] - t.meta.fee;
  t.meta.preTokenBalances = t.meta.preTokenBalances.filter((b: { mint: string; owner: string }) => !(b.owner === fx.wallet && b.mint.startsWith("So111")));
  t.meta.postTokenBalances = t.meta.postTokenBalances.filter((b: { mint: string; owner: string }) => !(b.owner === fx.wallet && b.mint.startsWith("So111")));
  assert.equal(detectBuys(t, fx.wallet, NO_MIN).length, 0);
});

test("a sell (token balance goes down) is not a buy", () => {
  const fx = load("real_buy_pumpswap.json");
  const t = structuredClone(fx.tx);
  [t.meta.preTokenBalances, t.meta.postTokenBalances] = [t.meta.postTokenBalances, t.meta.preTokenBalances];
  [t.meta.preBalances, t.meta.postBalances] = [t.meta.postBalances, t.meta.preBalances];
  assert.equal(detectBuys(t, fx.wallet, NO_MIN).length, 0);
});

test("any KOL buy fixtures in test/fixtures/kol_*.json are detected", () => {
  for (const f of readdirSync(new URL("./fixtures/", import.meta.url)).filter((x) => x.startsWith("kol_"))) {
    const fx = load(f);
    const buys = detectBuys(fx.tx, fx.wallet);
    assert.ok(buys.length >= 1, f);
    if (fx.mint) assert.ok(buys.some((b) => b.mint === fx.mint), f);
  }
});

test("earliest buy wins by slot, then by position in the block", () => {
  const w = earliest([
    { slot: 12, txIndex: 1, signature: "c" },
    { slot: 11, txIndex: 50, signature: "b" },
    { slot: 11, txIndex: 3, signature: "a" },
  ]);
  assert.equal(w?.signature, "a");
});
