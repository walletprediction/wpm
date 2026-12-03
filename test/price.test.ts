import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.ts";
import {
  formatUsd, wpmWithUsd, aboutUsd, usdHint, getWpmPriceUsd, cachedWpmPrice, resetPriceCache, setPriceFetch,
} from "../src/feed/price.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

test("formatUsd and wpmWithUsd never invent a price", () => {
  assert.equal(formatUsd(12.4), "$12.40");
  assert.equal(formatUsd(0.12), "$0.12");
  assert.equal(formatUsd(12400), "$12,400");
  assert.equal(formatUsd(1_200_000), "$1.2M");
  assert.equal(formatUsd(0.0042), "$0.0042");
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(wpmWithUsd(250, null), "250 $WPM");
  assert.equal(wpmWithUsd(250, 0), "250 $WPM");
  assert.equal(wpmWithUsd(250, -1), "250 $WPM");
  assert.equal(wpmWithUsd(250, 0.0496), "250 $WPM (about $12.40)");
  assert.equal(wpmWithUsd(2400, 0.0496, true), "2.4K $WPM (about $119.04)");
  assert.equal(aboutUsd(250, 0.0496), "about $12.40");
  assert.equal(aboutUsd(250, null), "");
  assert.equal(usdHint(250, 0.0496, true), "about $12.40");
  assert.equal(usdHint(2500, 0.0496, true), "about $124.00");
  assert.equal(usdHint(5000, 0.0496, true), "about $248.00");
  assert.equal(usdHint(250, null, true), "");
  assert.equal(usdHint(250, 0.0496, false), "USD shows at launch");
});

test("getWpmPriceUsd is null when the mint is not set, and never stores a fake price", async () => {
  const prev = config.wpmMint;
  config.wpmMint = "";
  resetPriceCache();
  setPriceFetch(async () => { throw new Error("should not fetch without a mint"); });
  try {
    assert.equal(await getWpmPriceUsd(), null);
    assert.equal(cachedWpmPrice(), null);
  } finally {
    setPriceFetch(null);
    config.wpmMint = prev;
    resetPriceCache();
  }
});

test("a live price is cached for 30 seconds and a failed fetch stays null", async () => {
  const prev = config.wpmMint;
  const mint = "So11111111111111111111111111111111111111112";
  config.wpmMint = mint;
  resetPriceCache();
  let hits = 0;
  setPriceFetch(async (url) => {
    hits++;
    const u = String(url);
    if (u.includes("api.jup.ag/price/v3")) {
      return new Response(JSON.stringify({ [mint]: { usdPrice: 0.0496 } }), { status: 200 });
    }
    throw new Error("unexpected " + u);
  });
  try {
    assert.equal(await getWpmPriceUsd(), 0.0496);
    assert.equal(await getWpmPriceUsd(), 0.0496);
    assert.equal(hits, 1, "second call uses the cache");
    assert.equal(cachedWpmPrice(), 0.0496);
  } finally {
    setPriceFetch(null);
    config.wpmMint = prev;
    resetPriceCache();
  }

  config.wpmMint = mint;
  resetPriceCache();
  setPriceFetch(async () => new Response("nope", { status: 500 }));
  try {
    assert.equal(await getWpmPriceUsd(), null);
    assert.equal(cachedWpmPrice(), null);
  } finally {
    setPriceFetch(null);
    config.wpmMint = prev;
    resetPriceCache();
  }
});

test("the screenshot price fixture is clearly fake and formats the same way as the UI", () => {
  const fix = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/wpm_price.json"), "utf8")) as { note: string; mint: string; priceUsd: number };
  assert.match(fix.note, /test fixture only/i);
  assert.equal(aboutUsd(50, fix.priceUsd), "about $2.48");
  assert.equal(aboutUsd(100, fix.priceUsd), "about $4.96");
  assert.equal(aboutUsd(250, fix.priceUsd), "about $12.40");
  assert.equal(aboutUsd(500, fix.priceUsd), "about $24.80");
  assert.equal(wpmWithUsd(2500, fix.priceUsd), "2,500 $WPM (about $124.00)");
  assert.equal(wpmWithUsd(5000, fix.priceUsd), "5,000 $WPM (about $248.00)");
  assert.equal(usdHint(250, null, false), "USD shows at launch");
});
