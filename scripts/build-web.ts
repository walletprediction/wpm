/* Builds the static frontend into dist/ for a static host such as Netlify.
   HTML gets the site.config.json slots filled. Until the API server is live, this write also
   emits a static /config.js (defaults only, no env secrets, no price), /kols.js (public KOL
   list so the hero watching panel still paints), and /offline.json so /api/* does not fall
   through to the app shell. Asset filenames are written lowercase so a case-sensitive CDN
   serves the fonts and pictures the CSS asks for. */
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, renderTemplate, site } from "../src/config.ts";

const WEB = resolve(ROOT, "web");
const OUT = resolve(ROOT, "dist");
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

let html = 0, files = 0;
function walk(dir: string) {
  for (const name of readdirSync(dir)) {
    const src = join(dir, name);
    const dst = join(OUT, src.slice(WEB.length));
    if (statSync(src).isDirectory()) { mkdirSync(dst, { recursive: true }); walk(src); continue; }
    if (name.endsWith(".html")) {
      const out = renderTemplate(readFileSync(src, "utf8"));
      const left = out.match(/%[A-Z_]+%/g);
      if (left) throw new Error(`${name}: unfilled slots ${[...new Set(left)].join(", ")}`);
      writeFileSync(dst, out); html++;
    } else { cpSync(src, dst); files++; }
  }
}
walk(WEB);

/* lowercase font and pfp files, and rewrite references, so Netlify's case-sensitive CDN finds them */
function lowerTree(dir: string) {
  for (const name of readdirSync(dir)) {
    const src = join(dir, name);
    if (statSync(src).isDirectory()) { lowerTree(src); continue; }
    const low = name.toLowerCase();
    if (low !== name) renameSync(src, join(dir, low));
  }
}
lowerTree(join(OUT, "fonts"));
lowerTree(join(OUT, "pfps"));

function rewriteAssets(s: string) {
  return s
    .replaceAll("fonts/GeneralSans-Regular.woff2", "fonts/generalsans-regular.woff2")
    .replaceAll("fonts/GeneralSans-Medium.woff2", "fonts/generalsans-medium.woff2")
    .replaceAll("fonts/GeneralSans-Semibold.woff2", "fonts/generalsans-semibold.woff2")
    .replaceAll("fonts/CabinetGrotesk-Extrabold.woff2", "fonts/cabinetgrotesk-extrabold.woff2")
    .replace(/pfps\/([A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp|svg))/g, (_m, f: string) => "pfps/" + f.toLowerCase());
}
writeFileSync(join(OUT, "styles.css"), rewriteAssets(readFileSync(join(OUT, "styles.css"), "utf8")));
let index = rewriteAssets(readFileSync(join(OUT, "index.html"), "utf8"));
if (!index.includes("/kols.js")) {
  index = index.replace('<script src="/config.js"></script>', '<script src="/config.js"></script>\n<script src="/kols.js"></script>');
}
writeFileSync(join(OUT, "index.html"), index);

const kolsFile = JSON.parse(readFileSync(resolve(ROOT, "data/kols.json"), "utf8")) as { kols: { id: string; name: string; handle: string; lane: string; pfp: string }[] };
const publicKols = kolsFile.kols.map((k) => ({
  id: k.id, name: k.name, handle: k.handle, lane: k.lane,
  pfp: k.pfp.replace(/pfps\/[^"']+$/, (p) => p.split("/")[0] + "/" + p.split("/")[1].toLowerCase()),
}));
writeFileSync(join(OUT, "kols.js"), `window.WPM_KOLS = ${JSON.stringify(publicKols)};\n`);

/* public defaults only: never read .env here, so a local build cannot leak RPC keys or a mint. */
const pub = {
  ...site,
  feeBps: 200, feePct: 2,
  feeSplitBps: { team: 6000, buybacks: 2000, winnersPot: 1000, marketing: 1000 },
  escrowMode: "closed", wpmMint: null, minBet: 10, maxBet: 2500, marketWindowHours: 24,
  betCutoffSeconds: 30, maxWalletRound: 5000, maxWalletSharePct: 40,
  shareCapFloor: 500, minWalletAgeDays: 7, reviewAbove: 1500, minBuySol: 0.1, minBuyStable: 20,
  maxRounds: 8, minMcapUsd: 20000, maxKeepAgeHours: 24, wpmPriceUsd: null, wpmPriceAt: null,
};
if (!pub.xUrl) delete (pub as { xUrl?: string }).xUrl;
if (!pub.xHandle) delete (pub as { xHandle?: string }).xHandle;
/* the live config (mode, mint, price) comes from the API at page load so a flip never needs a frontend rebuild; the defaults above are the fallback */
writeFileSync(join(OUT, "config.js"), `window.WPM_CONFIG = ${JSON.stringify(pub)};
try { var x = new XMLHttpRequest(); x.open("GET", "/api/config", false); x.send(); if (x.status === 200) window.WPM_CONFIG = JSON.parse(x.responseText); } catch (e) {}
`);
writeFileSync(join(OUT, "offline.json"), "{\n  \"offline\": true\n}\n");
writeFileSync(join(OUT, "_redirects"), [
  "/api/*    https://wpm-otna.onrender.com/api/:splat    200",
  "/img/*    https://wpm-otna.onrender.com/img/:splat    200",
  "/*        /index.html      200",
  "",
].join("\n"));
writeFileSync(join(OUT, "_headers"), [
  "/*",
  "  X-Content-Type-Options: nosniff",
  "  Referrer-Policy: strict-origin-when-cross-origin",
  "  X-Frame-Options: DENY",
  "",
].join("\n"));
console.log(`dist/ ready: ${html} html, ${files} other files, config.js, kols.js, offline.json`);
