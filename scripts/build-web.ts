/* Builds the static frontend into dist/ for a static host such as Netlify.
   HTML gets the site.config.json slots filled. Until the API server is live, this write also
   emits a static /config.js (defaults only, no env secrets, no price) and /offline.json so
   /api/* does not fall through to the app shell. */
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

/* public defaults only: never read .env here, so a local build cannot leak RPC keys or a mint. */
const pub = {
  ...site,
  feeBps: 200, feePct: 2,
  feeSplitBps: { team: 6000, buybacks: 2000, winnersPot: 1000, marketing: 1000 },
  escrowMode: "demo", wpmMint: null, minBet: 10, maxBet: 2500, marketWindowHours: 24,
  demoStartBalance: 1000, betCutoffSeconds: 30, maxWalletRound: 5000, maxWalletSharePct: 40,
  shareCapFloor: 500, minWalletAgeDays: 7, reviewAbove: 1500, minBuySol: 0.1, minBuyStable: 20,
  maxRounds: 8, minMcapUsd: 20000, maxKeepAgeHours: 24, wpmPriceUsd: null, wpmPriceAt: null,
};
writeFileSync(join(OUT, "config.js"), `window.WPM_CONFIG = ${JSON.stringify(pub)};\n`);
writeFileSync(join(OUT, "offline.json"), "{\n  \"offline\": true\n}\n");
writeFileSync(join(OUT, "_redirects"), "/api/*    /offline.json    200\n/*        /index.html      200\n");
writeFileSync(join(OUT, "_headers"), "/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n  X-Frame-Options: DENY\n");
console.log(`dist/ ready: ${html} html, ${files} other files, config.js, offline.json`);
