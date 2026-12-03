use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::{constants::*, error::WpmError, events::*, state::*};

#[derive(Accounts)]
pub struct PlaceBet<'info> {
    #[account(mut)]
    pub bettor: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = mint @ WpmError::WrongMint)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [ROUND_SEED, round.market.as_ref(), &round.number.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [VAULT_SEED, round.key().as_ref()], bump = round.vault_bump)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = bettor, token::token_program = token_program)]
    pub bettor_token: InterfaceAccount<'info, TokenAccount>,
    #[account(init_if_needed, payer = bettor, space = 8 + UserStake::INIT_SPACE,
        seeds = [STAKE_SEED, round.key().as_ref(), bettor.key().as_ref()], bump)]
    pub user_stake: Box<Account<'info, UserStake>>,
    #[account(init, payer = bettor, space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, round.key().as_ref(), bettor.key().as_ref(), &user_stake.bets.to_le_bytes()], bump)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: the bettor's Flag PDA. Must not exist; if the admin flagged this wallet it does and the bet fails.
    #[account(seeds = [FLAG_SEED, bettor.key().as_ref()], bump)]
    pub flag: UncheckedAccount<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

pub fn handle_place_bet(ctx: Context<PlaceBet>, kol: u8, amount: u64) -> Result<()> {
    let config = &ctx.accounts.config;
    let p = &config.params;
    let bettor = ctx.accounts.bettor.key();
    let clock = Clock::get()?;

    require!(!config.paused, WpmError::Paused);
    // anti-insider blocklist: listed KOL wallets and admin-flagged wallets can't bet
    require!(!config.kols.iter().any(|k| *k == bettor), WpmError::BettorIsKol);
    // flagged = a Flag account owned by this program lives at the PDA. Checking owner (not lamports) means
    // nobody can grief a wallet by sending dust lamports to its flag address.
    let flagged = ctx.accounts.flag.owner == &crate::ID && !ctx.accounts.flag.data_is_empty();
    require!(!flagged, WpmError::BettorFlagged);

    let round = &mut ctx.accounts.round;
    require!(round.status == RoundStatus::Open, WpmError::RoundNotOpen);
    require!(clock.unix_timestamp < round.expires_at, WpmError::RoundExpired);
    require!((kol as usize) < MAX_KOLS && round.eligible_mask & (1u64 << kol) != 0, WpmError::KolNotEligible);

    require!(amount >= p.min_bet, WpmError::BetTooSmall);
    require!(amount <= p.max_bet, WpmError::BetTooLarge);

    let us = &mut ctx.accounts.user_stake;
    if us.owner == Pubkey::default() {
        us.round = round.key();
        us.owner = bettor;
        us.bump = ctx.bumps.user_stake;
    }
    let mine_after = us.staked.checked_add(amount).ok_or(WpmError::Overflow)?;
    let total_after = round.total_pool.checked_add(amount).ok_or(WpmError::Overflow)?;
    require!(mine_after <= p.max_wallet_round, WpmError::WalletCapExceeded);
    // same rule as service.ts: past the floor, one wallet may hold at most max_wallet_share of the pool
    if mine_after > p.share_cap_floor {
        require!(
            (mine_after as u128) * (BPS as u128) <= (total_after as u128) * (p.max_wallet_share_bps as u128),
            WpmError::WalletShareExceeded
        );
    }

    let cpi = CpiContext::new(
        ctx.accounts.token_program.key(),
        TransferChecked {
            from: ctx.accounts.bettor_token.to_account_info(),
            mint: ctx.accounts.mint.to_account_info(),
            to: ctx.accounts.vault.to_account_info(),
            authority: ctx.accounts.bettor.to_account_info(),
        },
    );
    token_interface::transfer_checked(cpi, amount, ctx.accounts.mint.decimals)?;

    let pos = &mut ctx.accounts.position;
    pos.round = round.key();
    pos.owner = bettor;
    pos.kol = kol;
    pos.amount = amount;
    pos.index = round.bet_count;
    pos.placed_slot = clock.slot;
    pos.placed_at = clock.unix_timestamp;
    pos.late = false;
    pos.bump = ctx.bumps.position;

    us.staked = mine_after;
    us.bets += 1;
    round.pools[kol as usize] += amount;
    round.total_pool = total_after;
    round.bet_count += 1;
    round.positions_open += 1;

    emit!(BetPlaced { round: round.key(), owner: bettor, kol, amount, index: pos.index, slot: clock.slot });
    Ok(())
}
