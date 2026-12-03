//! Mirrors src/markets/odds.ts: floor mulDiv, fee on winnings only, team takes split remainder.
use crate::constants::BPS;

pub fn mul_div(a: u64, b: u64, c: u64) -> u64 {
    if c == 0 { return 0; }
    ((a as u128) * (b as u128) / (c as u128)) as u64
}

pub fn fee_on(winnings: u64, fee_bps: u16) -> u64 { mul_div(winnings, fee_bps as u64, BPS) }

/// (payout, fee, winnings) for a winning stake
pub fn win_payout(amount: u64, losing: u64, win_pool: u64, fee_bps: u16) -> (u64, u64, u64) {
    let winnings = mul_div(amount, losing, win_pool);
    let fee = fee_on(winnings, fee_bps);
    (amount + winnings - fee, fee, winnings)
}

/// [team, buybacks, winners_pot, marketing]
pub fn split_fee(fee: u64, split: [u16; 4]) -> [u64; 4] {
    let buybacks = mul_div(fee, split[1] as u64, BPS);
    let pot = mul_div(fee, split[2] as u64, BPS);
    let marketing = mul_div(fee, split[3] as u64, BPS);
    [fee - buybacks - pot - marketing, buybacks, pot, marketing]
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_offchain() {
        // 100 on winner, 300 losing, 2% fee: winnings 300, fee 6, payout 394
        assert_eq!(win_payout(100, 300, 100, 200), (394, 6, 300));
        assert_eq!(split_fee(6, [6000, 2000, 1000, 1000]), [5, 1, 0, 0]);
        assert_eq!(split_fee(1000, [6000, 2000, 1000, 1000]), [600, 200, 100, 100]);
    }
}
