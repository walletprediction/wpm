use anchor_lang::prelude::*;

#[error_code]
pub enum WpmError {
    #[msg("Only the admin can do this")]
    NotAdmin,
    #[msg("Only the resolver can do this")]
    NotResolver,
    #[msg("Betting is paused")]
    Paused,
    #[msg("Invalid parameters")]
    BadParams,
    #[msg("Fee split must add up to 10000 bps")]
    BadFeeSplit,
    #[msg("Too many KOL wallets (max 64)")]
    TooManyKols,
    #[msg("Wrong mint")]
    WrongMint,
    #[msg("Wrong fee account")]
    WrongFeeAccount,
    #[msg("This market already has an open round")]
    RoundAlreadyOpen,
    #[msg("Every listed wallet has already bought this coin")]
    NoEligibleKols,
    #[msg("Round is not open")]
    RoundNotOpen,
    #[msg("Round has expired")]
    RoundExpired,
    #[msg("Round has not expired yet")]
    RoundNotExpired,
    #[msg("That KOL already bought this coin or is not listed; pick one that has not")]
    KolNotEligible,
    #[msg("KOL wallets cannot bet")]
    BettorIsKol,
    #[msg("This wallet is flagged and cannot bet")]
    BettorFlagged,
    #[msg("Bet is below the minimum")]
    BetTooSmall,
    #[msg("Bet is above the maximum")]
    BetTooLarge,
    #[msg("Per-wallet cap for this round reached")]
    WalletCapExceeded,
    #[msg("One wallet cannot hold more than the max share of a round's pool")]
    WalletShareExceeded,
    #[msg("Winners must be eligible KOLs and at least one")]
    BadWinners,
    #[msg("Buy slot is in the future or before the round opened")]
    BadBuySlot,
    #[msg("Late-bet boundary proof is wrong")]
    BadLateBoundary,
    #[msg("Round is not resolved")]
    NotResolved,
    #[msg("Position is not late")]
    NotLate,
    #[msg("Position already voided")]
    AlreadyVoided,
    #[msg("Dispute window still open")]
    DisputeWindowOpen,
    #[msg("Dispute window is over")]
    DisputeWindowClosed,
    #[msg("Late bets still need to be voided before claims open")]
    LateBetsPending,
    #[msg("Position belongs to another round")]
    WrongRound,
    #[msg("Round still has open positions")]
    PositionsOpen,
    #[msg("Fees or dust not swept yet")]
    FeesPending,
    #[msg("Round must not be open")]
    RoundStillOpen,
    #[msg("Math overflow")]
    Overflow,
}
