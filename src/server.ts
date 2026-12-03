import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve, extname, normalize } from "node:path";
import { config, site, ROOT, renderTemplate } from "./config.ts";
export { renderTemplate };
import { openDb, getMeta } from "./db.ts";
import { makeEscrow, HttpError } from "./escrow/index.ts";
import { issueNonce, verifySignIn, sessionWallet, endSession } from "./auth.ts";
import { KOLS, laneLabel } from "./kols.ts";
import { getMarket, listMarkets, marketDetail, myBets, placeBet, quoteBet, recentPaid, roundResult, fromUnits } from "./markets/service.ts";
import { Rpc } from "./watcher/rpc.ts";
import { Watcher } from "./watcher/watcher.ts";
import { ensureEligible } from "./gate/wallets.ts";
import { setMeta } from "./db.ts";
import { ingestOnce } from "./feed/ingest.ts";
import { cachedWpmPrice, cachedWpmPriceAt, getWpmPriceUsd } from "./feed/price.ts";
import { isSolanaAddress } from "./lib/base58.ts";
import { safeImageUrl } from "./lib/text.ts";

export const db = openDb(config.dbPath);
export const escrow = makeEscrow(db);
const WEB = resolve(ROOT, "web");
const IMG_CACHE = resolve(ROOT, "data/img-cache");
mkdirSync(IMG_CACHE, { recursive: true });

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".woff2": "font/woff2", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
};

export function publicConfig() {
  return {
    ...site, feeBps: config.feeBps, feePct: config.feeBps / 100, feeSplitBps: config.feeSplitBps,
    escrowMode: escrow.mode, wpmMint: config.wpmMint || null, minBet: config.minBet, maxBet: config.maxBet,
    marketWindowHours: config.marketWindowHours, demoStartBalance: config.demoStartBalance,
    betCutoffSeconds: config.betCutoffSeconds, maxWalletRound: config.maxWalletRound, maxWalletSharePct: Math.round(config.maxWalletShare * 100),
    shareCapFloor: config.shareCapFloor, minWalletAgeDays: config.gate.minWalletAgeDays, reviewAbove: config.review.winAbove, minBuySol: config.minBuy.lamports / 1e9, minBuyStable: config.minBuy.stableUnits / 1e6, maxRounds: config.maxRoundsPerMarket,
    minMcapUsd: config.feed.minMcapUsd, maxKeepAgeHours: Math.round(config.feed.maxKeepAgeMin / 60),
    wpmPriceUsd: cachedWpmPrice(), wpmPriceAt: cachedWpmPriceAt(),
  };
}

const SECURITY = { "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin", "x-frame-options": "DENY" };
/* the page loads only its own scripts, styles, fonts and images; nothing from a feed can run */
const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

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
function limit(req: IncomingMessage, max = 30, windowMs = 60_000) {
  /* x-forwarded-for is only believed behind a proxy you control (TRUST_PROXY=1); otherwise anyone could spoof it */
  const fwd = process.env.TRUST_PROXY === "1" ? (req.headers["x-forwarded-for"] as string)?.split(",")[0].trim() : "";
  const ip = fwd || req.socket.remoteAddress || "?";
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < windowMs);
  list.push(now); hits.set(ip, list);
  if (list.length > max) throw new HttpError(429, "Slow down a little.");
}

/* coin art comes from a token feed, so it is treated as hostile: raster types only, https to a public host only,
   no redirects, size capped, and served with a sandbox policy so it can never run as a page */
const IMG_HEADERS = { ...SECURITY, "content-security-policy": "default-src 'none'; sandbox" };
async function coinImage(res: ServerResponse, mint: string) {
  if (!isSolanaAddress(mint)) return send(res, 404, "not found");
  const file = resolve(IMG_CACHE, mint);
  if (existsSync(file) && statSync(file).size > 0) {
    const meta = existsSync(file + ".type") ? readFileSync(file + ".type", "utf8").trim() : "image/png";
    if (IMAGE_TYPES.has(meta)) {
      res.writeHead(200, { "content-type": meta, "cache-control": "public, max-age=86400", ...IMG_HEADERS });
      return res.end(readFileSync(file));
    }
  }
  const m = getMarket(db, mint);
  const urls = [safeImageUrl(m?.image_url), `https://dd.dexscreener.com/ds-data/tokens/solana/${mint}.png`].filter(Boolean) as string[];
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(10000), redirect: "manual", headers: { "user-agent": "wpm-img/1.0" } });
      const type = (r.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      if (!r.ok || !IMAGE_TYPES.has(type)) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 3_000_000) continue;
      writeFileSync(file, buf); writeFileSync(file + ".type", type);
      res.writeHead(200, { "content-type": type, "cache-control": "public, max-age=86400", ...IMG_HEADERS });
      return res.end(buf);
    } catch { /* try the next source */ }
  }
  /* last resort: the coin's first letter on a flat disc (the letter is escaped) */
  const ch = (m?.symbol ?? "?").replace(/[^\p{L}\p{N}]/gu, "").charAt(0).toUpperCase().replace(/[<>&"']/g, "") || "?";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#263056"/><text x="32" y="42" font-family="sans-serif" font-weight="700" font-size="28" fill="#B4C2FF" text-anchor="middle">${ch}</text></svg>`;
  res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=600", ...IMG_HEADERS });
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
  if (M === "GET" && p === "/api/kols") return send(res, 200, KOLS.map((k) => ({ ...k, lane: laneLabel(k.lane) })));
  if (M === "GET" && p === "/api/status") return send(res, 200, { feed: getMeta(db, "feed_last"), watcher: getMeta(db, "watcher_last"), rpc: "configured", watchMode: config.watchMode, escrow: escrow.mode });
  if (M === "GET" && p === "/api/markets") {
    return send(res, 200, listMarkets(db, { sort: url.searchParams.get("sort") ?? "hot", status: url.searchParams.get("status") ?? "open", q: url.searchParams.get("q") ?? "" }));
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
    return send(res, 200, placeBet(db, escrow, wallet, m[1], String(b.kol ?? ""), Number(b.amount)));
  }
  if (M === "GET" && p === "/api/me") {
    if (!wallet) return send(res, 200, { wallet: null, mode: escrow.mode });
    escrow.ensureAccount(wallet);
    return send(res, 200, { wallet, balance: fromUnits(escrow.balance(wallet)), mode: escrow.mode });
  }
  if (M === "GET" && p === "/api/me/bets") {
    if (!wallet) throw new HttpError(401, "Connect your wallet first.");
    return send(res, 200, myBets(db, wallet));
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
    if (im) return await coinImage(res, im[1]);
    return await staticFile(res, url.pathname);
  } catch (e) {
    const err = e as HttpError;
    const status = err.status ?? 500;
    if (status >= 500) console.error(e);
    send(res, status, { error: status >= 500 && !err.status ? "Something broke on our side." : err.message });
  }
});

/* background loops: graduated feed and buy watcher */
export function startLoops() {
  const rpc = new Rpc(config.rpcUrl, config.rpcRps);
  const watcher = new Watcher(db, rpc, escrow, config.watchMode);
  const feed = async () => {
    try { const r = await ingestOnce(db, escrow); if (r.added.length || r.closed.length || r.error) console.log(`[feed] ${r.source} seen ${r.seen} eligible ${r.eligible} added ${r.added.length} closed ${r.closed.length}${r.error ? " err " + r.error : ""}`); }
    catch (e) { console.error("[feed]", (e as Error).message); }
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
  if (config.runWatcher) setTimeout(watch, 3000);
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
