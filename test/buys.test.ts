/*
  The tracked buys feed is only real watcher rows of coins we opened as markets,
  big enough, by a listed wallet. Coins that later fail quality stay in the feed,
  but open is only true while they still belong on the Open Markets board.
*/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openDb } from "../src/db.ts";
import { KOLS } from "../src/kols.ts";
import { createMarket, currentRound, recentBuys, updateMarketQuality, updateMarketStats } from "../src/markets/service.ts";
import { DemoEscrow } from "../src/escrow/index.ts";
import { Watcher } from "../src/watcher/watcher.ts";
import { Rpc } from "../src/watcher/rpc.ts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "../src/lib/pda.ts";

const HCAT = "EsSWyf6L2E45dmGMSY5ZUTShKjyd6hJ4hMy1fpWdnqah";
const TWIN = "G5qsRcW6wXui5gj1SRYZ7JsTTzfb4pjCEVuFbsnDpump";
const JUNK = "w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump";
const STRANGER = "3yFi7bfsDaqer5pv3Q2yxW8wgbSSpaZcApCV5FFShFMx";
const k1 = KOLS[0];
const k2 = KOLS[1];
const now = Date.now();

function dbWithMarkets() {
  const db = openDb(":memory:");
  assert.equal(createMarket(db, { mint: HCAT, symbol: "hCAT", name: "hCAT", graduatedAt: now - 180_000, openedAt: now - 60_000, source: "test", mcapUsd: 40_000, liqUsd: 12_000 }), true);
  assert.equal(createMarket(db, { mint: TWIN, symbol: "TWIN", name: "TWIN", graduatedAt: now - 170_000, openedAt: now - 50_000, source: "test", mcapUsd: 41_000, liqUsd: 15_000 }), true);
  return db;
}

function buy(db: ReturnType<typeof openDb>, opts: { sig: string; wallet: string; mint: string; t: number; lamports?: string; stable?: string; slot?: number }) {
  db.prepare("insert into seen_buys(signature, wallet, mint, slot, tx_index, block_time, amount, paid_lamports, paid_stable) values (?, ?, ?, ?, 0, ?, '1', ?, ?)")
    .run(opts.sig, opts.wallet, opts.mint, opts.slot ?? 100, opts.t, opts.lamports ?? "1000000000", opts.stable ?? "0");
}

test("recentBuys lists real listed-wallet buys of market coins, with size, mcap, and a Solscan link", () => {
  const db = dbWithMarkets();
  buy(db, { sig: "cupseyHcatSig111111111111111111111111111111111111111111111111111111111111111", wallet: k1.wallet, mint: HCAT, t: now - 10_000, lamports: "2500000000" });
  buy(db, { sig: "tylerTwinSig11111111111111111111111111111111111111111111111111111111111111111", wallet: k2.wallet, mint: TWIN, t: now - 20_000, lamports: "0", stable: "50100000" });
  const rows = recentBuys(db, 30);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kol.id, k1.id);
  assert.equal(rows[0].symbol, "hCAT");
  assert.equal(rows[0].marketId, HCAT);
  assert.equal(rows[0].image, `/img/coin/${HCAT}`);
  assert.equal(rows[0].paidSol, 2.5);
  assert.equal(rows[0].paidUsdc, null);
  assert.equal(rows[0].mcapUsd, 40_000);
  assert.equal(rows[0].open, true);
  assert.equal(rows[0].proof, "https://solscan.io/tx/cupseyHcatSig111111111111111111111111111111111111111111111111111111111111111");
  assert.equal(rows[1].kol.id, k2.id);
  assert.equal(rows[1].symbol, "TWIN");
  assert.equal(rows[1].paidSol, null);
  assert.equal(rows[1].paidUsdc, 50.1);
  assert.equal(rows[1].open, true);
  assert.equal(rows[0].at > rows[1].at, true, "newest first");
});

test("recentBuys drops dust, unlisted wallets, unknown coins, and buys from before the coin graduated", () => {
  const db = dbWithMarkets();
  buy(db, { sig: "ok1", wallet: k1.wallet, mint: HCAT, t: now - 1_000, lamports: "1000000000" });
  buy(db, { sig: "dust", wallet: k1.wallet, mint: HCAT, t: now - 2_000, lamports: "99000000" }); /* 0.099 SOL */
  buy(db, { sig: "dustStable", wallet: k2.wallet, mint: TWIN, t: now - 3_000, lamports: "0", stable: "19999999" }); /* 19.999 USDC */
  buy(db, { sig: "stranger", wallet: STRANGER, mint: HCAT, t: now - 4_000, lamports: "2000000000" });
  buy(db, { sig: "early", wallet: k1.wallet, mint: HCAT, t: now - 200_000, lamports: "2000000000" }); /* before graduated_at */
  buy(db, { sig: "nomarket", wallet: k1.wallet, mint: JUNK, t: now - 1_000, lamports: "2000000000" });
  const rows = recentBuys(db);
  assert.deepEqual(rows.map((r) => r.proof.replace("https://solscan.io/tx/", "")), ["ok1"]);
});

