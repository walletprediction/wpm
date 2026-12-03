# wpm_escrow (Solana / Anchor)

On-chain escrow for WPM rounds. **Localnet only. Not audited. Never deployed.**

Rolling pari-mutuel rounds per graduated coin: bettors stake $WPM on which of the listed KOL wallets
(34 today, max 64) buys the coin next. Rules mirror `src/markets/odds.ts`, `src/markets/service.ts`
and `src/config.ts` (fee 2% on winnings only, split team/buybacks/winners pot/marketing 60/20/10/10 with
team taking the rounding remainder, floor-division dust to the winners pot, same-slot buys all win,
nobody on the winner = full refund, wallets that already bought are excluded from later rounds).

## Layout
```
programs/wpm_escrow/            Anchor workspace root (Anchor.toml, Cargo.toml, package.json)
  programs/wpm_escrow/src/
    lib.rs                      instruction entry points
    state.rs                    Config, Params, Flag, Market, Round, UserStake, Position
    math.rs                     mulDiv / fee / split (mirrors odds.ts) + unit test
    events.rs  error.rs  constants.rs
    instructions/{admin,market,bet,resolve,claim,fees}.rs
  tests/wpm_escrow.ts           localnet tests (anchor test --validator legacy)
```

## Accounts (PDAs)
| account | seeds | what |
|---|---|---|
| Config | `config` | admin, resolver, $WPM mint + decimals, 4 fee token accounts, Params, paused, KOL list (append-only) |
| Flag | `flag, wallet` | admin-flagged wallet that may not bet |
| Market | `market, coin_mint` | bought_mask (KOLs that already bought), round_count, round_active |
| Round | `round, market, number(u32 le)` | eligible_mask, pools[64], totals, status, buy proof, cutoff, dispute window, fee accounting |
| Vault | `vault, round` | SPL token account (Token or Token-2022) owned by the Round PDA |
| UserStake | `stake, round, wallet` | wallet's stake in the round (caps) + its bet counter |
| Position | `pos, round, wallet, n(u32 le)` | one bet: kol, amount, round-wide index, slot, late flag |

## Instructions
- `initialize_config(resolver, params, kols)` admin signs; sets mint, fee accounts, params. KOLs beyond ~10 go in via `add_kols` (tx size limit).
- `update_params(params, paused)`, `set_authorities(admin, resolver)`, `add_kols`, `set_fee_accounts`, `set_flag(wallet)`, `clear_flag` admin only.
- `create_market(coin_mint, already_bought)` resolver; `open_round(extra_bought)` resolver, eligible = listed & !bought, creates vault, expiry = now + round_secs (24h).
- `place_bet(kol, amount)` bettor: not paused, round open & not expired, KOL eligible, bettor is not a listed KOL and not flagged, min/max bet, per-wallet round cap, max pool share past the floor; transfers into the vault; writes Position.
- `resolve_round(winners_mask, buy_sig, buy_slot, buy_block_time, first_late_index)` resolver, once. Stores + emits the proof. Late-bet boundary proven with the two neighbouring Positions in remaining_accounts. Starts the dispute window.
- `void_late_bet` permissionless crank for each bet in the late suffix. Claims stay closed until all are voided.
- `dispute_round` admin, only inside the dispute window: round becomes Voided, everyone refunded, winners un-marked as bought.
- `expire_round` permissionless after expiry with no resolution: full refund.
- `claim` bettor pulls: win (stake + pro-rata winnings - fee), refund (late / nobody on winner / expired / voided) or lost; closes the Position (rent back).
- `sweep_fees` permissionless: fee split to the 4 fixed accounts; dust to winners pot once all winning stake has claimed.
- `close_round` permissionless once positions are closed and fees swept: stray tokens to winners pot, vault + round rent back to the resolver that paid it. `close_user_stake` bettor gets UserStake rent back.

Fee, split, cutoff and dispute window are frozen into each Round when it opens, so `update_params` never changes the rules of a round that already has bets.

There is **no admin withdraw**. Tokens leave a vault only to the bettor who placed the bet, or to the 4 fee accounts fixed in Config.

## Loophole protections
On-chain: min/max bet; per-wallet round cap; max pool share once past the floor (whales); KOL wallets and flagged wallets can't bet; can't bet on KOLs that already bought; no bets after resolution or expiry; sniping cutoff (bets at slot >= buy_slot - cutoff_slots refunded, boundary checked against real Position accounts); single resolution; same-slot tie = all winners (mask); dispute window before claims; no double claim (Position closes).

Off-chain (watcher, judged before the resolver signs): dust buys (MIN_BUY 0.1 SOL / 20 USDC), real swap vs plain token transfer, the buy being in a finalized slot, which KOL bought first, catching buys between rounds (passed as `extra_bought`). A Solana program cannot read other or past transactions, so these can't be enforced in-program. The proof (`buy_sig`, `buy_slot`, `buy_block_time`) is stored and emitted so anyone can check it on Solscan.

**Trust model:** resolution is an attestation by the resolver key. Make it a Squads multisig (or an isolated signer with a multisig admin that can dispute), keep the dispute window long enough for a human to look (hours, not the 3 s used in tests), and publish every buy tx.

## Dev setup
```
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh        # Rust (stable)
sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)"         # Agave/Solana CLI
cargo install --git https://github.com/solana-foundation/anchor avm --force
avm install latest && avm use latest                                  # Anchor 1.2.2 at time of writing
solana-keygen new                                                     # local dev wallet only
npm install
anchor build
anchor test --validator legacy        # spins up solana-test-validator, deploys to localnet, runs tests
```
Anchor 1.x defaults to the Surfpool validator; `--validator legacy` uses `solana-test-validator`.

## Devnet and mainnet authority (planned)
Devnet: keypairs live in `/workspace/pipeline/sites/wpm/devnet-keys/` (outside the repo, gitignored, test money only). Backend: `ESCROW_MODE=devnet`, `ESCROW_PROGRAM_ID`, `WPM_MINT` (test mint), `DEVNET_RPC_URL` (public devnet). Live default stays `demo`.

Mainnet: after Sam sends 3 public wallet addresses, create a Squads v4 multisig (threshold 2 of 3) and
1. `solana program deploy ... --upgrade-authority <deployer>` then `solana program set-upgrade-authority <PROGRAM_ID> --new-upgrade-authority <SQUADS_VAULT_PDA>` (or Squads' program-upgrade flow),
2. `set_authorities(admin = SQUADS_VAULT_PDA, resolver = isolated signer or a second Squads)` signed by the current admin,
3. verify with `solana program show` and a Config read, then retire the deployer key.
Mainnet needs a fresh program keypair, a real audit, and a dispute window of hours (not 3 s).
