import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT } from "./config.ts";

export type Kol = { id: string; name: string; handle: string; lane: "pump" | "fomo"; wallet: string; pfp: string };

export const KOLS: Kol[] = JSON.parse(readFileSync(resolve(ROOT, "data/kols.json"), "utf8")).kols;
export const KOL_BY_ID = new Map(KOLS.map((k) => [k.id, k]));
export const KOL_BY_WALLET = new Map(KOLS.map((k) => [k.wallet, k]));
export const laneLabel = (l: string) => (l === "pump" ? "pump.fun" : "FOMO");
