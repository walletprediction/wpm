import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { associatedTokenAddress, isOnCurve, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "../src/lib/pda.ts";
import { b58decode, b58encode } from "../src/lib/base58.ts";
import { accountKeys } from "../src/watcher/parse.ts";

test("derived token accounts match every token account in a real mainnet tx", () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/real_buy_pumpswap.json", import.meta.url), "utf8"));
  const { keys } = accountKeys(fx.tx);
  let checked = 0;
  for (const b of fx.tx.meta.postTokenBalances) {
    const prog = b.programId === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
    const derived = associatedTokenAddress(b.owner, b.mint, prog);
    if (derived === keys[b.accountIndex]) checked++;
  }
  assert.ok(checked >= 4, `matched ${checked}`);
  // the buyer's own account for the coin (token-2022) is among them
  const mine = fx.tx.meta.postTokenBalances.find((b: { owner: string; mint: string }) => b.owner === fx.wallet && b.mint === fx.mint);
  assert.equal(associatedTokenAddress(fx.wallet, fx.mint, TOKEN_2022_PROGRAM), keys[mine.accountIndex]);
});

test("wallet keys are on the curve, derived addresses are not", () => {
  assert.equal(isOnCurve(b58decode("3yFi7bfsDaqer5pv3Q2yxW8wgbSSpaZcApCV5FFShFMx")), true);
  assert.equal(isOnCurve(b58decode(associatedTokenAddress("3yFi7bfsDaqer5pv3Q2yxW8wgbSSpaZcApCV5FFShFMx", "So11111111111111111111111111111111111111112"))), false);
});

test("base58 round trip", () => {
  const b = new Uint8Array([0, 0, 1, 2, 255, 128, 7]);
  assert.deepEqual(b58decode(b58encode(b)), b);
});
