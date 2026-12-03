use anchor_lang::prelude::*;

use crate::constants::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, PartialEq, Eq, Debug)]
pub struct Params {
    /// fee on winnings only, in bps (200 = 2%)
    pub fee_bps: u16,
    /// team, buybacks, winners pot, marketing. Must sum to 10000. Team takes the rounding remainder.
    pub split_bps: [u16; 4],
    /// all amounts in $WPM base units
    pub min_bet: u64,
    pub max_bet: u64,
    pub max_wallet_round: u64,
    /// share cap only kicks in once a wallet's stake in the round passes this floor
    pub share_cap_floor: u64,
    /// max share of a round's pool one wallet may hold (bps, 4000 = 40%)
    pub max_wallet_share_bps: u16,
    /// bets placed at slot >= buy_slot - cutoff_slots are refunded (~75 slots = 30s)
    pub cutoff_slots: u64,
    /// seconds between resolution and claims opening; admin (multisig) can void during it
    pub dispute_secs: i64,
    /// a round with no resolution can be expired (full refund) after this many seconds
    pub round_secs: i64,
}

impl Params {
    pub fn validate(&self) -> bool {
        let s: u32 = self.split_bps.iter().map(|x| *x as u32).sum();
        s == BPS as u32
            && (self.fee_bps as u64) <= 1_000
            && self.min_bet > 0
            && self.min_bet <= self.max_bet
            && self.max_bet <= self.max_wallet_round
            && (self.max_wallet_share_bps as u64) <= BPS
            && self.max_wallet_share_bps > 0
            && self.dispute_secs >= 0
            && self.round_secs > 0
    }
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    /// should be a Squads multisig vault in production
    pub admin: Pubkey,
    /// key run by the watcher's settlement signer; should also be a multisig or at least isolated
    pub resolver: Pubkey,
    pub mint: Pubkey,
    pub decimals: u8,
    /// token accounts (of `mint`) that receive the fee split
    pub fee_team: Pubkey,
    pub fee_buybacks: Pubkey,
    pub fee_winners_pot: Pubkey,
    pub fee_marketing: Pubkey,
    pub params: Params,
    pub paused: bool,
    /// listed KOL wallets, append-only so indexes never move. Index = bit in every mask.
    #[max_len(64)]
    pub kols: Vec<Pubkey>,
    pub bump: u8,
}

impl Config {
    pub fn kol_mask(&self) -> u64 {
        let n = self.kols.len();
        if n >= MAX_KOLS { u64::MAX } else { (1u64 << n) - 1 }
    }
}

/// Admin-flagged wallet that cannot bet (insiders, team, known KOL side wallets).
#[account]
#[derive(InitSpace)]
pub struct Flag {
    pub wallet: Pubkey,
    pub flagged_at: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub coin_mint: Pubkey,
    /// KOLs that already bought this coin; they are excluded from every later round
    pub bought_mask: u64,
    pub round_count: u32,
    pub round_active: bool,
    pub created_at: i64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, PartialEq, Eq, Debug)]
pub enum RoundStatus {
    Open,
    Resolved,
    Expired,
    Voided,
}

#[account]
#[derive(InitSpace)]
pub struct Round {
    pub market: Pubkey,
    pub number: u32,
    pub eligible_mask: u64,
    pub opened_at: i64,
    pub opened_slot: u64,
    pub expires_at: i64,
    pub status: RoundStatus,
    /// stake per KOL index (late bets get subtracted when voided)
    pub pools: [u64; 64],
    pub total_pool: u64,
    pub bet_count: u64,
    pub positions_open: u64,
    pub rent_payer: Pubkey,
    /// fee, split, cutoff and dispute rules frozen when the round opens; later param changes never touch it
    pub fee_bps: u16,
    pub split_bps: [u16; 4],
    pub cutoff_slots: u64,
    pub dispute_secs: i64,
    // ---- resolution / proof ----
    /// one bit, or several on a same-slot tie (all win together, like the off-chain rule)
    pub winners_mask: u64,
    pub buy_sig: [u8; 64],
    pub buy_slot: u64,
    pub buy_block_time: i64,
    pub cutoff_slot: u64,
    pub resolved_at: i64,
    pub claims_open_at: i64,
    pub first_late_index: u64,
    pub late_remaining: u64,
    // ---- accounting ----
    pub fees_accrued: u64,
    pub fees_swept: u64,
    pub winnings_paid: u64,
    pub win_stake_claimed: u64,
    pub dust_swept: bool,
    pub bump: u8,
    pub vault_bump: u8,
}

impl Round {
    pub fn win_pool(&self) -> u64 {
        let mut s: u64 = 0;
        for i in 0..MAX_KOLS {
            if self.winners_mask & (1u64 << i) != 0 {
                s = s.saturating_add(self.pools[i]);
            }
        }
        s
    }
}

/// Per wallet per round: running stake (for caps) and the counter that seeds that wallet's Position PDAs.
#[account]
#[derive(InitSpace)]
pub struct UserStake {
    pub round: Pubkey,
    pub owner: Pubkey,
    pub staked: u64,
    pub bets: u32,
    pub bump: u8,
}

/// One bet. `index` is the round-wide order the bet landed in (monotonic with slot).
#[account]
#[derive(InitSpace)]
pub struct Position {
    pub round: Pubkey,
    pub owner: Pubkey,
    pub kol: u8,
    pub amount: u64,
    pub index: u64,
    pub placed_slot: u64,
    pub placed_at: i64,
    pub late: bool,
    pub bump: u8,
}
