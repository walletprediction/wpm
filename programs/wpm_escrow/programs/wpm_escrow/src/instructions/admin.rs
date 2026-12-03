use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::{constants::*, error::WpmError, state::*};

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(token::mint = mint, token::token_program = token_program)]
    pub fee_team: InterfaceAccount<'info, TokenAccount>,
    #[account(token::mint = mint, token::token_program = token_program)]
    pub fee_buybacks: InterfaceAccount<'info, TokenAccount>,
    #[account(token::mint = mint, token::token_program = token_program)]
    pub fee_winners_pot: InterfaceAccount<'info, TokenAccount>,
    #[account(token::mint = mint, token::token_program = token_program)]
    pub fee_marketing: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_config(ctx: Context<InitializeConfig>, resolver: Pubkey, params: Params, kols: Vec<Pubkey>) -> Result<()> {
    require!(params.validate(), WpmError::BadParams);
    require!(kols.len() <= MAX_KOLS, WpmError::TooManyKols);
    let c = &mut ctx.accounts.config;
    c.admin = ctx.accounts.admin.key();
    c.resolver = resolver;
    c.mint = ctx.accounts.mint.key();
    c.decimals = ctx.accounts.mint.decimals;
    c.fee_team = ctx.accounts.fee_team.key();
    c.fee_buybacks = ctx.accounts.fee_buybacks.key();
    c.fee_winners_pot = ctx.accounts.fee_winners_pot.key();
    c.fee_marketing = ctx.accounts.fee_marketing.key();
    c.params = params;
    c.paused = false;
    c.kols = kols;
    c.bump = ctx.bumps.config;
    Ok(())
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ WpmError::NotAdmin)]
    pub config: Account<'info, Config>,
}

/// Params apply to new bets / new rounds. They never touch funds already in a vault.
pub fn handle_update_params(ctx: Context<AdminOnly>, params: Params, paused: bool) -> Result<()> {
    require!(params.validate(), WpmError::BadParams);
    let c = &mut ctx.accounts.config;
    c.params = params;
    c.paused = paused;
    Ok(())
}

/// Hand admin and resolver to multisigs (Squads) once they exist.
pub fn handle_set_authorities(ctx: Context<AdminOnly>, admin: Pubkey, resolver: Pubkey) -> Result<()> {
    let c = &mut ctx.accounts.config;
    c.admin = admin;
    c.resolver = resolver;
    Ok(())
}

/// Append-only, so indexes stored in rounds and positions never shift.
pub fn handle_add_kols(ctx: Context<AdminOnly>, kols: Vec<Pubkey>) -> Result<()> {
    let c = &mut ctx.accounts.config;
    require!(c.kols.len() + kols.len() <= MAX_KOLS, WpmError::TooManyKols);
    c.kols.extend(kols);
    Ok(())
}

#[derive(Accounts)]
pub struct SetFeeAccounts<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ WpmError::NotAdmin, has_one = mint @ WpmError::WrongMint)]
    pub config: Account<'info, Config>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(token::mint = mint)]
    pub fee_team: InterfaceAccount<'info, TokenAccount>,
    #[account(token::mint = mint)]
    pub fee_buybacks: InterfaceAccount<'info, TokenAccount>,
    #[account(token::mint = mint)]
    pub fee_winners_pot: InterfaceAccount<'info, TokenAccount>,
    #[account(token::mint = mint)]
    pub fee_marketing: InterfaceAccount<'info, TokenAccount>,
}

pub fn handle_set_fee_accounts(ctx: Context<SetFeeAccounts>) -> Result<()> {
    let c = &mut ctx.accounts.config;
    c.fee_team = ctx.accounts.fee_team.key();
    c.fee_buybacks = ctx.accounts.fee_buybacks.key();
    c.fee_winners_pot = ctx.accounts.fee_winners_pot.key();
    c.fee_marketing = ctx.accounts.fee_marketing.key();
    Ok(())
}

#[derive(Accounts)]
#[instruction(wallet: Pubkey)]
pub struct SetFlag<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ WpmError::NotAdmin)]
    pub config: Account<'info, Config>,
    #[account(init, payer = admin, space = 8 + Flag::INIT_SPACE, seeds = [FLAG_SEED, wallet.as_ref()], bump)]
    pub flag: Account<'info, Flag>,
    pub system_program: Program<'info, System>,
}

pub fn handle_set_flag(ctx: Context<SetFlag>, wallet: Pubkey) -> Result<()> {
    let f = &mut ctx.accounts.flag;
    f.wallet = wallet;
    f.flagged_at = Clock::get()?.unix_timestamp;
    f.bump = ctx.bumps.flag;
    Ok(())
}

#[derive(Accounts)]
pub struct ClearFlag<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ WpmError::NotAdmin)]
    pub config: Account<'info, Config>,
    #[account(mut, close = admin, seeds = [FLAG_SEED, flag.wallet.as_ref()], bump = flag.bump)]
    pub flag: Account<'info, Flag>,
}

pub fn handle_clear_flag(_ctx: Context<ClearFlag>) -> Result<()> {
    Ok(())
}
