use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::{constants::*, error::WpmError, events::*, instructions::vault_transfer, math, state::*};

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = mint @ WpmError::WrongMint)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [ROUND_SEED, round.market.as_ref(), &round.number.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [VAULT_SEED, round.key().as_ref()], bump = round.vault_bump)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    /// payouts only ever go to a token account owned by the wallet that placed the bet
    #[account(mut, token::mint = mint, token::authority = owner, token::token_program = token_program)]
    pub owner_token: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, close = owner, has_one = owner, constraint = position.round == round.key() @ WpmError::WrongRound)]
    pub position: Account<'info, Position>,
    pub token_program: Interface<'info, TokenInterface>,
}

pub const OUTCOME_LOST: u8 = 0;
pub const OUTCOME_WON: u8 = 1;
pub const OUTCOME_REFUNDED: u8 = 2;

/// Pull payout. Mirrors settlePool(): winners get stake + pro-rata share of the losing pool minus the fee on
/// winnings; if nobody picked the winner every stake is refunded; late bets are refunded. Closes the Position.
pub fn handle_claim(ctx: Context<Claim>) -> Result<()> {
    let round = &mut ctx.accounts.round;
    let fee_bps = round.fee_bps;
    let pos = &ctx.accounts.position;

    let (outcome, payout, fee) = match round.status {
        RoundStatus::Open => return err!(WpmError::RoundStillOpen),
        RoundStatus::Expired | RoundStatus::Voided => (OUTCOME_REFUNDED, pos.amount, 0),
        RoundStatus::Resolved => {
            require!(Clock::get()?.unix_timestamp >= round.claims_open_at, WpmError::DisputeWindowOpen);
            require!(round.late_remaining == 0, WpmError::LateBetsPending);
            let win_pool = round.win_pool();
            if pos.late || win_pool == 0 {
                (OUTCOME_REFUNDED, pos.amount, 0)
            } else if round.winners_mask & (1u64 << pos.kol) != 0 {
                let losing = round.total_pool - win_pool;
                let (payout, fee, winnings) = math::win_payout(pos.amount, losing, win_pool, fee_bps);
                round.fees_accrued += fee;
                round.winnings_paid += winnings;
                round.win_stake_claimed += pos.amount;
                (OUTCOME_WON, payout, fee)
            } else {
                (OUTCOME_LOST, 0, 0)
            }
        }
    };

    vault_transfer(&round, &ctx.accounts.vault, &ctx.accounts.mint, ctx.accounts.owner_token.to_account_info(), ctx.accounts.token_program.key(), payout)?;
    round.positions_open -= 1;
    emit!(Claimed { round: round.key(), owner: pos.owner, position: pos.key(), payout, fee, outcome });
    Ok(())
}

#[derive(Accounts)]
pub struct CloseUserStake<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: the round this stake record belongs to. If it still exists it must not be Open; if it was closed the record is free to go.
    #[account(address = user_stake.round)]
    pub round: UncheckedAccount<'info>,
    #[account(mut, close = owner, has_one = owner, seeds = [STAKE_SEED, user_stake.round.as_ref(), owner.key().as_ref()], bump = user_stake.bump)]
    pub user_stake: Account<'info, UserStake>,
}

pub fn handle_close_user_stake(ctx: Context<CloseUserStake>) -> Result<()> {
    let ai = &ctx.accounts.round;
    if ai.owner == &crate::ID && !ai.data_is_empty() {
        let data = ai.try_borrow_data()?;
        let r = Round::try_deserialize(&mut &data[..])?;
        require!(r.status != RoundStatus::Open, WpmError::RoundStillOpen);
    }
    Ok(())
}
