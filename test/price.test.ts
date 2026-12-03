import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.ts";
import {
  formatUsd, wpmWithUsd, getWpmPriceUsd, cachedWpmPrice, resetPriceCache, setPriceFetch,
} from "../src/feed/price.ts";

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
  assert.equal(wpmWithUsd(250, 0.0496), "250 $WPM ($12.40)");
  assert.equal(wpmWithUsd(2400, 0.0496, true), "2.4K $WPM ($119.04)");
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
