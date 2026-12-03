import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve, extname, normalize } from "node:path";
import { config, site, ROOT, renderTemplate } from "./config.ts";
export { renderTemplate };
import { openDb, getMeta } from "./db.ts";
import { makeEscrow, HttpError } from "./escrow/index.ts";
import { RealEscrow, RpcChain, realBet, buildBetTx, processPayouts, potStatus } from "./escrow/real.ts";
import { associatedTokenAddress } from "./lib/pda.ts";
import { timingSafeEqual } from "node:crypto";
import { issueNonce, verifySignIn, sessionWallet, endSession } from "./auth.ts";
import { KOLS, KOL_BY_ID, laneLabel } from "./kols.ts";
import { getMarket, openMarkets, listMarkets, marketDetail, myBets, portfolio, placeBet, currentRound, toUnits, quoteBet, recentPaid, recentBuys, buyCounts, roundResult, fromUnits } from "./markets/service.ts";
import { Rpc } from "./watcher/rpc.ts";
import { Watcher } from "./watcher/watcher.ts";
import { ensureEligible } from "./gate/wallets.ts";
import { setMeta } from "./db.ts";
import { ingestOnce } from "./feed/ingest.ts";
import { cachedWpmPrice, cachedWpmPriceAt, getWpmPriceUsd } from "./feed/price.ts";
import { inactiveKolIds, coinFeedHint } from "./db/queries.ts";
import { isSolanaAddress } from "./lib/base58.ts";
import { safeImageUrl } from "./lib/text.ts";
import { coinImage, cachedCoinImage } from "./lib/coinimg.ts";

export const db = openDb(config.dbPath);
export const escrow = makeEscrow(db);
const real = escrow instanceof RealEscrow ? escrow : null;
/* its own client: deposit checks and payouts must never starve (or be starved by) the watcher */
const chain = real ? new RpcChain(new Rpc(config.rpcUrl, Math.max(1, Math.floor(config.rpcRps / 2)))) : null;
const WEB = resolve(ROOT, "web");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".woff2": "font/woff2", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
};

export function publicConfig() {
  const pub: Record<string, unknown> = {
    ...site, feeBps: config.feeBps, feePct: config.feeBps / 100, feeSplitBps: config.feeSplitBps,
    escrowMode: escrow.mode, wpmMint: config.wpmMint || null, minBet: config.minBet, maxBet: config.maxBet,
    marketWindowHours: config.marketWindowHours,
    betCutoffSeconds: config.betCutoffSeconds, maxWalletRound: config.maxWalletRound, maxWalletSharePct: Math.round(config.maxWalletShare * 100),
    shareCapFloor: config.shareCapFloor, minWalletAgeDays: config.gate.minWalletAgeDays, reviewAbove: config.review.winAbove, minBuySol: config.minBuy.lamports / 1e9, minBuyStable: config.minBuy.stableUnits / 1e6, maxRounds: config.maxRoundsPerMarket,
    minMcapUsd: config.feed.minMcapUsd, maxKeepAgeHours: Math.round(config.feed.maxKeepAgeMin / 60),
    wpmPriceUsd: cachedWpmPrice(), wpmPriceAt: cachedWpmPriceAt(),
  };
  if (!pub.xUrl) delete pub.xUrl;
  if (!pub.xHandle) delete pub.xHandle;
  return pub;
}

const SECURITY = { "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin", "x-frame-options": "DENY" };
/* the page loads only its own scripts, styles, fonts and images; nothing from a feed can run */
/* sha256 allows the tiny theme boot script in index.html so a saved light mode does not flash night first */
const PAGE_CSP = "default-src 'self'; script-src 'self' 'sha256-aiUdLsKqSXRWA2jKfTj/0Xf0yJFmD/qMdDBFCSg3UT4='; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const data = typeof body === "string" || body instanceof Buffer ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json", "cache-control": "no-store", ...SECURITY, ...headers });
  res.end(data);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const c of req) { size += c.length; if (size > 32_000) throw new HttpError(413, "Too large."); chunks.push(c as Buffer); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "Bad JSON."); }
}

