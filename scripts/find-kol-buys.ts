/*
  Looks for real KOL buys of recently graduated coins, read only.
  For every (listed wallet, coin) pair it derives the token account, checks which exist,
  then reads those accounts' history and runs the same detectBuys() the watcher uses.
  Usage: node scripts/find-kol-buys.ts [--save]   (--save writes test/fixtures/kol_*.json)
*/
import { writeFileSync } from "node:fs";
import { fromJupiter, fromPumpFun } from "../src/feed/graduated.ts";
import { Rpc } from "../src/watcher/rpc.ts";
import { detectBuys } from "../src/watcher/parse.ts";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "../src/lib/pda.ts";
import { config } from "../src/config.ts";
import { KOLS } from "../src/kols.ts";

const save = process.argv.includes("--save");
const rpc = new Rpc(config.rpcUrl, config.rpcRps);
const coins = [...await fromJupiter().catch(() => []), ...await fromPumpFun().catch(() => [])];
const uniq = [...new Map(coins.map((c) => [c.mint, c])).values()];
console.log(`${uniq.length} graduated coins to check against ${KOLS.length} wallets`);

const progs = new Map<string, string>();
for (let i = 0; i < uniq.length; i += 100) {
  const chunk = uniq.slice(i, i + 100);
  const r = await rpc.multipleAccounts(chunk.map((c) => c.mint));
  r.value.forEach((a, j) => { if (a) progs.set(chunk[j].mint, a.owner === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM); });
}
const pairs = uniq.flatMap((c) => KOLS.map((k) => ({ c, k, ata: associatedTokenAddress(k.wallet, c.mint, progs.get(c.mint) ?? TOKEN_PROGRAM) })));
const found: typeof pairs = [];
for (let i = 0; i < pairs.length; i += 100) {
  const chunk = pairs.slice(i, i + 100);
  const r = await rpc.multipleAccounts(chunk.map((p) => p.ata));
  r.value.forEach((a, j) => { if (a) found.push(chunk[j]); });
}
console.log(`${found.length} token accounts exist: ${found.map((p) => `${p.k.name}/$${p.c.symbol}`).join(", ") || "none"}`);
let buys = 0;
for (const p of found) {
  const sigs = (await rpc.signatures(p.ata, { limit: 50 })).filter((s) => !s.err).reverse();
  for (const s of sigs) {
    const tx = await rpc.transaction(s.signature);
    for (const b of detectBuys(tx, p.k.wallet)) {
      if (b.mint !== p.c.mint) continue;
      buys++;
      const after = Math.round((b.blockTime - p.c.graduatedAt) / 1000);
      console.log(`BUY ${p.k.name} bought $${p.c.symbol} ${after >= 0 ? after + "s after" : -after + "s before"} graduation  https://solscan.io/tx/${b.signature}`);
      if (save) writeFileSync(new URL(`../test/fixtures/kol_${p.k.handle}_${p.c.symbol.replace(/\W/g, "")}.json`, import.meta.url),
        JSON.stringify({ note: "Real mainnet KOL buy found by scripts/find-kol-buys.ts", wallet: p.k.wallet, handle: p.k.handle, mint: p.c.mint, symbol: p.c.symbol, graduatedAt: p.c.graduatedAt, signature: b.signature, tx }));
    }
  }
}
console.log(`${buys} KOL buys found`);
