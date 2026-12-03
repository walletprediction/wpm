use anchor_lang::prelude::*;

use crate::{constants::*, error::WpmError, events::*, state::*};

#[derive(Accounts)]
pub struct ResolveRound<'info> {
    pub resolver: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = resolver @ WpmError::NotResolver)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.coin_mint.as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(mut, has_one = market, seeds = [ROUND_SEED, market.key().as_ref(), &round.number.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
}

fn load_position<'info>(ai: &'info AccountInfo<'info>, round: &Pubkey, index: u64) -> Result<Account<'info, Position>> {
    let p: Account<'info, Position> = Account::try_from(ai)?; // checks owner == this program and discriminator
    require_keys_eq!(p.round, *round, WpmError::BadLateBoundary);
    require!(p.index == index, WpmError::BadLateBoundary);
    Ok(p)
}

/// Settle the round on the earliest listed-wallet buy.
///
/// The program cannot read past transactions, so the resolver attests to the buy. What it posts is stored
/// and emitted so anyone can check it on Solscan: `buy_sig`, `buy_slot`, `buy_block_time`.
/// `winners_mask` has one bit, or several when listed wallets bought in the same slot (all win together).
///
/// Sniping: bets at slot >= buy_slot - cutoff_slots are refunded. Bet indexes are monotonic in slot, so
/// late bets are a suffix starting at `first_late_index`. The resolver proves the boundary by passing the
/// Position at first_late_index (late) and at first_late_index - 1 (not late) in remaining_accounts.
pub fn handle_resolve_round<'info>(
    ctx: Context<'info, ResolveRound<'info>>,
    winners_mask: u64,
    buy_sig: [u8; 64],
    buy_slot: u64,
    buy_block_time: i64,
    first_late_index: u64,
) -> Result<()> {
    let clock = Clock::get()?;
    let round_key = ctx.accounts.round.key();
    let round = &mut ctx.accounts.round;

    require!(round.status == RoundStatus::Open, WpmError::RoundNotOpen); // single resolution only
    require!(winners_mask != 0 && winners_mask & !round.eligible_mask == 0, WpmError::BadWinners);
    require!(buy_slot >= round.opened_slot && buy_slot <= clock.slot, WpmError::BadBuySlot);
    require!(first_late_index <= round.bet_count, WpmError::BadLateBoundary);

    let cutoff_slot = buy_slot.saturating_sub(round.cutoff_slots);
    let mut ra = ctx.remaining_accounts.iter();
    if first_late_index < round.bet_count {
        let ai = ra.next().ok_or(WpmError::BadLateBoundary)?;
        let p = load_position(ai, &round_key, first_late_index)?;
        require!(p.placed_slot >= cutoff_slot, WpmError::BadLateBoundary);
    }
    if first_late_index > 0 {
        let ai = ra.next().ok_or(WpmError::BadLateBoundary)?;
        let p = load_position(ai, &round_key, first_late_index - 1)?;
        require!(p.placed_slot < cutoff_slot, WpmError::BadLateBoundary);
    }

    round.status = RoundStatus::Resolved;
    round.winners_mask = winners_mask;
    round.buy_sig = buy_sig;
    round.buy_slot = buy_slot;
    round.buy_block_time = buy_block_time;
    round.cutoff_slot = cutoff_slot;
    round.resolved_at = clock.unix_timestamp;
    round.claims_open_at = clock.unix_timestamp + round.dispute_secs;
    round.first_late_index = first_late_index;
    round.late_remaining = round.bet_count - first_late_index;

    let market = &mut ctx.accounts.market;
    market.bought_mask |= winners_mask;
    market.round_active = false;

    emit!(RoundResolved {
        market: market.key(), round: round_key, number: round.number, winners_mask, buy_sig, buy_slot, buy_block_time,
        cutoff_slot, first_late_index, claims_open_at: round.claims_open_at,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct VoidLateBet<'info> {
    #[account(mut, seeds = [ROUND_SEED, round.market.as_ref(), &round.number.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, constraint = position.round == round.key() @ WpmError::WrongRound)]
    pub position: Account<'info, Position>,
}

/// Permissionless crank: anyone can mark a bet in the late suffix as refundable. Claims stay closed
/// until every late bet is voided, so pools are final before anyone is paid.
pub fn handle_void_late_bet(ctx: Context<VoidLateBet>) -> Result<()> {
    let round = &mut ctx.accounts.round;
    let pos = &mut ctx.accounts.position;
    require!(round.status == RoundStatus::Resolved, WpmError::NotResolved);
    require!(pos.index >= round.first_late_index, WpmError::NotLate);
    require!(!pos.late, WpmError::AlreadyVoided);
    pos.late = true;
    round.pools[pos.kol as usize] -= pos.amount;
    round.total_pool -= pos.amount;
    round.late_remaining -= 1;
    emit!(LateBetVoided { round: round.key(), position: pos.key(), amount: pos.amount });
    Ok(())
}

#[derive(Accounts)]
pub struct DisputeRound<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ WpmError::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.coin_mint.as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(mut, has_one = market, seeds = [ROUND_SEED, market.key().as_ref(), &round.number.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
}

/// Admin (multisig) voids a bad resolution during the dispute window. Every bet is refunded in full.
/// Funds can only go back to bettors; there is no admin withdraw.
pub fn handle_dispute_round(ctx: Context<DisputeRound>) -> Result<()> {
    let round = &mut ctx.accounts.round;
    require!(round.status == RoundStatus::Resolved, WpmError::NotResolved);
    require!(Clock::get()?.unix_timestamp < round.claims_open_at, WpmError::DisputeWindowClosed);
    round.status = RoundStatus::Voided;
    ctx.accounts.market.bought_mask &= !round.winners_mask;
    emit!(RoundDisputed { round: round.key(), winners_mask: round.winners_mask });
    Ok(())
}

#[derive(Accounts)]
pub struct ExpireRound<'info> {
    #[account(mut, seeds = [MARKET_SEED, market.coin_mint.as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(mut, has_one = market, seeds = [ROUND_SEED, market.key().as_ref(), &round.number.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
}

/// Permissionless: no listed wallet bought before expiry (24h by default), so every bet is refunded.
pub fn handle_expire_round(ctx: Context<ExpireRound>) -> Result<()> {
    let round = &mut ctx.accounts.round;
    require!(round.status == RoundStatus::Open, WpmError::RoundNotOpen);
    require!(Clock::get()?.unix_timestamp >= round.expires_at, WpmError::RoundNotExpired);
    round.status = RoundStatus::Expired;
    ctx.accounts.market.round_active = false;
    emit!(RoundExpiredEv { round: round.key() });
    Ok(())
}
