/*
  Pari-mutuel math. All amounts are integers in base units.
  A winner gets their stake back plus a share of the losing pool in proportion to their stake.
  The fee is taken from winnings only (the share of the losing pool), never from the stake.
*/
import type { FeeSplit } from "../config.ts";

export type Pools = Record<string, number>;

export function totalPool(p: Pools): number {
  return Object.values(p).reduce((a, b) => a + b, 0);
}

/* each outcome's pool divided by the total pool, as a 0..1 share */
export function shares(p: Pools): Record<string, number> {
  const t = totalPool(p);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(p)) out[k] = t > 0 ? v / t : 0;
  return out;
}

const big = (n: number) => BigInt(Math.trunc(n));
const mulDiv = (a: number, b: number, c: number) => Number((big(a) * big(b)) / big(c));

export function feeOn(winnings: number, feeBps: number): number {
  return mulDiv(winnings, feeBps, 10000);
}

/* what a new bet would return if the pick wins and nothing else changes */
export function quote(p: Pools, pick: string, stake: number, feeBps: number) {
  const t = totalPool(p) + stake;
  const w = (p[pick] ?? 0) + stake;
  const losing = t - w;
  const winnings = w > 0 ? mulDiv(stake, losing, w) : 0;
  const fee = feeOn(winnings, feeBps);
  return { stake, winnings, fee, net: winnings - fee, payout: stake + winnings - fee, share: t > 0 ? w / t : 0 };
}

export type BetIn = { id: number; kol: string; amount: number };
export type BetOut = { id: number; status: "won" | "lost" | "refunded"; payout: number; fee: number };

/* winner is one wallet, or several when listed wallets bought in the same slot: then bettors on any of them win together,
   each in proportion to their stake over everything staked on the winning wallets */
export function settlePool(bets: BetIn[], winner: string | string[], feeBps: number) {
  const win = new Set(Array.isArray(winner) ? winner : [winner]);
  const total = bets.reduce((a, b) => a + b.amount, 0);
  const winPool = bets.filter((b) => win.has(b.kol)).reduce((a, b) => a + b.amount, 0);
  if (winPool === 0) {
    /* nobody called it: every stake goes back, no fee */
    return { results: bets.map((b) => ({ id: b.id, status: "refunded" as const, payout: b.amount, fee: 0 })), fee: 0, dust: 0, total, winPool, refundedAll: true };
  }
  const losing = total - winPool;
  let paidWinnings = 0, fee = 0;
  const results: BetOut[] = bets.map((b) => {
    if (!win.has(b.kol)) return { id: b.id, status: "lost", payout: 0, fee: 0 };
    const winnings = mulDiv(b.amount, losing, winPool);
    const f = feeOn(winnings, feeBps);
    paidWinnings += winnings; fee += f;
    return { id: b.id, status: "won", payout: b.amount + winnings - f, fee: f };
  });
  /* rounding leftovers from the floor division; they go to the winners pot */
  const dust = losing - paidWinnings;
  return { results, fee, dust, total, winPool, refundedAll: false };
}

export function splitFee(fee: number, split: FeeSplit) {
  const buybacks = mulDiv(fee, split.buybacks, 10000);
  const winnersPot = mulDiv(fee, split.winnersPot, 10000);
  const marketing = mulDiv(fee, split.marketing, 10000);
  const team = fee - buybacks - winnersPot - marketing; /* remainder goes to the team */
  return { team, buybacks, winnersPot, marketing };
}
