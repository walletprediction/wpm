use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, CloseAccount, Mint, TokenAccount, TokenInterface};

use crate::{constants::*, error::WpmError, events::*, instructions::vault_transfer, math, state::*};

#[derive(Accounts)]
pub struct SweepFees<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = mint @ WpmError::WrongMint,
        has_one = fee_team @ WpmError::WrongFeeAccount, has_one = fee_buybacks @ WpmError::WrongFeeAccount,
        has_one = fee_winners_pot @ WpmError::WrongFeeAccount, has_one = fee_marketing @ WpmError::WrongFeeAccount)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [ROUND_SEED, round.market.as_ref(), &round.number.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [VAULT_SEED, round.key().as_ref()], bump = round.vault_bump)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub fee_team: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub fee_buybacks: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub fee_winners_pot: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub fee_marketing: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

/// Permissionless. Sends accrued fees to the four fixed fee accounts (60/20/10/10, team takes the remainder).
/// Once every winning stake has claimed, the floor-division dust goes to the winners pot, same as round_fees.
pub fn handle_sweep_fees(ctx: Context<SweepFees>) -> Result<()> {
    let round = &mut ctx.accounts.round;
    let split = round.split_bps;
    require!(round.status == RoundStatus::Resolved, WpmError::NotResolved);

    let fee = round.fees_accrued - round.fees_swept;
    let parts = math::split_fee(fee, split);
    let mut dust = 0u64;
    let win_pool = round.win_pool();
    if !round.dust_swept && round.late_remaining == 0 && win_pool > 0 && round.win_stake_claimed == win_pool {
        dust = (round.total_pool - win_pool) - round.winnings_paid;
        round.dust_swept = true;
    }
    round.fees_swept = round.fees_accrued;

    let rkey = round.key();
    let tp = ctx.accounts.token_program.key();
    let a = &ctx.accounts;
    let round = &a.round;
    vault_transfer(&round, &a.vault, &a.mint, a.fee_team.to_account_info(), tp, parts[0])?;
    vault_transfer(&round, &a.vault, &a.mint, a.fee_buybacks.to_account_info(), tp, parts[1])?;
    vault_transfer(&round, &a.vault, &a.mint, a.fee_winners_pot.to_account_info(), tp, parts[2] + dust)?;
    vault_transfer(&round, &a.vault, &a.mint, a.fee_marketing.to_account_info(), tp, parts[3])?;
    emit!(FeesSwept { round: rkey, team: parts[0], buybacks: parts[1], winners_pot: parts[2], marketing: parts[3], dust });
    Ok(())
}

#[derive(Accounts)]
pub struct CloseRound<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = mint @ WpmError::WrongMint,
        has_one = fee_winners_pot @ WpmError::WrongFeeAccount)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, close = rent_payer, has_one = rent_payer,
        seeds = [ROUND_SEED, round.market.as_ref(), &round.number.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [VAULT_SEED, round.key().as_ref()], bump = round.vault_bump)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    /// CHECK: receives the rent of the round and vault; pinned to round.rent_payer
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
    #[account(mut)]
    pub fee_winners_pot: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

/// Permissionless once every position is closed and fees are swept. Anything left in the vault at that
/// point can only be stray tokens someone sent in; it goes to the winners pot, never to an admin.
pub fn handle_close_round(ctx: Context<CloseRound>) -> Result<()> {
    let round = &ctx.accounts.round;
    require!(round.status != RoundStatus::Open, WpmError::RoundStillOpen);
    require!(round.positions_open == 0, WpmError::PositionsOpen);
    if round.status == RoundStatus::Resolved {
        require!(round.fees_swept == round.fees_accrued, WpmError::FeesPending);
        require!(round.dust_swept || round.win_pool() == 0, WpmError::FeesPending);
    }
    let a = &ctx.accounts;
    let tp = a.token_program.key();
    let left = a.vault.amount;
    vault_transfer(round, &a.vault, &a.mint, a.fee_winners_pot.to_account_info(), tp, left)?;

    let number = round.number.to_le_bytes();
    let bump = [round.bump];
    let seeds: &[&[u8]] = &[ROUND_SEED, round.market.as_ref(), &number, &bump];
    let signer: &[&[&[u8]]] = &[seeds];
    token_interface::close_account(CpiContext::new_with_signer(
        tp,
        CloseAccount { account: a.vault.to_account_info(), destination: a.rent_payer.to_account_info(), authority: round.to_account_info() },
        signer,
    ))
}