function token(req: IncomingMessage): string | null {
  const a = req.headers.authorization;
  if (a?.startsWith("Bearer ")) return a.slice(7);
  const m = (req.headers.cookie ?? "").match(/(?:^|;\s*)wpm_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

/* wallet checks use their own rate limited client so a burst of new wallets can not starve the watcher; their credits count toward the same monthly total */
let gateClient: Rpc | null = null;
function gateRpc() {
  if (!gateClient) {
    const r = new Rpc(config.rpcUrl, Math.max(1, Math.floor(config.rpcRps / 2)));
    const call = r.call.bind(r);
    r.call = async <T>(method: string, params: unknown[]) => {
      const before = r.credits;
      try { return await call<T>(method, params); }
      finally {
        const key = "rpc_credits_" + new Date().toISOString().slice(0, 7);
        setMeta(db, key, (getMeta<number>(db, key) ?? 0) + (r.credits - before));
      }
    };
    gateClient = r;
  }
  return gateClient;
}

/* simple per-ip limiter for writes */
const hits = new Map<string, number[]>();
function limit(req: IncomingMessage, max = 30, windowMs = 60_000, key = "") {
  /* x-forwarded-for is only believed behind a proxy you control (TRUST_PROXY=1); otherwise anyone could spoof it */
  const fwd = process.env.TRUST_PROXY === "1" ? (req.headers["x-forwarded-for"] as string)?.split(",")[0].trim() : "";
  const ip = key || fwd || req.socket.remoteAddress || "?";
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < windowMs);
  list.push(now); hits.set(ip, list);
  if (list.length > max) throw new HttpError(429, "Slow down a little.");
}

/* demo: the ledger balance. real: the wallet's own $WPM token balance on chain (null when it cannot be read) */
async function balanceOf(wallet: string): Promise<number | null> {
  if (escrow.mode === "closed") return null;
  if (!real || !chain) return fromUnits(escrow.balance(wallet));
  try { const b = await chain.tokenBalance(associatedTokenAddress(wallet, real.mint, real.tokenProgram)); return b === null ? 0 : Number(b) / 10 ** real.decimals; }
  catch { return null; }
}

/* coin art: see lib/coinimg.ts for how it is fetched and kept. It is served with a sandbox policy so it can never run as a page. */
const IMG_HEADERS = { ...SECURITY, "content-security-policy": "default-src 'none'; sandbox", "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" };
async function coinImageRes(res: ServerResponse, mint: string) {
  if (!isSolanaAddress(mint)) return send(res, 404, "not found");
  const m = getMarket(db, mint);
  const hint = m ? null : coinFeedHint(db, mint);
  const img = await coinImage(mint, safeImageUrl(m?.image_url ?? hint?.image_url));
  if (img) {
    res.writeHead(200, { "content-type": img.type, "cache-control": "public, max-age=86400", ...IMG_HEADERS });
    return res.end(img.buf);
  }
  /* last resort: the coin's first letter on a flat disc (the letter is escaped) */
  const ch = (m?.symbol ?? hint?.symbol ?? "?").replace(/[^\p{L}\p{N}]/gu, "").charAt(0).toUpperCase().replace(/[<>&"']/g, "") || "?";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#263056"/><text x="32" y="42" font-family="sans-serif" font-weight="700" font-size="28" fill="#B4C2FF" text-anchor="middle">${ch}</text></svg>`;
  res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store", ...IMG_HEADERS });
  res.end(svg);
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
  const p = url.pathname.replace(/\/+$/, "");
  const wallet = sessionWallet(db, token(req));
  const M = req.method ?? "GET";
  let m: RegExpMatchArray | null;

  if (M === "GET" && p === "/api/config") { await getWpmPriceUsd(); return send(res, 200, publicConfig()); }
  if (M === "GET" && p === "/api/price") {
    const priceUsd = await getWpmPriceUsd();
    return send(res, 200, { mint: config.wpmMint || null, priceUsd, at: cachedWpmPriceAt() });
  }
  if (M === "GET" && p === "/api/kols") { const seen = buyCounts(db); const off = inactiveKolIds(db); return send(res, 200, KOLS.filter((k) => !off.has(k.id)).map((k) => ({ ...k, lane: laneLabel(k.lane), buysSeen: seen.get(k.id) ?? 0 }))); }
  if (M === "GET" && p === "/api/health") return send(res, 200, { ok: true });
  if (M === "GET" && p === "/api/status") return send(res, 200, { feed: getMeta(db, "feed_last"), watcher: getMeta(db, "watcher_last"), rpc: "configured", watchMode: config.watchMode, escrow: escrow.mode });
  if (M === "GET" && p === "/api/markets") {
    return send(res, 200, listMarkets(db, { sort: url.searchParams.get("sort") ?? "hot", status: url.searchParams.get("status") ?? "open", q: url.searchParams.get("q") ?? "" }));
  }
  if (M === "GET" && p === "/api/buys") {
    const n = Number(url.searchParams.get("limit") ?? "");
    return send(res, 200, recentBuys(db, Number.isFinite(n) && n > 0 ? n : 30));
  }
  if (M === "GET" && p === "/api/paid") return send(res, 200, recentPaid(db, 3));
  if (M === "GET" && (m = p.match(/^\/api\/markets\/([1-9A-HJ-NP-Za-km-z]{32,44})$/))) return send(res, 200, marketDetail(db, m[1], wallet));
  if (M === "GET" && (m = p.match(/^\/api\/markets\/([1-9A-HJ-NP-Za-km-z]{32,44})\/quote$/))) {
    return send(res, 200, quoteBet(db, m[1], url.searchParams.get("kol") ?? "", Number(url.searchParams.get("amount"))));
  }
  if (M === "GET" && (m = p.match(/^\/api\/markets\/([1-9A-HJ-NP-Za-km-z]{32,44})\/result$/))) {
    const n = Number(url.searchParams.get("round") ?? "");
    return send(res, 200, roundResult(db, m[1], wallet, Number.isInteger(n) && n > 0 ? n : undefined));
  }
  if (M === "POST" && (m = p.match(/^\/api\/markets\/([1-9A-HJ-NP-Za-km-z]{32,44})\/bets$/))) {
    limit(req);
    if (!wallet) throw new HttpError(401, "Connect your wallet first.");
    const b = await readBody(req);
    /* on chain wallet check first (cached), then placeBet, which only trusts the stored verdict */
    await ensureEligible(db, gateRpc(), wallet);
    if (real && chain) { limit(req, 40, 60_000, "w:" + wallet); return send(res, 200, await realBet(db, real, chain, wallet, m[1], b)); }
    return send(res, 200, placeBet(db, escrow, wallet, m[1], String(b.kol ?? ""), Number(b.amount)));
  }
  if (real && chain && M === "GET" && (m = p.match(/^\/api\/markets\/([1-9A-HJ-NP-Za-km-z]{32,44})\/bet-tx$/))) {
    limit(req, 20);
    if (!wallet) throw new HttpError(401, "Connect your wallet first.");
    const kol = url.searchParams.get("kol") ?? "", amount = Number(url.searchParams.get("amount"));
    const r = currentRound(db, m[1]);
    if (!r || !KOL_BY_ID.has(kol) || !Number.isInteger(amount) || amount < config.minBet || amount > config.maxBet) throw new HttpError(400, "Bad bet.");
    const t = await buildBetTx(real, chain, wallet, m[1], r.number, kol, toUnits(amount));
    return send(res, 200, { tx: Buffer.from(t.tx).toString("base64"), memo: t.memo, round: r.number, lastValidBlockHeight: t.lastValidBlockHeight });
  }
  if (M === "GET" && p === "/api/ops/pot") {
    limit(req, 20);
    const want = process.env.OPS_TOKEN ?? "";
    const got = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    const ok = want.length >= 24 && got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
    if (!ok || !real || !chain) throw new HttpError(404, "Not found.");
    return send(res, 200, await potStatus(db, chain, real));
  }
  if (M === "GET" && p === "/api/me") {
    if (!wallet) return send(res, 200, { wallet: null, mode: escrow.mode });
    escrow.ensureAccount(wallet);
    return send(res, 200, { wallet, balance: await balanceOf(wallet), mode: escrow.mode });
  }
  if (M === "GET" && p === "/api/me/bets") {
    if (!wallet) throw new HttpError(401, "Connect your wallet first.");
    return send(res, 200, myBets(db, wallet));
  }
  if (M === "GET" && p === "/api/me/portfolio") {
    if (!wallet) throw new HttpError(401, "Connect your wallet first.");
    escrow.ensureAccount(wallet);
    return send(res, 200, { wallet, balance: await balanceOf(wallet), mode: escrow.mode, ...portfolio(db, wallet) });
  }
  if (M === "POST" && p === "/api/auth/nonce") {
    limit(req);
    const b = await readBody(req);
    return send(res, 200, issueNonce(db, String(b.wallet ?? "")));
  }
  if (M === "POST" && p === "/api/auth/verify") {
    limit(req);
    const b = await readBody(req);
    const s = verifySignIn(db, String(b.wallet ?? ""), String(b.signature ?? ""));
    escrow.ensureAccount(s.wallet);
    const secure = (req.headers["x-forwarded-proto"] ?? "") === "https" ? "; Secure" : "";
    return send(res, 200, { wallet: s.wallet, token: s.token, balance: fromUnits(escrow.balance(s.wallet)) }, {
      "set-cookie": `wpm_session=${s.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${config.sessionDays * 86400}${secure}`,
    });
  }
  if (M === "POST" && p === "/api/auth/logout") {
    endSession(db, token(req));
    return send(res, 200, { ok: true }, { "set-cookie": "wpm_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" });
  }
  throw new HttpError(404, "Not found.");
}

async function staticFile(res: ServerResponse, path: string) {
  let rel = normalize(decodeURIComponent(path)).replace(/^(\.\.[/\\])+/, "");
  if (rel === "/" || rel === "") rel = "/index.html";
  if (rel === "/config.js") {
    await getWpmPriceUsd();
    res.writeHead(200, { "content-type": TYPES[".js"], "cache-control": "no-store" });
    return res.end(`window.WPM_CONFIG = ${JSON.stringify(publicConfig())};\n`);
  }
  const file = resolve(WEB, "." + rel);
  if (!file.startsWith(WEB) || !existsSync(file) || statSync(file).isDirectory()) {
    /* client routes fall back to the app shell */
    return await staticFile(res, "/index.html");
  }
  const ext = extname(file);
  let body: string | Buffer = readFileSync(file);
  if (ext === ".html") body = renderTemplate(body.toString("utf8"));
  res.writeHead(200, { "content-type": TYPES[ext] ?? "application/octet-stream", "cache-control": ext === ".html" ? "no-cache" : "public, max-age=3600", ...SECURITY, ...(ext === ".html" ? { "content-security-policy": PAGE_CSP } : {}) });
  res.end(body);
}

export const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    const im = url.pathname.match(/^\/img\/coin\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
    if (im) return await coinImageRes(res, im[1]);
    return await staticFile(res, url.pathname);
  } catch (e) {
    const err = e as HttpError;
    const status = err.status ?? 500;
    if (status >= 500) console.error(e);
    send(res, status, { error: status >= 500 && !err.status ? "Something broke on our side." : err.message });
  }
});

/* fetch the art of every open coin ahead of the first visitor, a few at a time */
let warming = false;
async function warmImages() {
  if (warming) return;
  warming = true;
  try { for (const m of openMarkets(db)) { if (!cachedCoinImage(m.id)) await coinImage(m.id, safeImageUrl(m.image_url)); } }
  catch { /* the endpoint tries again on demand */ }
  finally { warming = false; }
}

/* background loops: graduated feed and buy watcher */
export function startLoops() {
  const rpc = new Rpc(config.rpcUrl, config.rpcRps);
  const watcher = new Watcher(db, rpc, escrow, config.watchMode);
  const logBackfill = (s: Awaited<ReturnType<typeof watcher.backfillFeed>>, why: string) => {
    if (s.slowed) { console.log(`[backfill] ${why} skipped, monthly rpc budget is tight`); return; }
    if (s.markets || s.buysSeen || s.errors.length || why === "startup") {
      console.log(`[backfill] ${why}: ${s.markets} markets, ${s.newSigs} sigs, ${s.txFetched} tx, ${s.buysSeen} buys, ${s.rpcCalls} rpc, ${s.ms} ms${s.errors.length ? ", errors: " + s.errors.slice(0, 3).join("; ") : ""}`);
    }
  };
  const feed = async () => {
    try {
      const r = await ingestOnce(db, escrow);
      warmImages();
      if (r.added.length || r.closed.length || r.error) console.log(`[feed] ${r.source} seen ${r.seen} eligible ${r.eligible} added ${r.added.length} closed ${r.closed.length}${r.error ? " err " + r.error : ""}`);
      if (config.runWatcher && r.added.length) {
        try { logBackfill(await watcher.backfillFeed(), "new markets"); }
        catch (e) { console.error("[backfill]", (e as Error).message); }
      }
    } catch (e) { console.error("[feed]", (e as Error).message); }
    setTimeout(feed, config.feedIntervalMs);
  };
  const watch = async () => {
    try {
      const s = await watcher.cycle();
      console.log(`[watch] ${s.mode} ${s.markets} markets, ${s.accountsChecked} accounts, ${s.accountsChanged} changed, ${s.newSigs} sigs, ${s.txFetched} tx, ${s.buysSeen} buys, ${s.settled.length} settled, ${s.expired} expired, ${s.rpcCalls} rpc, ${s.throttled} throttled, ${s.ms} ms${s.errors.length ? ", errors: " + s.errors.slice(0, 3).join("; ") : ""}`);
      for (const x of s.settled) console.log(`[settle] ${x.market} round ${x.round} bought by ${x.kol} https://solscan.io/tx/${x.signature}`);
    } catch (e) { console.error("[watch]", (e as Error).message); }
    setTimeout(watch, config.watcherIntervalMs);
  };
  if (config.runFeed) feed();
  if (config.runWatcher) {
    /* listen is already up, so /api/health stays 200 while we scan chain history, then the live watcher starts */
    setTimeout(async () => {
      try { logBackfill(await watcher.backfillFeed(), "startup"); }
      catch (e) { console.error("[backfill]", (e as Error).message); }
      watch();
    }, 1000);
  }
  if (real && chain) {
    /* refuse to run real money against a mint whose decimals or token program differ from what the config says */
    chain.mintInfo(real.mint).then((mi) => {
      if (!mi || mi.owner !== real.tokenProgram || mi.decimals !== real.decimals) { console.error("[pot] WPM_MINT does not match WPM_DECIMALS / WPM_TOKEN_PROGRAM. Real betting is disabled."); process.exit(1); }
      console.log(`[pot] real betting on, pot ${real.pot.address}`);
    }).catch((e) => console.error("[pot] mint check failed:", (e as Error).message));
    const pay = async () => {
      try { await processPayouts(db, chain, real); } catch (e) { console.error("[pot]", (e as Error).message); }
      setTimeout(pay, 15_000);
    };
    setTimeout(pay, 5_000);
  }
  if (config.wpmMint) {
    getWpmPriceUsd();
    setInterval(() => { getWpmPriceUsd(); }, 30_000);
  }
  return watcher;
}

if (import.meta.main) {
  server.listen(config.port, "0.0.0.0", () => console.log(`WPM on http://0.0.0.0:${config.port}  escrow=${escrow.mode}  rpc=configured  watch=${config.watchMode}`));
  startLoops();
}
