import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/* tiny .env loader so the app has zero runtime dependencies */
const envFile = resolve(ROOT, ".env");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const env = (k: string, d: string) => (process.env[k] ?? "").trim() || d;
const num = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && (process.env[k] ?? "") !== "" ? v : d;
};

export type SiteConfig = {
  name: string; short: string; ticker: string; domain: string;
  xHandle: string; xUrl: string; githubUrl: string; tagline: string; payLine: string;
};
export const site: SiteConfig = JSON.parse(readFileSync(resolve(ROOT, "site.config.json"), "utf8"));

/* fills the %SLOT% placeholders in web/*.html from site.config.json */
export function renderTemplate(s: string) {
  return s.replaceAll("%DOMAIN%", site.domain).replaceAll("%X_URL%", site.xUrl).replaceAll("%X_HANDLE%", site.xHandle)
    .replaceAll("%GITHUB_URL%", site.githubUrl).replaceAll("%NAME%", site.name).replaceAll("%TAGLINE%", site.tagline)
    .replaceAll("%PAYLINE%", site.payLine);
}

export type FeeSplit = { team: number; buybacks: number; winnersPot: number; marketing: number };

export const config = {
  port: num("PORT", 8787),
  dbPath: resolve(ROOT, env("DB_PATH", "data/wpm.db")),
  rpcUrl: env("SOLANA_RPC_URL", "https://api.mainnet-beta.solana.com"),
  /* rpc requests per second the watcher allows itself; public mainnet throttles hard */
  rpcRps: num("RPC_RPS", 3),
  watcherIntervalMs: num("WATCHER_INTERVAL_MS", 30000),
  /* ata: token accounts only (cheapest). wallet: every transaction of every listed wallet (complete, needs a paid RPC).
     hybrid: token accounts every pass plus a full audit of every candidate wallet before a round settles or expires. */
  watchMode: (["wallet", "hybrid"].includes(env("WATCH_MODE", "hybrid")) ? env("WATCH_MODE", "hybrid") : "ata") as "ata" | "wallet" | "hybrid",
  /* soft monthly credit budget of the RPC plan. Past 85% of it the token account pass slows down, audits never stop. */
  rpcCreditBudget: num("RPC_CREDIT_BUDGET", 1_000_000),
  feedIntervalMs: num("FEED_INTERVAL_MS", 60000),
  /* how a market is picked from the graduated feed */
  feed: {
    /* only coins this fresh (3 hours) may open a new market. Tighter than the 24h keep window. */
    maxAgeMin: num("FEED_MAX_AGE_MIN", 180),
    /* a market stays only while live market cap is at least this, and only this long after graduation */
    minMcapUsd: num("FEED_MIN_MCAP_USD", 20000),
    maxKeepAgeMin: num("FEED_MAX_KEEP_AGE_MIN", 1440),
    minLiquidityUsd: num("FEED_MIN_LIQ_USD", 5000),
    // pools where market cap is a huge multiple of liquidity are almost always thin or wash traded
    maxMcapToLiq: num("FEED_MAX_MCAP_TO_LIQ", 50),
    maxOpenMarkets: num("FEED_MAX_OPEN", 12),
    /* a market whose coin trades less than this in 24h (fresh stats only, market at least 2h old) is dead and closes */
    minVolume24hUsd: num("FEED_MIN_VOL24H_USD", 5000),
    /* a full board gives a slot to a better coin by evicting the weakest market that has no bets in its round */
    evictLiqRatio: num("FEED_EVICT_LIQ_RATIO", 1.5),
    /* real-coin quality. fees are Jupiter baseAsset.fees, in SOL, a proxy for global fees paid. */
    minFeesSol: num("FEED_MIN_FEES_SOL", 4),
    /* extra requirement on top of minFeesSol: fees/mcap (USD) at least this, when the ratio can be computed */
    minFeesToMcap: num("FEED_MIN_FEES_TO_MCAP", 0.005),
    minFeesSolForRatio: num("FEED_MIN_FEES_SOL_FOR_RATIO", 0.5),
    /* reject a chart down this far from its 6h or 24h high (percent) */
    maxDrawdownPct: num("FEED_MAX_DRAWDOWN_PCT", 70),
    /* reject a market-cap (price) collapse this far in the last hour (percent) */
    maxHourDropPct: num("FEED_MAX_HOUR_DROP_PCT", 50),
    /* reject liquidity draining this far in the last hour (percent) */
    maxHourLiqDropPct: num("FEED_MAX_HOUR_LIQ_DROP_PCT", 40),
  },
  marketWindowHours: num("MARKET_WINDOW_HOURS", 24),
  /* a coin stops being a market after this many settled rounds, so slots keep turning over */
  maxRoundsPerMarket: num("MAX_ROUNDS_PER_MARKET", 8),
  /* a buy only counts when the wallet paid at least this much: 0.1 SOL (or WSOL) or 20 USDC/USDT */
  minBuy: { lamports: num("MIN_BUY_LAMPORTS", 100_000_000), stableUnits: num("MIN_BUY_STABLE_UNITS", 20_000_000) },
  /* bets placed within this many seconds before the settling buy's block time are refunded (nobody can snipe a buy they saw land) */
  betCutoffSeconds: num("BET_CUTOFF_SECONDS", 30),
  /* fee on winnings in basis points: 200 = 2% */
  feeBps: num("FEE_BPS", 200),
  feeSplitBps: {
    team: num("FEE_SPLIT_TEAM_BPS", 6000),
    buybacks: num("FEE_SPLIT_BUYBACKS_BPS", 2000),
    winnersPot: num("FEE_SPLIT_WINNERS_POT_BPS", 1000),
    marketing: num("FEE_SPLIT_MARKETING_BPS", 1000),
  } as FeeSplit,
  escrowMode: (env("ESCROW_MODE", "demo") === "token" ? "token" : "demo") as "demo" | "token",
  /* demo = virtual balances (default). real = custodial: bets are verified $WPM transfers into the pot wallet, payouts are sent from it.
     real only takes effect once WPM_MINT is set and the pot wallet key is present in the host environment (read in escrow/real.ts, never stored here) */
  bettingMode: (env("BETTING_MODE", "demo") === "real" ? "real" : "demo") as "demo" | "real",
  /* real mode safety rails, in whole $WPM: no single payout, no round pool and no 24h of payouts may exceed these */
  maxPayoutWpm: num("MAX_PAYOUT_WPM", 100_000),
  dailyPayoutCapWpm: num("DAILY_PAYOUT_CAP_WPM", 500_000),
  maxRoundPool: num("MAX_ROUND_POOL", env("BETTING_MODE", "demo") === "real" ? 50_000 : 0),
  potMinBufferWpm: num("POT_MIN_BUFFER_WPM", 0),
  sweepAddress: env("POT_SWEEP_ADDRESS", ""),
  wpmTokenProgram: env("WPM_TOKEN_PROGRAM", ""),
  wpmMint: env("WPM_MINT", ""),
  wpmDecimals: num("WPM_DECIMALS", 6),
  escrowWallet: env("ESCROW_WALLET", ""),
  demoStartBalance: num("DEMO_START_BALANCE", 1000),
  minBet: num("MIN_BET", 10),
  maxBet: num("MAX_BET", 2500),
  /* most one wallet can stake in one round, and the most of a round's pool one wallet may hold once its stake passes the floor */
  maxWalletRound: num("MAX_WALLET_PER_ROUND", 5000),
  maxWalletShare: num("MAX_WALLET_SHARE", 0.4),
  shareCapFloor: num("SHARE_CAP_FLOOR", 500),
  /* who may bet. full: not a listed wallet, not blocked, old enough, and not funded from a listed wallet within a few hops
     (checked on chain before the first bet and cached). static: only the listed wallets and the block list. off: tests only. */
  gate: {
    mode: (["static", "off"].includes(env("WALLET_GATE", "full")) ? env("WALLET_GATE", "full") : "full") as "full" | "static" | "off",
    minWalletAgeDays: num("GATE_MIN_AGE_DAYS", 7),
    hops: num("GATE_HOPS", 2),               /* funding hops walked back: wallet <- funder <- funder */
    branch: num("GATE_BRANCH", 2),           /* largest funders followed from each address */
    txPerAddress: num("GATE_TX_PER_ADDRESS", 3), /* oldest transactions read per address to find who funded it */
    hubSigs: num("GATE_HUB_SIGS", 1000),     /* an address with this many signatures on one page is an exchange or a bot, not walked further */
    minFundingLamports: num("GATE_MIN_FUNDING_LAMPORTS", 10_000_000), /* smaller transfers are dust and ignored */
    okTtlHours: num("GATE_OK_TTL_HOURS", 168),
    retryMinutes: num("GATE_RETRY_MINUTES", 60),
    maxChecksPerMinute: num("GATE_MAX_CHECKS_PER_MIN", 20),
  },
  /* winnings that are held for a person to look at before they are paid */
  review: {
    winAbove: num("REVIEW_WIN_ABOVE", 1500),       /* winnings of one bet at or above this many $WPM */
    minHistory: num("REVIEW_MIN_HISTORY", 4),      /* a wallet with at least this many settled bets ... */
    winRate: num("REVIEW_WIN_RATE", 0.8),          /* ... that won at least this share of them */
    lateSeconds: num("REVIEW_LATE_SECONDS", 300),  /* a stake of lateStake or more placed within this long before the winning buy */
    lateStake: num("REVIEW_LATE_STAKE", 500),
  },
  sessionDays: num("SESSION_DAYS", 7),
  runWatcher: env("RUN_WATCHER", "1") === "1",
  runFeed: env("RUN_FEED", "1") === "1",
};

const splitSum = Object.values(config.feeSplitBps).reduce((a, b) => a + b, 0);
if (splitSum !== 10000) throw new Error(`fee split must add up to 10000 bps, got ${splitSum}`);
