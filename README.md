# Wallet Prediction Market

**you think wallets run this market? bet on them.**

[walletpredictionmarket.com](https://walletpredictionmarket.com) and [@WalletPredict](https://x.com/WalletPredict)

Every time a Solana launchpad coin graduates, WPM opens a market: who buys it next? The market runs in rounds. In each round you put $WPM on one of 34 listed KOL main wallets that has not bought the coin yet. When any listed wallet buys, read straight from the chain, the round settles and the transaction is linked on Solscan as proof. If you called that buy, you get paid. A new round opens right away without the wallets that already bought, so you can bet on who buys after that.

$WPM is a meme coin and these markets are a game. Nothing here is financial advice and nothing is guaranteed.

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

Only graduated coins get a market. A market opens when the coin shows up in the feed and lists all 34 wallets from `data/kols.json`.

A buy counts when the transaction succeeded, the wallet's balance of the coin went up, and the wallet paid for it in SOL, WSOL, USDC or USDT. Transfers and airdrops do not count.

Each coin runs in rounds. The earliest buy by a listed wallet that had not bought yet settles the round, ordered by slot and then by position in the block. The watcher only settles from finalized slots. Bettors on that wallet split the pool, the 2% fee comes off winnings only. Bets on other wallets lose. If nobody picked the winner, every stake in the round is refunded. A bet placed at or after the settling buy's block time is refunded.

The next round opens immediately on the same coin, and wallets that already bought are greyed out as Already in. A buy that landed between rounds (before anyone could have bet) only marks that wallet as in.

If no listed wallet buys within 24 hours of a round opening, that round is refunded and the market closes. A market also closes when all 34 wallets have bought, or when the coin falls out of the feed filters (market cap, liquidity) so the live round is refunded.

## Security model

No AI, chat or free text input exists anywhere in the money path. Settlement, payouts, refunds and fees are plain code driven by finalized on-chain data. User and feed text (coin names and tickers, image URLs, sign-in messages) is treated as untrusted: sanitised on the way in (`src/lib/text.ts`), escaped in the UI, never put into SQL (every query is parameterised, a test audits that), and never able to change config. The only write routes are `POST /api/bets` and the sign-in routes. There is no admin or treasury endpoint, so no request can move funds. A payout can only be credited to the wallet that placed the bet. Pages ship with a strict CSP, and `X-Forwarded-For` is only trusted when `TRUST_PROXY=1`.

Bets placed at or after the winning buy's block time are refunded. If nobody picked the winner, or no listed wallet buys within 24 hours, every stake is refunded.

The fee is 2% of winnings only, never of the stake. It is split 60% team, 20% $WPM buybacks, 10% winners pot, 10% marketing (all configurable, see `.env.example`). Amounts are integer base units with 6 decimals; rounding dust goes to the winners pot.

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
  db.ts                SQLite schema
  auth.ts              sign in with a Solana message signature
  markets/odds.ts      pari-mutuel odds, payouts, fee and fee split
  markets/service.ts   markets, bets, settlement, refunds
  escrow/index.ts      demo escrow and the token escrow stub
  feed/                graduated coin feed and ingest
  watcher/             RPC client, buy parser, watcher (ata and wallet modes)
  lib/                 base58, PDA and associated token account derivation
web/                   frontend (plain HTML, CSS and JS, no build step needed)
data/kols.json         the 34 listed wallets
site.config.json       name, domain, X handle, GitHub link, tagline
test/                  node:test suites and real mainnet transaction fixtures
```

## API

```
GET  /api/markets?sort=hot|new|closing&status=open|settled|all&q=
GET  /api/markets/:id                 detail, odds for all 34 wallets, history, activity, your bets
GET  /api/markets/:id/quote?kol=&amount=
POST /api/markets/:id/bets            { kol, amount }   signed in
GET  /api/markets/:id/result          winner, proof signature, Solscan link
GET  /api/me, /api/me/bets            signed in
POST /api/auth/nonce, /api/auth/verify, /api/auth/logout
GET  /api/kols, /api/paid, /api/config, /api/status
```

## How the watcher stays cheap

Listed wallets receive thousands of spam transactions an hour, so reading every signature does not scale on a free RPC. In the default `ata` mode the watcher derives each wallet's associated token account for every open coin, checks all of them with `getMultipleAccounts` (100 per call), and only reads transactions for accounts that changed. That is 3 or 4 RPC calls per 10 second pass for 34 wallets and 10 markets.

Known gaps in `ata` mode: a buy and a full sell that closes the token account inside one pass, and buys routed into a non-standard token account. `WATCH_MODE=wallet` closes both by reading every wallet transaction; use it with a paid RPC.

## Deploy

Netlify serves static files and short functions. It cannot hold the SQLite ledger or run the watcher loop, so the app runs as two pieces.

**API and watcher:** one always-on Node 24 process (a small VPS, Fly.io or Railway) running `npm start` with a persistent disk for `data/`. Put it behind https, for example `api.walletpredictionmarket.com`. Set `SOLANA_RPC_URL` to a paid key.

**Frontend:** Netlify, building from this repo. In `netlify.toml` replace `API_HOST` with the API host; `/api/*`, `/img/*` and `/config.js` are proxied to it so cookies stay first-party. Point `walletpredictionmarket.com` at Netlify.

The simpler alternative is skipping Netlify and pointing the domain at the API server, which already serves the site.

Before launch: delete `data/wpm.db` (it holds demo bets and a replayed market), replace `YOUR_ORG` in `githubUrl` in `site.config.json`, and decide on `ESCROW_MODE`.

## Going from demo to real $WPM

Set `WPM_MINT`, `WPM_DECIMALS` and `ESCROW_WALLET`, then finish `TokenEscrow`: verify each bet as a `transferChecked` of $WPM into the escrow wallet with a memo naming the market and pick, and pay winners from a separate signer that is never on the web server. Until then keep `ESCROW_MODE=demo`.

## Credits

Fonts are Cabinet Grotesk and General Sans from Fontshare (ITF Free Font License). KOL profile pictures belong to their owners.

## License

MIT
