use anchor_lang::prelude::*;

#[constant]
pub const CONFIG_SEED: &[u8] = b"config";
#[constant]
pub const MARKET_SEED: &[u8] = b"market";
#[constant]
pub const ROUND_SEED: &[u8] = b"round";
#[constant]
pub const VAULT_SEED: &[u8] = b"vault";
#[constant]
pub const POSITION_SEED: &[u8] = b"pos";
#[constant]
pub const STAKE_SEED: &[u8] = b"stake";
#[constant]
pub const FLAG_SEED: &[u8] = b"flag";

/// Bitmaps are u64, so at most 64 listed KOL wallets (34 today).
pub const MAX_KOLS: usize = 64;
pub const BPS: u64 = 10_000;
