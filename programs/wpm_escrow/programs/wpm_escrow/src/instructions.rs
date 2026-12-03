pub mod admin;
pub mod bet;
pub mod claim;
pub mod fees;
pub mod market;
pub mod resolve;

pub use admin::*;
pub use bet::*;
pub use claim::*;
pub use fees::*;
pub use market::*;
pub use resolve::*;

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TransferChecked};

use crate::{constants::*, state::Round};

/// Move tokens out of a round vault. The round PDA is the vault authority; there is no other signer.
pub fn vault_transfer<'info>(
    round: &Account<'info, Round>,
    vault: &InterfaceAccount<'info, TokenAccount>,
    mint: &InterfaceAccount<'info, Mint>,
    to: AccountInfo<'info>,
    token_program: Pubkey,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let number = round.number.to_le_bytes();
    let bump = [round.bump];
    let seeds: &[&[u8]] = &[ROUND_SEED, round.market.as_ref(), &number, &bump];
    let signer: &[&[&[u8]]] = &[seeds];
    let cpi = CpiContext::new_with_signer(
        token_program,
        TransferChecked {
            from: vault.to_account_info(),
            mint: mint.to_account_info(),
            to,
            authority: round.to_account_info(),
        },
        signer,
    );
    token_interface::transfer_checked(cpi, amount, mint.decimals)
}
