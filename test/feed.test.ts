import { test } from "node:test";
import assert from "node:assert/strict";
import { pickNew, saneCap } from "../src/feed/graduated.ts";
import { offFilterReason } from "../src/markets/service.ts";

const base = { symbol: "X", name: "X", image: null, launchpad: "pump.fun", pool: null, source: "test" };

test("feed keeps fresh graduated coins and drops stale, small or thin ones", () => {
  const now = Date.parse("2026-12-02T00:00:00Z");
  const list = [
    { ...base, mint: "fresh", graduatedAt: now - 10 * 60_000, mcapUsd: 90_000, liqUsd: 25_000 },
    { ...base, mint: "old", graduatedAt: now - 10 * 3600_000, mcapUsd: 90_000, liqUsd: 25_000 },
    { ...base, mint: "small", graduatedAt: now - 5 * 60_000, mcapUsd: 9_000, liqUsd: 5_000 },
    { ...base, mint: "thin", graduatedAt: now - 5 * 60_000, mcapUsd: 700_000_000, liqUsd: 2_000_000 },
    { ...base, mint: "fresh", graduatedAt: now - 10 * 60_000, mcapUsd: 90_000, liqUsd: 25_000 },
  ];
  assert.deepEqual(pickNew(list, now).map((g) => g.mint), ["fresh"]);
  assert.equal(saneCap(5_000_000, 160_000), true);
  assert.equal(saneCap(776_000_000, 2_000_000), false);
  assert.equal(saneCap(null, 1000), true);
});

test("a market stays only with at least $20k live cap and within 24 hours of graduation", () => {
  const rules = { minMcapUsd: 20_000, minLiquidityUsd: 10_000, maxMcapToLiq: 50, maxKeepAgeMin: 1440 };
  const now = Date.parse("2026-12-02T00:00:00Z");
  const row = (hours: number, mcap: number | null, liq: number | null = 15_000) => ({
    graduated_at: now - hours * 3600_000, mcap_usd: mcap, liq_usd: liq,
  });
  assert.equal(offFilterReason(row(5, 25_000), now, rules), null);
  assert.equal(offFilterReason(row(5, 20_000), now, rules), null);
  assert.equal(offFilterReason(row(5, 19_999), now, rules), "filters");
  assert.equal(offFilterReason(row(23.9, 90_000), now, rules), null);
  assert.equal(offFilterReason(row(25, 90_000), now, rules), "age");
  assert.equal(offFilterReason(row(5, 90_000, 9_000), now, rules), "filters");
  assert.equal(offFilterReason(row(5, null), now, rules), null, "no live cap yet, do not drop");
});
