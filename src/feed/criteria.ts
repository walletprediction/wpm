/*
  Shared checks for the tracked buys feed. A listed-wallet buy may appear whether or not
  we opened a market for the coin, but only when the coin itself passes the same bars used
  for Open Markets: it had graduated, it was still fresh at the time of the buy, live market
  cap and liquidity cleared the floors, the hard 4 SOL fee floor (and the fees/mcap ratio
  when we can compute it) passed, and the chart had not already crashed. A missing figure
  is not invented; the buy is left out until we have the numbers.
*/
import { config } from "../config.ts";
import { saneCap } from "./graduated.ts";
import { qualityFail, type Quality } from "./quality.ts";

export type FeedSnapshot = {
  mint: string;
  symbol: string;
  graduatedAt: number;
  mcapUsd: number | null;
  liqUsd: number | null;
  feesSol: number | null;
  priceChange1h?: number | null;
  priceChange6h?: number | null;
  priceChange24h?: number | null;
  liqChange1h?: number | null;
  sus?: boolean;
};

/* null means the coin passes at this buy time. A string is the reason it does not. */
export function feedBuyEligible(s: FeedSnapshot, buyAt: number, solUsd: number | null, rules = config.feed): string | null {
  const ticker = s.symbol.replace(/^\$/, "").trim().toUpperCase();
  if (ticker === "WPM" || (config.wpmMint && s.mint === config.wpmMint)) return "wpm";
  if (!s.symbol || !Number.isFinite(s.graduatedAt)) return "meta";
  if (!Number.isFinite(buyAt) || buyAt < s.graduatedAt) return "pregrad";
  if (buyAt - s.graduatedAt > rules.maxKeepAgeMin * 60_000) return "age";
  if (s.mcapUsd == null || s.mcapUsd < rules.minMcapUsd) return "mcap";
  if (s.liqUsd == null || s.liqUsd < rules.minLiquidityUsd) return "liq";
  if (!saneCap(s.mcapUsd, s.liqUsd)) return "thin";
  if (process.env.FEED_SKIP_SUS === "1" && s.sus) return "sus";
  const q: Quality = {
    mint: s.mint,
    feesSol: s.feesSol,
    mcapUsd: s.mcapUsd,
    liqUsd: s.liqUsd,
    priceChange1h: s.priceChange1h ?? null,
    priceChange6h: s.priceChange6h ?? null,
    priceChange24h: s.priceChange24h ?? null,
    liqChange1h: s.liqChange1h ?? null,
    fetched: true,
  };
  return qualityFail(q, solUsd, rules);
}

export function dexUrl(mint: string) {
  return "https://dexscreener.com/solana/" + mint;
}
