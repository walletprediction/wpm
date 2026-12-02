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
  watcherIntervalMs: num("WATCHER_INTERVAL_MS", 10000),
  watchMode: (env("WATCH_MODE", "ata") === "wallet" ? "wallet" : "ata") as "ata" | "wallet",
  feedIntervalMs: num("FEED_INTERVAL_MS", 60000),
  /* how a market is picked from the graduated feed */
  feed: {
    maxAgeMin: num("FEED_MAX_AGE_MIN", 180),
    minMcapUsd: num("FEED_MIN_MCAP_USD", 40000),
    minLiquidityUsd: num("FEED_MIN_LIQ_USD", 10000),
    // pools where market cap is a huge multiple of liquidity are almost always thin or wash traded
    maxMcapToLiq: num("FEED_MAX_MCAP_TO_LIQ", 50),
    maxOpenMarkets: num("FEED_MAX_OPEN", 24),
  },
  marketWindowHours: num("MARKET_WINDOW_HOURS", 24),
  /* fee on winnings in basis points: 200 = 2% */
  feeBps: num("FEE_BPS", 200),
  feeSplitBps: {
    team: num("FEE_SPLIT_TEAM_BPS", 6000),
    buybacks: num("FEE_SPLIT_BUYBACKS_BPS", 2000),
    winnersPot: num("FEE_SPLIT_WINNERS_POT_BPS", 1000),
    marketing: num("FEE_SPLIT_MARKETING_BPS", 1000),
  } as FeeSplit,
  escrowMode: env("ESCROW_MODE", "demo") as "demo" | "token",
  wpmMint: env("WPM_MINT", ""),
  wpmDecimals: num("WPM_DECIMALS", 6),
  escrowWallet: env("ESCROW_WALLET", ""),
  demoStartBalance: num("DEMO_START_BALANCE", 1000),
  minBet: num("MIN_BET", 10),
  maxBet: num("MAX_BET", 100000),
  sessionDays: num("SESSION_DAYS", 7),
  runWatcher: env("RUN_WATCHER", "1") === "1",
  runFeed: env("RUN_FEED", "1") === "1",
};

const splitSum = Object.values(config.feeSplitBps).reduce((a, b) => a + b, 0);
if (splitSum !== 10000) throw new Error(`fee split must add up to 10000 bps, got ${splitSum}`);
