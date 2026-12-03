//! WPM escrow: rolling pari-mutuel rounds per graduated coin. Bettors stake $WPM on which listed KOL wallet
//! buys the coin next. A trusted resolver (multisig) posts the buy proof; the program holds every stake in a
//! per-round vault PDA and pays out by fixed rules. There is no admin withdraw path.
pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod math;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("ELfxZMajArqyXa5Za84KMesMK4u6cJ5gBraZe5q6JrD9");

#[program]
pub mod wpm_escrow {
    use super::*;

    pub fn initialize_config(ctx: Context<InitializeConfig>, resolver: Pubkey, params: Params, kols: Vec<Pubkey>) -> Result<()> {
        instructions::admin::handle_initialize_config(ctx, resolver, params, kols)
    }
    pub fn update_params(ctx: Context<AdminOnly>, params: Params, paused: bool) -> Result<()> {
        instructions::admin::handle_update_params(ctx, params, paused)
    }
    pub fn set_authorities(ctx: Context<AdminOnly>, admin: Pubkey, resolver: Pubkey) -> Result<()> {
        instructions::admin::handle_set_authorities(ctx, admin, resolver)
    }
    pub fn add_kols(ctx: Context<AdminOnly>, kols: Vec<Pubkey>) -> Result<()> {
        instructions::admin::handle_add_kols(ctx, kols)
    }
    pub fn set_fee_accounts(ctx: Context<SetFeeAccounts>) -> Result<()> {
        instructions::admin::handle_set_fee_accounts(ctx)
    }
    pub fn set_flag(ctx: Context<SetFlag>, wallet: Pubkey) -> Result<()> {
        instructions::admin::handle_set_flag(ctx, wallet)
    }
    pub fn clear_flag(ctx: Context<ClearFlag>) -> Result<()> {
        instructions::admin::handle_clear_flag(ctx)
    }
    pub fn create_market(ctx: Context<CreateMarket>, coin_mint: Pubkey, already_bought: u64) -> Result<()> {
        instructions::market::handle_create_market(ctx, coin_mint, already_bought)
    }
    pub fn open_round(ctx: Context<OpenRound>, extra_bought: u64) -> Result<()> {
        instructions::market::handle_open_round(ctx, extra_bought)
    }
    pub fn place_bet(ctx: Context<PlaceBet>, kol: u8, amount: u64) -> Result<()> {
        instructions::bet::handle_place_bet(ctx, kol, amount)
    }
    pub fn resolve_round<'info>(
        ctx: Context<'info, ResolveRound<'info>>,
        winners_mask: u64,
        buy_sig: [u8; 64],
        buy_slot: u64,
        buy_block_time: i64,
        first_late_index: u64,
    ) -> Result<()> {
        instructions::resolve::handle_resolve_round(ctx, winners_mask, buy_sig, buy_slot, buy_block_time, first_late_index)
    }
    pub fn void_late_bet(ctx: Context<VoidLateBet>) -> Result<()> {
        instructions::resolve::handle_void_late_bet(ctx)
    }
    pub fn dispute_round(ctx: Context<DisputeRound>) -> Result<()> {
        instructions::resolve::handle_dispute_round(ctx)
    }
    pub fn expire_round(ctx: Context<ExpireRound>) -> Result<()> {
        instructions::resolve::handle_expire_round(ctx)
    }
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        instructions::claim::handle_claim(ctx)
    }
    pub fn close_user_stake(ctx: Context<CloseUserStake>) -> Result<()> {
        instructions::claim::handle_close_user_stake(ctx)
    }
    pub fn sweep_fees(ctx: Context<SweepFees>) -> Result<()> {
        instructions::fees::handle_sweep_fees(ctx)
    }
    pub fn close_round(ctx: Context<CloseRound>) -> Result<()> {
        instructions::fees::handle_close_round(ctx)
    }
}