test("recentBuys includes a listed-wallet buy after graduation even if it landed before we opened the market", () => {
  const db = dbWithMarkets();
  buy(db, { sig: "mid", wallet: k1.wallet, mint: HCAT, t: now - 90_000, lamports: "5000000000" });
  const rows = recentBuys(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].symbol, "hCAT");
  assert.equal(rows[0].paidSol, 5);
  assert.equal(rows[0].kol.id, k1.id);
});

test("a later quality fail or close keeps the buy in the feed, but open is false so the page will not link a hidden market", () => {
  const db = dbWithMarkets();
  buy(db, { sig: "h1", wallet: k1.wallet, mint: HCAT, t: now - 1_000, lamports: "1500000000" });
  buy(db, { sig: "t1", wallet: k2.wallet, mint: TWIN, t: now - 2_000, lamports: "1200000000" });
  updateMarketQuality(db, HCAT, { feesSol: 10, feesToMcap: 0.2, priceChange1h: -40, priceChange24h: -40, liqChange1h: 0, fail: "crash" });
  db.prepare("update markets set status = 'closed', void_reason = ?, closed_at = ? where id = ?").run("filters", now, TWIN);
  updateMarketStats(db, TWIN, 14_000, 7_000);
  const rows = recentBuys(db);
  assert.equal(rows.length, 2);
  const h = rows.find((r) => r.symbol === "hCAT")!;
  const t = rows.find((r) => r.symbol === "TWIN")!;
  assert.equal(h.open, false);
  assert.equal(t.open, false);
  assert.equal(t.mcapUsd, 14_000);
});

test("recentBuys is empty when the watcher has not stored a qualifying buy", () => {
  const db = dbWithMarkets();
  assert.deepEqual(recentBuys(db), []);
});

test("recentBuys honors a limit and never invents a row", () => {
  const db = dbWithMarkets();
  for (let i = 0; i < 5; i++) buy(db, { sig: "s" + i, wallet: k1.wallet, mint: HCAT, t: now - i * 1000, lamports: "1000000000", slot: 100 + i });
  assert.equal(recentBuys(db, 3).length, 3);
  assert.equal(recentBuys(db, 99).length, 5);
});

function swapTx(base: { tx: unknown; wallet: string }, wallet: string, sig: string, slot: number, timeMs: number) {
  const tx = JSON.parse(JSON.stringify(base.tx).replaceAll(base.wallet, wallet));
  tx.transaction.signatures[0] = sig; tx.slot = slot; tx.blockTime = Math.floor(timeMs / 1000);
  tx.meta.preBalances[0] += 200_000_000;
  return tx;
}

test("backfillFeed stores a real parsed buy after graduation but before the market opened, and that buy cannot settle the open round", async () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/real_buy_pumpswap.json", import.meta.url), "utf8"));
  const mint = fx.tx.meta.preTokenBalances.find((b: { mint: string }) => b.mint !== "So11111111111111111111111111111111111111112")?.mint
    ?? "w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump";
  const t = Date.now();
  const graduatedAt = t - 3 * 60 * 60_000;
  const openedAt = t - 10_000;
  const buyAt = t - 2 * 60 * 60_000;
  const db = openDb(":memory:");
  const escrow = new DemoEscrow(db);
  assert.equal(createMarket(db, { mint, symbol: "CHUD", name: "CHUD", graduatedAt, openedAt, source: "test", mcapUsd: 25_000, liqUsd: 12_000 }), true);
  db.prepare("update markets set token_program = ? where id = ?").run(TOKEN_PROGRAM, mint);
  const ata = associatedTokenAddress(k1.wallet, mint, TOKEN_PROGRAM);
  const tx = swapTx(fx, k1.wallet, "preOpenBuySig", 90, buyAt);
  const tooEarly = swapTx(fx, k1.wallet, "beforeGradSig", 80, graduatedAt - 60_000);
  const rpc = {
    calls: 0, credits: 0, throttled: 0,
    async finalizedSlot() { return 500; },
    async multipleAccounts(addrs: string[]) {
      return { context: { slot: 500 }, value: addrs.map(() => null) };
    },
    async signatures(a: string) {
      if (a !== ata) return [];
      return [
        { signature: "preOpenBuySig", slot: 90, blockTime: Math.floor(buyAt / 1000), err: null },
        { signature: "beforeGradSig", slot: 80, blockTime: Math.floor((graduatedAt - 60_000) / 1000), err: null },
      ];
    },
    async transaction(sig: string) { return sig === "preOpenBuySig" ? tx : tooEarly; },
  } as unknown as Rpc;
  const w = new Watcher(db, rpc, escrow, "hybrid");
  const st = await w.backfillFeed();
  assert.equal(st.buysSeen, 1);
  const rows = recentBuys(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].symbol, "CHUD");
  assert.equal(rows[0].kol.id, k1.id);
  assert.equal(rows[0].proof.endsWith("preOpenBuySig"), true);
  assert.equal(currentRound(db, mint)!.number, 1);
  const cycle = await w.cycle();
  assert.equal(cycle.settled.length, 0, "a pre-open buy must not settle the open round");
  assert.equal(currentRound(db, mint)!.number, 1);
  const again = await w.backfillFeed();
  assert.equal(again.markets, 0, "a finished scan is not repeated");
});
