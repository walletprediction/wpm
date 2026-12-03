use anchor_lang::prelude::*;

#[event]
pub struct RoundOpened { pub market: Pubkey, pub round: Pubkey, pub number: u32, pub eligible_mask: u64, pub expires_at: i64 }
#[event]
pub struct BetPlaced { pub round: Pubkey, pub owner: Pubkey, pub kol: u8, pub amount: u64, pub index: u64, pub slot: u64 }
#[event]
pub struct RoundResolved {
    pub market: Pubkey, pub round: Pubkey, pub number: u32, pub winners_mask: u64,
    /// the KOL buy tx; anyone can look it up on Solscan and check slot, signer, mint and size
    pub buy_sig: [u8; 64], pub buy_slot: u64, pub buy_block_time: i64,
    pub cutoff_slot: u64, pub first_late_index: u64, pub claims_open_at: i64,
}
#[event]
pub struct LateBetVoided { pub round: Pubkey, pub position: Pubkey, pub amount: u64 }
#[event]
pub struct RoundDisputed { pub round: Pubkey, pub winners_mask: u64 }
#[event]
pub struct RoundExpiredEv { pub round: Pubkey }
#[event]
pub struct Claimed { pub round: Pubkey, pub owner: Pubkey, pub position: Pubkey, pub payout: u64, pub fee: u64, pub outcome: u8 }
#[event]
pub struct FeesSwept { pub round: Pubkey, pub team: u64, pub buybacks: u64, pub winners_pot: u64, pub marketing: u64, pub dust: u64 }
