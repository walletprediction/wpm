/* Hits the live sources once and prints what the app would do with them. Read only, no DB writes. */
import { fetchGraduated, fromJupiter, fromPumpFun, pickNew, dexStats } from "../src/feed/graduated.ts";
import { Rpc } from "../src/watcher/rpc.ts";
import { detectBuys } from "../src/watcher/parse.ts";
import { config } from "../src/config.ts";
import { KOLS } from "../src/kols.ts";

const j = await fromJupiter().catch((e) => { console.log("jupiter failed:", e.message); return []; });
const p = await fromPumpFun().catch((e) => { console.log("pump.fun failed:", e.message); return []; });
console.log(`jupiter graduated (24h): ${j.length}, pump.fun complete list: ${p.length}`);
const { coins, source } = await fetchGraduated();
const fresh = pickNew(coins);
console.log(`feed source ${source}: ${fresh.length} coins graduated in the last ${config.feed.maxAgeMin} min pass the filters`);
for (const g of fresh.slice(0, 10)) {
  console.log(`  $${g.symbol.padEnd(12)} ${g.mint}  ${g.launchpad}  graduated ${new Date(g.graduatedAt).toLocaleTimeString("en-US", { timeZone: "America/New_York" })} ET  mcap $${Math.round(g.mcapUsd ?? 0).toLocaleString()}`);
}
const stats = await dexStats(fresh.slice(0, 5).map((g) => g.mint));
console.log(`dexscreener stats for ${stats.size} of ${Math.min(5, fresh.length)}`);

const rpc = new Rpc(config.rpcUrl, config.rpcRps);
const k = KOLS.find((x) => x.handle === (process.argv[2] ?? "Cented7")) ?? KOLS[0];
const sigs = await rpc.signatures(k.wallet, { limit: 200 });
const ok = sigs.filter((s) => !s.err);
console.log(`rpc ${config.rpcUrl}: ${k.name} has ${sigs.length} recent signatures, ${ok.length} succeeded`);
let found = 0;
for (const s of ok.slice(0, 25)) {
  const tx = await rpc.transaction(s.signature);
  for (const b of detectBuys(tx, k.wallet)) { found++; console.log(`  buy ${b.mint} at ${new Date(b.blockTime).toISOString()} https://solscan.io/tx/${b.signature}`); }
}
console.log(`${found} buys among the last ${Math.min(25, ok.length)} successful txs`);
