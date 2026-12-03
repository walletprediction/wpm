# Wallet Prediction Market

**you think wallets run this market? bet on them.**

[walletpredictionmarket.com](https://walletpredictionmarket.com) and [@WalletPredict](https://x.com/WalletPredict)

Every time a Solana launchpad coin graduates, WPM opens a market: who buys it next? The market runs in rounds. In each round you put $WPM on one of the listed KOL main wallets that has not bought the coin yet. When any listed wallet buys, read straight from the chain, the round settles and the transaction is linked on Solscan as proof. If you called that buy, you get paid. A new round opens right away without the wallets that already bought, so you can bet on who buys after that.

$WPM is a token and these markets are a game. Nothing here is financial advice and nothing is guaranteed.

## What runs today

| Part | State |
| --- | --- |
| Graduated coin feed | Live. Jupiter `pools/gems` graduated list, pump.fun as fallback, DexScreener for market cap and liquidity. |
| Buy watcher | Live on mainnet. Finalized data only. Works on the public RPC in ATA mode. |
| Settlement with on-chain proof | Live. Stores the winning transaction signature, slot and block time. |
| Markets API, odds, pari-mutuel ledger, fees | Live, SQLite. |
| Wallet sign-in (Phantom, Solflare) | Live. Signed message, no transaction, httpOnly session cookie. |
| Betting balance | **Demo.** Virtual $WPM, every wallet starts with 1,000. |
| Real $WPM escrow | **Stub.** `TokenEscrow` in `src/escrow/index.ts`, every missing step marked `TODO(WPM_MINT)`. |

## Rules the code enforces

Only graduated coins get a market. A market opens when the coin shows up in the feed and lists the active wallets of the `kols` table (seeded from `data/kols.json`).

A buy counts when the transaction succeeded, the wallet's balance of the coin went up, the wallet paid for it in SOL, WSOL, USDC or USDT, and the payment was at least 0.1 SOL (or 20 USDC/USDT). Transfers, airdrops and dust buys do not count.

Each coin runs in rounds. The earliest buy by a listed wallet that had not bought yet settles the round. If several listed wallets bought in the same slot, they all win and their bettors split the pool, because the order inside a slot cannot be proven from public data. The watcher only settles from finalized slots. Bettors on the winner split the pool, the 2% fee comes off winnings only, bets on other wallets lose. If nobody picked the winner, every stake in the round is refunded.

Bets placed in the last 30 seconds before the settling buy's block time, or after it, are refunded, and so is a bet on a wallet that had already bought. A bet is 10 to 2,500 $WPM, one wallet can stake 5,000 in a round, and past 500 it cannot hold more than 40% of the pool.

The next round opens immediately on the same coin, and wallets that already bought are greyed out as Already in. A buy that landed between rounds only marks that wallet as in.

If no listed wallet buys within 24 hours of a round opening, that round is refunded and the market closes. A market also closes when all wallets have bought, after 8 rounds, when the coin stops trading (under 5,000 USD volume in 24 hours), when its live market cap falls below $20,000, or when it is more than 24 hours past graduation. New markets only open for coins graduated in the last 3 hours. A full board (`FEED_MAX_OPEN`, 12) gives a slot to a clearly stronger coin by closing the weakest idle market, never one with bets in its round.

Settling twice is impossible: `settleRound` does nothing for a round that is no longer open, and the database refuses a second open round per market and a second payout or refund per bet. A settlement runs in one `BEGIN IMMEDIATE` transaction that rolls back whole.

### Who can bet, and payout review

`src/gate/wallets.ts`. A listed wallet can never bet, and neither can a wallet on the block list. Before its first bet a wallet needs a first transaction at least 7 days old and must not be funded from a listed wallet within 2 hops (the funding graph is read backwards from the wallet's oldest transactions; exchange and bot addresses with a full page of signatures are not followed; dust under 0.01 SOL is ignored). The verdict is cached in `wallet_checks`; `placeBet` only reads that stored verdict, so nothing can be accepted that the gate did not clear, and a failed check fails closed. Limits: a funding route through an exchange or through more hops than `GATE_HOPS` is not visible.

`src/gate/flags.ts`. A winning bet is held instead of paid when it trips a flag: winnings of 1,500 $WPM or more in one bet, a stake of 500 or more placed within 5 minutes of the buy, a wallet that won at least 80% of 4 or more earlier bets, or two winning wallets that share a funding source. A held bet is neither paid nor refunded and shows as Under review. A person decides with `node scripts/review-holds.ts` (list, show, release, reject, block, kol on or off). Release pays it in full. Reject refunds the stake, forfeits the winnings into the round's winners pot and blocks the wallet. There is no HTTP route for any of this. All thresholds are in `.env.example`.

## Run it

Needs Node 24.2 or newer (native TypeScript and `node:sqlite`, no runtime dependencies).

```sh
npm install          # dev tools only: typescript, @types/node
cp .env.example .env
npm test             # odds, fee math, parser on real mainnet transactions, settlement, sign in
npm start            # http://localhost:8787 serves the site, the API, the feed and the watcher
```

Other scripts:

```sh
npm run live-check   # one feed pass and one watcher pass against mainnet, prints what it saw
npm run seed:demo    # demo bets on open markets so the grid is not empty
npm run replay       # rebuilds a past market from mainnet and lets the real watcher settle it
npm run worker       # feed and watcher without the web server
npm run build:web    # static frontend into dist/ for Netlify
python3 scripts/shots.py http://localhost:8787   # Playwright screenshots into shots/ plus a style check
```

## Layout

```
src/
  server.ts            http server, API routes, coin image proxy, background loops
  config.ts            env and site.config.json
  db.ts                opens the database, runs migrations
  db/migrations.ts     versioned migrations (PRAGMA user_version), backup before a migration runs
  db/queries.ts        typed row types and every query the watcher, API and gate use
  gate/                wallet eligibility check and payout review flags
  auth.ts              sign in with a Solana message signature
  markets/odds.ts      pari-mutuel odds, payouts, fee and fee split
  markets/service.ts   markets, bets, settlement, refunds
  escrow/index.ts      demo escrow and the token escrow stub
  feed/                graduated coin feed and ingest
  watcher/             RPC client, buy parser, watcher (ata, wallet and hybrid modes)
  lib/                 base58, PDA and associated token account derivation
web/                   frontend (plain HTML, CSS and JS, no build step needed)
data/kols.json         the listed wallets
site.config.json       name, domain, X handle, GitHub link, tagline
test/                  node:test suites and real mainnet transaction fixtures
```

## API

```
GET  /api/markets?sort=hot|new|closing&status=open|settled|all&q=
GET  /api/markets/:id                 detail, odds for every listed wallet, history, activity, your bets
GET  /api/markets/:id/quote?kol=&amount=
POST /api/markets/:id/bets            { kol, amount }   signed in
GET  /api/markets/:id/result          winner, proof signature, Solscan link
GET  /api/me, /api/me/bets, /api/me/portfolio   signed in
POST /api/auth/nonce, /api/auth/verify, /api/auth/logout
GET  /api/kols, /api/paid, /api/config, /api/status
```

## How the watcher stays cheap

Listed wallets receive thousands of spam transactions an hour. Measured on mainnet, the listed wallets produce about 3,400 successful transactions an hour, so reading every transaction (`WATCH_MODE=wallet`) costs 2.4 million Helius credits a month or more and does not fit the free plan (1 million credits a month, 10 requests a second, 1 credit per call of every method used here).

The default is `WATCH_MODE=hybrid`:

1. Every pass (30 seconds) derives each wallet's token account for every open coin and checks them all with `getMultipleAccounts` (100 per call), plus one `getSlot`. For 12 markets that is 5 credits a pass, about 432,000 a month. Only accounts that changed get their transactions read.
2. Before a round settles or runs out its 24 hours, every wallet that is not yet in is audited: the signature history of its token account is read from a stored cursor. This finds a buy even when the token account was closed again within one pass, which plain `ata` mode would miss. An audit costs about one credit per listed wallet per settled round (around 20,000 a month). If an audit fails, the round does not settle that pass, and a round past its deadline is audited first so a missed buy settles instead of refunding.
3. A credit governor counts every attempt (including retries after 429) in the `rpc_credits_YYYY-MM` meta key. Past 85% of `RPC_CREDIT_BUDGET` the cheap pass only runs every 5 minutes; audits never slow down. Wallet checks for bettors (up to about 28 credits for a new wallet, cached for 7 days) count toward the same total.

Expected total on the free plan: roughly 450,000 to 500,000 credits a month with 12 markets (24 markets would be about 780,000). `/api/status` shows `monthCredits` and `slowed`. The RPC URL is never printed or returned; the status shows only `configured`.

## Database

SQLite file, opened by `src/db.ts`. `src/db/migrations.ts` holds numbered migrations; `PRAGMA user_version` is the number of the last one applied. Each migration runs in its own transaction with the version bump, and before the first pending migration touches a database that has data, the file is copied with `VACUUM INTO` to `<file>.bak-v<from>-<timestamp>`. Old databases (before rounds, before guards) are converted in place and keep every row.

| Version | Adds |
| --- | --- |
| 1 | baseline: markets, rounds, bets, ledger, users, sessions, fees, watcher tables; converts pre rounds databases |
| 2 | double settlement guards (unique open round per market, one ledger entry per bet), same slot winners, buy size columns, audit cursor |
| 3 | `kols`, `settlements`, views `coins` and `round_history`, nullable on chain link columns, backfill of earlier settlements |
| 4 | `wallet_checks`, `wallet_blocks`, `payout_holds` |

Main tables: `markets` (the coin; the `coins` view exposes it as mint, symbol, name, image, launchpad, pool, status), `kols` (id, handle, name, wallet, pfp, lane, `active`; `data/kols.json` is only a seed, new wallets in the file appear, the `active` flag stays as set and an inactive wallet is not watched, shown as pickable or settled), `rounds`, `bets`, `market_buyers`, `settlements` (round, winning KOL(s), buy signature, slot, block time, Solscan link, pool, winnings, fee, `payout_tx_sig`, `resolve_tx_sig`, `settled_at`; `round_history` joins them for the history views), `seen_buys` and `ata_watch` (the watcher's chain reads), `ledger` and `users` (demo escrow).

`src/db/queries.ts` is the typed query layer used by the watcher (seen buys, token account state, cursors, kols), the service and the API (markets, rounds, bets, settlements, history, holds). Business rules stay in `markets/service.ts`.

### How it connects to the escrow program

While `ESCROW_MODE=demo` the on chain columns stay null: `rounds.round_pda`, `rounds.vault_address`, `rounds.resolve_tx_sig`, `bets.position_address`, `bets.deposit_tx_sig`, `bets.claim_tx_sig`, `settlements.payout_tx_sig`, `settlements.resolve_tx_sig`. With the Anchor program (`programs/wpm_escrow`) the flow is: the watcher settles a round exactly as now and writes the `settlements` row (the buy signature and slot are the proof); the signer process then calls the program's resolve instruction for `rounds.round_pda` and records it with `setRoundOnchain`, each winning bet's claim is recorded with `setBetOnchain`, and a deposit's signature is stored in `bets.deposit_tx_sig` when the bet is accepted. The database never decides who gets paid on chain; it records what the program did.

## Deploy

Netlify serves static files and short functions. It cannot hold the SQLite ledger or run the watcher loop, so the app runs as two pieces.

**API and watcher:** one always-on Node 24 process (a small VPS, Fly.io or Railway) running `npm start` with a persistent disk for `data/`. Put it behind https, for example `api.walletpredictionmarket.com`. Set `SOLANA_RPC_URL` to a paid key.

**Frontend:** Netlify, building from this repo. Until the API server is live, `/api/*` is not proxied and the page shows an empty board. Once the API is up, point the `/api/*` and `/img/*` redirects in `netlify.toml` at that host so cookies stay first-party. Point `walletpredictionmarket.com` at Netlify.

The simpler alternative is skipping Netlify and pointing the domain at the API server, which already serves the site.

The source is at https://github.com/walletprediction/wpm. Before launch: delete `data/wpm.db` (it holds demo bets and a replayed market) and decide on `ESCROW_MODE`.

## Going from demo to real $WPM

Set `WPM_MINT`, `WPM_DECIMALS` and `ESCROW_WALLET`, then finish `TokenEscrow`: verify each bet as a `transferChecked` of $WPM into the escrow wallet with a memo naming the market and pick, and pay winners from a separate signer that is never on the web server. Until then keep `ESCROW_MODE=demo`.

## Credits

Fonts are Cabinet Grotesk and General Sans from Fontshare (ITF Free Font License). KOL profile pictures belong to their owners.

## License

MIT
