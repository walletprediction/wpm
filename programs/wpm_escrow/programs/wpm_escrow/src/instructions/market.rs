use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::{constants::*, error::WpmError, events::*, state::*};

#[derive(Accounts)]
#[instruction(coin_mint: Pubkey)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub resolver: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = resolver @ WpmError::NotResolver)]
    pub config: Account<'info, Config>,
    #[account(init, payer = resolver, space = 8 + Market::INIT_SPACE, seeds = [MARKET_SEED, coin_mint.as_ref()], bump)]
    pub market: Account<'info, Market>,
    pub system_program: Program<'info, System>,
}

/// `already_bought`: KOLs the watcher saw buy before the market existed. They can never be bet on.
pub fn handle_create_market(ctx: Context<CreateMarket>, coin_mint: Pubkey, already_bought: u64) -> Result<()> {
    let m = &mut ctx.accounts.market;
    m.coin_mint = coin_mint;
    m.bought_mask = already_bought & ctx.accounts.config.kol_mask();
    m.round_count = 0;
    m.round_active = false;
    m.created_at = Clock::get()?.unix_timestamp;
    m.bump = ctx.bumps.market;
    Ok(())
}

#[derive(Accounts)]
pub struct OpenRound<'info> {
    #[account(mut)]
    pub resolver: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = resolver @ WpmError::NotResolver, has_one = mint @ WpmError::WrongMint)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [MARKET_SEED, market.coin_mint.as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(init, payer = resolver, space = 8 + Round::INIT_SPACE,
        seeds = [ROUND_SEED, market.key().as_ref(), &market.round_count.to_le_bytes()], bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(init, payer = resolver, seeds = [VAULT_SEED, round.key().as_ref()], bump,
        token::mint = mint, token::authority = round, token::token_program = token_program)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

/// `extra_bought`: wallets the watcher saw buy between rounds; they join the market's exclusion set.
pub fn handle_open_round(ctx: Context<OpenRound>, extra_bought: u64) -> Result<()> {
    let config = &ctx.accounts.config;
    let market = &mut ctx.accounts.market;
    require!(!market.round_active, WpmError::RoundAlreadyOpen);
    market.bought_mask |= extra_bought & config.kol_mask();
    let eligible = config.kol_mask() & !market.bought_mask;
    require!(eligible != 0, WpmError::NoEligibleKols);

    let clock = Clock::get()?;
    let r = &mut ctx.accounts.round;
    r.market = market.key();
    r.number = market.round_count;
    r.eligible_mask = eligible;
    r.opened_at = clock.unix_timestamp;
    r.opened_slot = clock.slot;
    r.expires_at = clock.unix_timestamp + config.params.round_secs;
    r.status = RoundStatus::Open;
    r.pools = [0; 64];
    r.rent_payer = ctx.accounts.resolver.key();
    r.fee_bps = config.params.fee_bps;
    r.split_bps = config.params.split_bps;
    r.cutoff_slots = config.params.cutoff_slots;
    r.dispute_secs = config.params.dispute_secs;
    r.bump = ctx.bumps.round;
    r.vault_bump = ctx.bumps.vault;

    market.round_count += 1;
    market.round_active = true;
    emit!(RoundOpened { market: market.key(), round: r.key(), number: r.number, eligible_mask: eligible, expires_at: r.expires_at });
    Ok(())
}
