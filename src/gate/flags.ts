/*
  Payout review. When a round settles, each winning bet is looked at before its payout is released. A bet that
  trips a flag is not paid out and not refunded: it becomes 'held', a payout_holds row records why, and a person
  releases or rejects it with scripts/review-holds.ts. Nothing here is visible to the bettor beyond the word
  "Under review". Losers and refunds are never held.
*/
import type { DB } from "../db.ts";
import * as q from "../db/queries.ts";
import { config } from "../config.ts";

export type WinCtx = { roundId: number; kol: string; buyTime: number };
type Bet = { id: number; wallet: string; kol: string; amount: number; placed_at: number };

/* the reason to hold this winning bet, or null. `payout` includes the stake. */
export function holdReason(db: DB, b: Bet, payout: number, ctx: WinCtx, winnersOfRound: Bet[]): string | null {
  const u = 10 ** config.wpmDecimals, r = config.review;
  if ((payout - b.amount) / u >= r.winAbove) return `winnings of ${Math.round((payout - b.amount) / u)} in one bet`;
  if (b.amount / u >= r.lateStake && ctx.buyTime - b.placed_at <= r.lateSeconds * 1000) return `${Math.round(b.amount / u)} staked ${Math.round((ctx.buyTime - b.placed_at) / 1000)}s before the buy`;
  const h = db.prepare("select count(*) n, coalesce(sum(case when status = 'won' then 1 else 0 end), 0) w from bets where wallet = ? and status in ('won', 'lost', 'held') and round_id != ?").get(b.wallet, ctx.roundId) as { n: number; w: number };
  if (h.n >= r.minHistory && h.w / h.n >= r.winRate) return `won ${h.w} of ${h.n} earlier bets`;
  /* two or more winning wallets that share a funder */
  const mine = funderSet(db, b.wallet);
  if (mine.size) {
    for (const o of winnersOfRound) {
      if (o.wallet === b.wallet) continue;
      const theirs = funderSet(db, o.wallet);
      for (const f of mine) if (theirs.has(f)) return "shares a funding source with another winning wallet";
    }
  }
  return null;
}

function funderSet(db: DB, wallet: string): Set<string> {
  const c = q.getWalletCheck(db, wallet);
  try { return new Set(((JSON.parse(c?.funders ?? "[]") as { address: string }[]) ?? []).map((f) => f.address)); } catch { return new Set(); }
}
