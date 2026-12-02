/* Builds the static frontend into dist/ for a static host such as Netlify.
   HTML gets the site.config.json slots filled. /api/*, /img/* and /config.js stay dynamic:
   netlify.toml proxies them to the API server (npm start), which holds the ledger and runs the watcher. */
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, renderTemplate } from "../src/config.ts";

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
console.log(`dist/ ready: ${html} html, ${files} other files`);
