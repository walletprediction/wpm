/*
  Buy watcher. Reads finalized chain data only; nothing else can settle a round.

  Mode "ata" (works on the free public RPC):
    Some KOL wallets get thousands of spam transactions an hour, so reading every wallet transaction
    does not scale. Instead, for every (listed wallet, open market) pair we derive the wallet's
    associated token account for that coin locally, then check all of them with getMultipleAccounts
    (100 per call). Only when an account appears, disappears or changes balance do we read that
    account's own signatures and parse those transactions with detectBuys(). A coin's token account
    only sees that wallet's trades of that coin, so there is almost nothing to read.
    Gap: a wallet that buys and fully sells and closes the account between two passes leaves no change.

  Mode "wallet": walks every new signature of every listed wallet and parses all of them. Complete,
    also catches buys into non-standard token accounts, but costs one getTransaction per wallet
    transaction (about 3,400 successful ones an hour across the listed wallets, measured), far beyond a free plan.

  Mode "hybrid" (the default, fits the free Helius plan): the cheap token account pass above runs every cycle, and
    before a round settles or expires the watcher audits that coin completely: for every listed wallet that has not
    bought it, the signature history of its token account for the coin is read since the last audit (history survives
    a closed account), and every new transaction is parsed. That closes the buy and sell gap, because a round can
    only settle after the audit has proven no earlier buy exists, and it costs about one credit per listed wallet per settled round.

  Settling: every candidate buy is stored in seen_buys. The open round of a market settles on the earliest stored
  qualifying buy by a listed wallet that has not bought this coin yet, but only once every wallet has been read at a
  finalized slot at or past that buy, so a slower wallet cannot hold an earlier buy we missed. Buys in the same slot
  are a tie and all win. Then the next round opens, and later buys by wallets that are not yet in settle it the same
  way. A buy that landed before a round opened cannot settle it (nobody could have bet on it), so that wallet is just
  marked as already in. A buy only qualifies when the wallet paid the minimum buy size (see parse.ts).
*/
import type { DB } from "../db.ts";
import * as q from "../db/queries.ts";
import { getMeta, setMeta } from "../db.ts";
import { KOLS, KOL_BY_WALLET } from "../kols.ts";
import { Rpc, type SigInfo } from "./rpc.ts";
import { bigEnough, detectBuys } from "./parse.ts";
import { buyersOf, closeExpired, closeExpiredIds, closeIfOffFilters, currentRound, getMarket, isWpmCoin, openMarkets, recordBuyer, settleRound, type MarketRow, type Win } from "../markets/service.ts";
import { fetchGraduated } from "../feed/graduated.ts";
import { feedBuyEligible } from "../feed/criteria.ts";
import { getSolUsd } from "../feed/quality.ts";
import { safeImageUrl } from "../lib/text.ts";
import { config } from "../config.ts";
import type { Escrow } from "../escrow/index.ts";
import { associatedTokenAddress, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "../lib/pda.ts";

export type CycleStats = {
  mode: string; startedAt: number; ms: number; wallets: number; markets: number; accountsChecked: number; accountsChanged: number;
  newSigs: number; txFetched: number; buysSeen: number; settled: { market: string; round: number; kol: string; signature: string }[];
  expired: number; rpcCalls: number; credits: number; monthCredits: number; slowed: boolean; audits: number; throttled: number; safeSlot: number; errors: string[];
};


export type FeedCoin = {
  id: string; symbol: string; name?: string; graduated_at: number; token_program?: string | null;
  mcap_usd: number | null; liq_usd: number | null; fees_sol: number | null; image_url: string | null;
  priceChange1h?: number | null; priceChange6h?: number | null; priceChange24h?: number | null; liqChange1h?: number | null;
  sus?: boolean;
};

const MAX_TX_PER_WALLET = Number(process.env.WATCH_MAX_TX_PER_WALLET ?? 40);

export type WatcherOpts = {
  /* replay of a past coin: rounds open at the winning buy's time and expiry is off */
  replay?: boolean;
  /* read and store buys but settle nothing */
  scanOnly?: boolean;
  /* called right after a round settles, before the next one is looked at */
  onSettle?: (marketId: string, r: NonNullable<ReturnType<typeof settleRound>>) => void;
};

export class Watcher {
  db: DB; rpc: Rpc; escrow: Escrow; mode: "ata" | "wallet" | "hybrid"; opts: WatcherOpts;
  private lastFast = 0;
  private done = new Set<string>();
  private ataCache = new Map<string, string>();
  last: CycleStats | null = null;
  constructor(db: DB, rpc: Rpc, escrow: Escrow, mode: "ata" | "wallet" | "hybrid" = "ata", opts: WatcherOpts = {}) { this.db = db; this.rpc = rpc; this.escrow = escrow; this.mode = mode; this.opts = opts; }

  /* kols.json is the seed, the kols table decides who is watched: a wallet switched off there is not read and cannot settle a round */
  private activeKols() { const off = q.inactiveKolIds(this.db); return KOLS.filter((k) => !off.has(k.id)); }

  private remember(sig: string) {
    this.done.add(sig);
    if (this.done.size > 50000) this.done = new Set([...this.done].slice(-25000));
  }

  private record(st: CycleStats, tx: unknown, wallet: string, s: SigInfo, mints: Map<string, MarketRow>, since?: (m: MarketRow) => number) {
    const cutoff = since ?? ((m) => m.opened_at);
    for (const b of detectBuys(tx, wallet)) {
      const m = mints.get(b.mint);
      if (!m || b.blockTime < cutoff(m)) continue;
      const added = q.insertSeenBuy(this.db, { signature: b.signature, wallet, mint: b.mint, slot: b.slot, txIndex: s.transactionIndex ?? 0, blockTime: b.blockTime, amount: b.amount.toString(), paidLamports: b.paidLamports.toString(), paidStable: b.paidStable.toString() });
      if (added) st.buysSeen++;
    }
  }

  /* signatures of an address newer than `until`, oldest first, stopping once older than sinceMs */
  private async sigsSince(address: string, until: string | undefined, sinceMs: number, pages = 3): Promise<SigInfo[]> {
    const out: SigInfo[] = [];
    let before: string | undefined;
    for (let page = 0; page < pages; page++) {
      const list = await this.rpc.signatures(address, { limit: 1000, before, until });
      out.push(...list);
      const oldest = list[list.length - 1];
      if (list.length < 1000 || !oldest || (oldest.blockTime ?? 0) * 1000 < sinceMs) break;
      before = oldest.signature;
    }
    return out.reverse();
  }

  private async ensureTokenPrograms(open: MarketRow[]) {
    const need = open.filter((m) => !m.token_program);
    for (let i = 0; i < need.length; i += 100) {
      const chunk = need.slice(i, i + 100);
      const r = await this.rpc.multipleAccounts(chunk.map((m) => m.id));
      r.value.forEach((acc, j) => {
        const prog = acc?.owner === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
        if (acc) { q.setTokenProgram(this.db, chunk[j].id, prog); chunk[j].token_program = prog; }
      });
    }
  }

  private async ataPass(st: CycleStats, open: MarketRow[], mints: Map<string, MarketRow>) {
    await this.ensureTokenPrograms(open);
    type Pair = { ata: string; wallet: string; kol: string; market: MarketRow };
    const pairs: Pair[] = [];
    for (const m of open) {
      if (!m.token_program) continue;
      const already = new Set(buyersOf(this.db, m.id).map((b) => b.kol));
      for (const k of this.activeKols()) {
        if (already.has(k.id)) continue; /* already bought this coin, nothing more to watch */
        const key = `${k.wallet}:${m.id}`;
        let ata = this.ataCache.get(key);
        if (!ata) { ata = associatedTokenAddress(k.wallet, m.id, m.token_program); this.ataCache.set(key, ata); }
        pairs.push({ ata, wallet: k.wallet, kol: k.id, market: m });
      }
    }
    let safe = Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < pairs.length; i += 100) {
      const chunk = pairs.slice(i, i + 100);
      const r = await this.rpc.multipleAccounts(chunk.map((p) => p.ata));
      safe = Math.min(safe, r.context.slot);
      st.accountsChecked += chunk.length;
      for (let j = 0; j < chunk.length; j++) {
        const p = chunk[j], acc = r.value[j];
        const parsed = (acc?.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } } | undefined)?.parsed;
        const present = acc ? 1 : 0;
        const amount = parsed?.info?.tokenAmount?.amount ?? "0";
        const prev = q.getAtaWatch(this.db, p.ata);
        const changed = prev ? prev.present !== present || prev.amount !== amount : present === 1;
        if (!changed) continue;
        st.accountsChanged++;
        try {
          const sigs = await this.sigsSince(p.ata, prev?.last_sig ?? undefined, p.market.opened_at, 1);
          st.newSigs += sigs.length;
          let newest: string | null = null;
          for (const s of sigs) {
            newest = s.signature;
            if (s.err || (s.blockTime ?? 0) * 1000 < p.market.opened_at || this.done.has(s.signature)) continue;
            st.txFetched++;
            const tx = await this.rpc.transaction(s.signature);
            this.remember(s.signature);
            this.record(st, tx, p.wallet, s, mints);
          }
          q.upsertAtaWatch(this.db, { ata: p.ata, marketId: p.market.id, kol: p.kol, wallet: p.wallet, present, amount, lastSig: newest });
        } catch (e) {
          st.errors.push(`${p.kol}/${p.market.symbol}: ${(e as Error).message}`);
        }
      }
    }
    return safe === Number.MAX_SAFE_INTEGER ? 0 : safe;
  }

  private async walletPass(st: CycleStats, open: MarketRow[], mints: Map<string, MarketRow>) {
    const since = open.length ? Math.min(...open.map((m) => m.opened_at)) : Date.now();
    /* every finalized tx at or below this slot is visible to the reads below, so it is the proven horizon */
    let safe = await this.rpc.finalizedSlot();
    for (const k of this.activeKols()) {
      st.wallets++;
      try {
        const sigs = await this.sigsSince(k.wallet, q.getWalletCursor(this.db, k.wallet) ?? undefined, since);
        st.newSigs += sigs.length;
        let fetched = 0, lastDone: SigInfo | undefined, capped = false;
        for (const s of sigs) {
          if (s.err || (s.blockTime ?? 0) * 1000 < since || this.done.has(s.signature)) { lastDone = s; continue; }
          if (fetched >= MAX_TX_PER_WALLET) { capped = true; break; }
          fetched++; st.txFetched++;
          const tx = await this.rpc.transaction(s.signature);
          this.remember(s.signature); lastDone = s;
          this.record(st, tx, k.wallet, s, mints);
        }
        if (lastDone) q.setWalletCursor(this.db, k.wallet, lastDone.signature, lastDone.slot);
        /* if this wallet still has unread signatures, nothing after its cursor is proven absent */
        if (capped && lastDone) safe = Math.min(safe, lastDone.slot);
      } catch (e) {
        st.errors.push(`${k.handle}: ${(e as Error).message}`);
        safe = 0;
      }
    }
    return safe;
  }


  /* buys of a market that count: finished, big enough, by a listed wallet. Rows from before the size check never count. */
  private qualifying(marketId: string, fromMs: number, toMs?: number) {
    const off = q.inactiveKolIds(this.db);
    const rows = q.seenBuysBetween(this.db, marketId, fromMs, toMs ?? Number.MAX_SAFE_INTEGER);
    return rows.filter((r) => KOL_BY_WALLET.has(r.wallet) && !off.has(KOL_BY_WALLET.get(r.wallet)!.id) && r.paid_lamports !== null && r.paid_stable !== null
      && bigEnough(BigInt(r.paid_lamports), BigInt(r.paid_stable)));
  }

  /* wallets that bought before the open round started cannot settle it; mark them as already in */
  private absorbGaps(marketId: string) {
    const m = getMarket(this.db, marketId), round = m && currentRound(this.db, marketId);
    if (!m || !round || round.opened_at <= m.opened_at) return;
    const known = new Set(buyersOf(this.db, marketId).map((b) => b.kol));
    for (const r of this.qualifying(marketId, m.opened_at, round.opened_at)) {
      const kol = KOL_BY_WALLET.get(r.wallet)!;
      if (known.has(kol.id)) continue;
      known.add(kol.id);
      recordBuyer(this.db, marketId, { kol: kol.id, signature: r.signature, slot: r.slot, blockTime: r.block_time }, null);
    }
  }

  /* the earliest qualifying buy by a wallet that is not in yet, plus every other such wallet that bought in the same slot */
  private candidate(marketId: string) {
    const round = currentRound(this.db, marketId);
    if (!round) return null;
    const known = new Set(buyersOf(this.db, marketId).map((b) => b.kol));
    const rows = this.qualifying(marketId, round.opened_at, round.closes_at).filter((r) => !known.has(KOL_BY_WALLET.get(r.wallet)!.id));
    const first = rows[0];
    if (!first) return null;
    const wins: Win[] = [];
    for (const r of rows) {
      if (r.slot !== first.slot) break;
      const kol = KOL_BY_WALLET.get(r.wallet)!;
      if (!wins.some((w) => w.kol === kol.id)) wins.push({ kol: kol.id, signature: r.signature, slot: r.slot, blockTime: r.block_time });
    }
    return { slot: first.slot, wins, round };
  }

  /*
    Full audit of one coin: every listed wallet that is not in yet has its token account history read since the last audit
    (closed accounts keep their history), and every new transaction is parsed. Returns the finalized slot the audit proves,
    or 0 when any read failed, in which case nothing may settle.
  */
  private async audit(m: MarketRow, st: CycleStats, mints: Map<string, MarketRow>): Promise<number> {
    await this.ensureTokenPrograms([m]);
    if (!m.token_program) return 0;
    st.audits++;
    const horizon = await this.rpc.finalizedSlot();
    const known = new Set(buyersOf(this.db, m.id).map((b) => b.kol));
    for (const k of this.activeKols()) {
      if (known.has(k.id)) continue;
      const key = `${k.wallet}:${m.id}`;
      let ata = this.ataCache.get(key);
      if (!ata) { ata = associatedTokenAddress(k.wallet, m.id, m.token_program); this.ataCache.set(key, ata); }
      try {
        const sigs = await this.sigsSince(ata, q.getAuditCursor(this.db, ata) ?? undefined, m.opened_at, 3);
        st.newSigs += sigs.length;
        let newest: string | null = null;
        for (const sg of sigs) {
          newest = sg.signature;
          if (sg.err || (sg.blockTime ?? 0) * 1000 < m.opened_at || this.done.has(sg.signature)) continue;
          st.txFetched++;
          const t = await this.rpc.transaction(sg.signature);
          this.remember(sg.signature);
          this.record(st, t, k.wallet, sg, mints);
        }
        if (newest) q.setAuditCursor(this.db, ata, newest);
      } catch (e) {
        st.errors.push(`audit ${k.handle}/${m.symbol}: ${(e as Error).message}`);
        return 0;
      }
    }
    return horizon;
  }

  /*
    Real listed-wallet buys, from graduation, of any coin that passes the same quality bars as
    Open Markets, whether or not we opened a market for it. Settlement still uses the open-round
    window, so a pre-open or off-board buy cannot win a round. Cursors make a later startup cheap.
  */
  private feedCursorKey(ata: string) { return "feed_cursor:" + ata; }
  private feedDoneKey(mint: string) { return "feed_backfilled:" + mint; }

  recentFeedMarkets() {
    const horizon = Date.now() - Math.max(config.feed.maxKeepAgeMin, 24 * 60) * 60_000;
    const rows = this.db.prepare("select * from markets where graduated_at >= ? order by graduated_at desc limit 40").all(horizon) as MarketRow[];
    return rows.filter((m) => !isWpmCoin(m.symbol, m.id));
  }

  /* a coin the feed may scan: either a market we already opened, or a graduated coin that currently passes criteria */
  toFeedCoin(m: MarketRow): FeedCoin {
    return {
      id: m.id, symbol: m.symbol, graduated_at: m.graduated_at, token_program: m.token_program,
      mcap_usd: m.mcap_usd, liq_usd: m.liq_usd, fees_sol: m.fees_sol ?? null,
      image_url: m.image_url, name: m.name,
      priceChange1h: m.price_change_1h ?? null, priceChange24h: m.price_change_24h ?? null, liqChange1h: m.liq_change_1h ?? null,
    };
  }

  async graduatedFeedCoins(): Promise<FeedCoin[]> {
    const { coins } = await fetchGraduated();
    const solUsd = await getSolUsd();
    const now = Date.now();
    const out: FeedCoin[] = [];
    for (const g of coins) {
      if (feedBuyEligible({
        mint: g.mint, symbol: g.symbol, graduatedAt: g.graduatedAt, mcapUsd: g.mcapUsd, liqUsd: g.liqUsd,
        feesSol: g.feesSol ?? null, priceChange1h: g.priceChange1h, priceChange6h: g.priceChange6h,
        priceChange24h: g.priceChange24h, liqChange1h: g.liqChange1h, sus: g.sus,
      }, now, solUsd)) continue;
      out.push({
        id: g.mint, symbol: g.symbol, name: g.name, graduated_at: g.graduatedAt, token_program: getMeta<string>(this.db, "tp:" + g.mint),
        mcap_usd: g.mcapUsd, liq_usd: g.liqUsd, fees_sol: g.feesSol ?? null, image_url: safeImageUrl(g.image),
        priceChange1h: g.priceChange1h ?? null, priceChange6h: g.priceChange6h ?? null,
        priceChange24h: g.priceChange24h ?? null, liqChange1h: g.liqChange1h ?? null, sus: g.sus,
      });
    }
    out.sort((a, b) => b.graduated_at - a.graduated_at);
    return out.slice(0, 40);
  }

  private emptyStats(): CycleStats {
    return { mode: this.mode, startedAt: Date.now(), ms: 0, wallets: this.activeKols().length, markets: 0, accountsChecked: 0, accountsChanged: 0, newSigs: 0, txFetched: 0, buysSeen: 0, settled: [], expired: 0, rpcCalls: this.rpc.calls, credits: this.rpc.credits, monthCredits: this.monthCredits(), slowed: false, audits: 0, throttled: this.rpc.throttled, safeSlot: 0, errors: [] };
  }

  private async ensureFeedPrograms(coins: FeedCoin[]) {
    for (const c of coins) {
      if (c.token_program) continue;
      c.token_program = getMarket(this.db, c.id)?.token_program ?? getMeta<string>(this.db, "tp:" + c.id) ?? null;
    }
    const need = coins.filter((c) => !c.token_program);
    for (let i = 0; i < need.length; i += 100) {
      const chunk = need.slice(i, i + 100);
      const r = await this.rpc.multipleAccounts(chunk.map((c) => c.id));
      r.value.forEach((acc, j) => {
        const prog = acc?.owner === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
        if (!acc) return;
        chunk[j].token_program = prog;
        setMeta(this.db, "tp:" + chunk[j].id, prog);
        if (getMarket(this.db, chunk[j].id)) q.setTokenProgram(this.db, chunk[j].id, prog);
      });
    }
  }

  private recordFeed(st: CycleStats, tx: unknown, wallet: string, s: SigInfo, coins: Map<string, FeedCoin>) {
    const keep = config.feed.maxKeepAgeMin * 60_000;
    for (const b of detectBuys(tx, wallet)) {
      const c = coins.get(b.mint);
      if (!c || b.blockTime < c.graduated_at || b.blockTime - c.graduated_at > keep) continue;
      const added = q.insertSeenBuy(this.db, {
        signature: b.signature, wallet, mint: b.mint, slot: b.slot, txIndex: s.transactionIndex ?? 0, blockTime: b.blockTime,
        amount: b.amount.toString(), paidLamports: b.paidLamports.toString(), paidStable: b.paidStable.toString(),
        symbol: c.symbol, imageUrl: c.image_url, mcapUsd: c.mcap_usd, liqUsd: c.liq_usd, feesSol: c.fees_sol,
        graduatedAt: c.graduated_at, qualityOk: 1,
      });
      if (added) st.buysSeen++;
    }
  }

  private async scanFeed(st: CycleStats, coins: FeedCoin[]) {
    if (!coins.length) return;
    const mints = new Map(coins.map((c) => [c.id, c]));
    await this.ensureFeedPrograms(coins);
    for (const c of coins) {
      if (!c.token_program) { st.errors.push(`backfill ${c.symbol}: no token program`); continue; }
      let failed = false;
      for (const k of this.activeKols()) {
        const key = `${k.wallet}:${c.id}`;
        let ata = this.ataCache.get(key);
        if (!ata) { ata = associatedTokenAddress(k.wallet, c.id, c.token_program); this.ataCache.set(key, ata); }
        const until = getMeta<string>(this.db, this.feedCursorKey(ata)) ?? undefined;
        try {
          const sigs = await this.sigsSince(ata, until, c.graduated_at, 1);
          st.newSigs += sigs.length;
          let newest: string | null = null;
          for (const sg of sigs) {
            newest = sg.signature;
            if (sg.err || (sg.blockTime ?? 0) * 1000 < c.graduated_at || this.done.has(sg.signature)) continue;
            st.txFetched++;
            const tx = await this.rpc.transaction(sg.signature);
            this.remember(sg.signature);
            this.recordFeed(st, tx, k.wallet, sg, mints);
          }
          if (newest) setMeta(this.db, this.feedCursorKey(ata), newest);
        } catch (e) {
          failed = true;
          st.errors.push(`backfill ${k.handle}/${c.symbol}: ${(e as Error).message}`);
        }
      }
      if (!failed) setMeta(this.db, this.feedDoneKey(c.id), Date.now());
    }
  }

  async backfillFeed(extra?: FeedCoin[]): Promise<CycleStats> {
    const st = this.emptyStats();
    try {
      st.monthCredits = this.monthCredits();
      if (!this.opts.replay && st.monthCredits >= config.rpcCreditBudget * 0.85) {
        st.slowed = true;
        return st;
      }
      const byId = new Map<string, FeedCoin>();
      for (const m of this.recentFeedMarkets()) byId.set(m.id, this.toFeedCoin(m));
      try {
        const more = extra ?? await this.graduatedFeedCoins();
        for (const c of more) if (!byId.has(c.id)) byId.set(c.id, c);
      } catch (e) {
        st.errors.push("graduated list: " + (e as Error).message);
      }
      const pending = [...byId.values()].filter((c) => !getMeta(this.db, this.feedDoneKey(c.id)));
      st.markets = pending.length;
      await this.scanFeed(st, pending);
    } finally {
      st.ms = Date.now() - st.startedAt;
      st.rpcCalls = this.rpc.calls - st.rpcCalls;
      st.credits = this.rpc.credits - st.credits;
      st.throttled = this.rpc.throttled - st.throttled;
      st.monthCredits = this.monthCredits() + st.credits;
      setMeta(this.db, this.monthKey(), st.monthCredits);
      setMeta(this.db, "buys_backfill_last", { markets: st.markets, newSigs: st.newSigs, txFetched: st.txFetched, buysSeen: st.buysSeen, rpcCalls: st.rpcCalls, credits: st.credits, ms: st.ms, errors: st.errors.slice(0, 8), at: Date.now() });
    }
    return st;
  }


  private async settleLoop(marketId: string, st: CycleStats, mints: Map<string, MarketRow>) {
    let audited = 0; /* the slot an audit already proved this cycle, for this coin */
    for (let guard = 0; guard < KOLS.length + 2; guard++) {
      const m = getMarket(this.db, marketId), round = m && m.status === "open" ? currentRound(this.db, marketId) : undefined;
      if (!m || !round) return;
      this.absorbGaps(marketId);
      let cand = this.candidate(marketId);
      if (!cand || this.opts.scanOnly) return;
      let safe = st.safeSlot;
      if (this.mode === "hybrid") {
        /* a round may only settle after the audit proved no earlier buy exists */
        if (!audited) {
          audited = await this.audit(m, st, mints);
          if (!audited) return;
          this.absorbGaps(marketId);
          cand = this.candidate(marketId);
          if (!cand) return;
        }
        safe = Math.min(safe, audited);
      }
      if (st.errors.length || cand.slot > safe) return; /* wait until every wallet is proven past this slot */
      const r = settleRound(this.db, this.escrow, marketId, cand.wins, this.opts.replay ? { nextOpenedAt: Math.min(...cand.wins.map((w) => w.blockTime)) + 1000 } : {});
      if (!r) return;
      for (const w of cand.wins) st.settled.push({ market: marketId, round: r.round, kol: w.kol, signature: w.signature });
      this.opts.onSettle?.(marketId, r);
      if (r.closed) return;
    }
  }

  /* credits used so far this calendar month (Helius resets monthly). Kept in the database so a restart does not forget. */
  private monthKey() { return "rpc_credits_" + new Date().toISOString().slice(0, 7); }
  private monthCredits() { return getMeta<number>(this.db, this.monthKey()) ?? 0; }

  async cycle(): Promise<CycleStats> {
    const st: CycleStats = { mode: this.mode, startedAt: Date.now(), ms: 0, wallets: KOLS.length, markets: 0, accountsChecked: 0, accountsChanged: 0, newSigs: 0, txFetched: 0, buysSeen: 0, settled: [], expired: 0, rpcCalls: this.rpc.calls, credits: this.rpc.credits, monthCredits: 0, slowed: false, audits: 0, throttled: this.rpc.throttled, safeSlot: 0, errors: [] };
    try {
      let open = openMarkets(this.db);
      st.markets = open.length;
      if (!open.length) return st;
      const mints = new Map(open.map((m) => [m.id, m]));

      /* past 85% of the monthly credit budget the cheap pass only runs every 5 minutes; audits and settling never stop */
      st.monthCredits = this.monthCredits();
      st.slowed = !this.opts.replay && st.monthCredits >= config.rpcCreditBudget * 0.85;
      const due = !st.slowed || Date.now() - this.lastFast >= 300_000;
      if (due) {
        this.lastFast = Date.now();
        st.safeSlot = this.mode === "wallet" ? await this.walletPass(st, open, mints) : await this.ataPass(st, open, mints);
      } else {
        st.safeSlot = 0; /* nothing new was read, so nothing newer than what is stored may settle */
      }
      if (this.mode === "wallet") st.wallets = KOLS.length;

      /* a round that ran out of time is audited first: a buy the cheap pass missed settles it instead of a refund */
      if (!this.opts.replay) {
        const now = Date.now();
        for (const m of open) {
          const r = currentRound(this.db, m.id);
          if (!r || r.closes_at > now || this.mode !== "hybrid") continue;
          const horizon = await this.audit(m, st, mints);
          if (horizon) { st.safeSlot = Math.max(st.safeSlot, horizon); await this.settleLoop(m.id, st, mints); }
          else continue;
        }
        st.expired = this.mode === "hybrid"
          ? closeExpiredAudited(this.db, this.escrow, open.filter((m) => { const r = currentRound(this.db, m.id); return !!r && r.closes_at <= now && st.errors.length === 0; }).map((m) => m.id))
          : closeExpired(this.db, this.escrow);
      }
      open = openMarkets(this.db);
      for (const m of open) await this.settleLoop(m.id, st, mints);
      for (const m of openMarkets(this.db)) closeIfOffFilters(this.db, this.escrow, m);
    } finally {
      st.ms = Date.now() - st.startedAt;
      st.rpcCalls = this.rpc.calls - st.rpcCalls;
      st.credits = this.rpc.credits - st.credits;
      st.throttled = this.rpc.throttled - st.throttled;
      st.monthCredits = this.monthCredits() + st.credits;
      setMeta(this.db, this.monthKey(), st.monthCredits);
      this.last = st;
      setMeta(this.db, "watcher_last", st);
    }
    return st;
  }
}

/* expire only the listed markets, after their audit found no buy. A failed audit leaves the round open for the next cycle. */
function closeExpiredAudited(db: DB, escrow: Escrow, ids: string[]) {
  if (!ids.length) return 0;
  return closeExpiredIds(db, escrow, ids);
}
