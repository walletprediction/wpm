import * as anchor from "@anchor-lang/core";
import { Program, BN } from "@anchor-lang/core";
import { Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createMint, createAccount, mintTo, getAccount, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { assert } from "chai";
import { WpmEscrow } from "../target/types/wpm_escrow";

const D = 1_000_000; // $WPM has 6 decimals
const w = (n: number) => new BN(n * D);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const le4 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

async function expectErr(p: Promise<any>, code: string) {
  try { await p; } catch (e: any) {
    const s = String(e) + JSON.stringify(e?.logs ?? e?.transactionLogs ?? "");
    assert.include(s, code, `expected ${code}, got: ${s.slice(0, 400)}`);
    return;
  }
  assert.fail(`expected ${code} but tx succeeded`);
}

describe("wpm_escrow (localnet)", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.wpmEscrow as Program<WpmEscrow>;
  const conn = provider.connection;
  const admin = (provider.wallet as anchor.Wallet).payer;
  const resolver = Keypair.generate();
  const kolKey = Keypair.generate(); // a listed KOL wallet that tries to bet
  const kols: PublicKey[] = [kolKey.publicKey, ...Array.from({ length: 33 }, () => Keypair.generate().publicKey)]; // 34 like data/kols.json
  const [alice, bob, carol, eve, dave, flagged] = Array.from({ length: 6 }, () => Keypair.generate());
  const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const configPda = pda([Buffer.from("config")]);

  let mint: PublicKey;
  const fee: Record<string, PublicKey> = {};
  const ata = new Map<string, PublicKey>();
  let params: any;

  const marketPda = (coin: PublicKey) => pda([Buffer.from("market"), coin.toBuffer()]);
  const roundPda = (market: PublicKey, n: number) => pda([Buffer.from("round"), market.toBuffer(), le4(n)]);
  const vaultPda = (round: PublicKey) => pda([Buffer.from("vault"), round.toBuffer()]);
  const stakePda = (round: PublicKey, u: PublicKey) => pda([Buffer.from("stake"), round.toBuffer(), u.toBuffer()]);
  const posPda = (round: PublicKey, u: PublicKey, n: number) => pda([Buffer.from("pos"), round.toBuffer(), u.toBuffer(), le4(n)]);
  const flagPda = (u: PublicKey) => pda([Buffer.from("flag"), u.toBuffer()]);
  const bal = async (a: PublicKey) => Number((await getAccount(conn, a)).amount);

  async function bet(user: Keypair, round: PublicKey, kol: number, amount: BN) {
    const st = await program.account.userStake.fetchNullable(stakePda(round, user.publicKey));
    const n = st ? st.bets : 0;
    const position = posPda(round, user.publicKey, n);
    await program.methods.placeBet(kol, amount).accountsPartial({
      bettor: user.publicKey, config: configPda, round, vault: vaultPda(round), mint,
      bettorToken: ata.get(user.publicKey.toBase58())!, userStake: stakePda(round, user.publicKey), position,
      flag: flagPda(user.publicKey), tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    }).signers([user]).rpc();
    return position;
  }
  async function claim(user: Keypair, round: PublicKey, position: PublicKey) {
    return program.methods.claim().accountsPartial({
      owner: user.publicKey, config: configPda, round, vault: vaultPda(round), mint,
      ownerToken: ata.get(user.publicKey.toBase58())!, position, tokenProgram: TOKEN_PROGRAM_ID,
    }).signers([user]).rpc();
  }
  async function openRound(market: PublicKey, n: number) {
    const round = roundPda(market, n);
    await program.methods.openRound(new BN(0)).accountsPartial({
      resolver: resolver.publicKey, config: configPda, market, round, vault: vaultPda(round), mint,
      tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    }).signers([resolver]).rpc();
    return round;
  }
  async function resolve(market: PublicKey, round: PublicKey, winnersMask: number | BN, buySlot: number, firstLate: number, boundary: PublicKey[]) {
    const sig = Array.from(Keypair.generate().secretKey); // 64 bytes standing in for the KOL buy tx signature
    return program.methods.resolveRound(BN.isBN(winnersMask) ? winnersMask : new BN(winnersMask), sig, new BN(buySlot), new BN(Math.floor(Date.now() / 1000)), new BN(firstLate))
      .accountsPartial({ resolver: resolver.publicKey, config: configPda, market, round })
      .remainingAccounts(boundary.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })))
      .signers([resolver]).rpc();
  }

  before(async () => {
    for (const k of [resolver, kolKey, alice, bob, carol, eve, dave, flagged]) {
      const s = await conn.requestAirdrop(k.publicKey, 5 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(s, "confirmed");
    }
    mint = await createMint(conn, admin, admin.publicKey, null, 6);
    for (const name of ["team", "buybacks", "pot", "marketing"]) fee[name] = await createAccount(conn, admin, mint, Keypair.generate().publicKey, Keypair.generate());
    for (const k of [kolKey, alice, bob, carol, eve, dave, flagged]) {
      const a = await createAccount(conn, admin, mint, k.publicKey);
      await mintTo(conn, admin, mint, a, admin, 100_000 * D);
      ata.set(k.publicKey.toBase58(), a);
    }
    // same numbers as src/config.ts, except short windows so the test runs fast
    params = {
      feeBps: 200, splitBps: [6000, 2000, 1000, 1000],
      minBet: w(10), maxBet: w(2500), maxWalletRound: w(5000), shareCapFloor: w(500), maxWalletShareBps: 4000,
      cutoffSlots: new BN(10), disputeSecs: new BN(3), roundSecs: new BN(86400),
    };
  });

  it("initializes config with 34 KOLs (in batches: a tx is max 1232 bytes) and flags a wallet", async () => {
    await program.methods.initializeConfig(resolver.publicKey, params, kols.slice(0, 10)).accountsPartial({
      admin: admin.publicKey, config: configPda, mint,
      feeTeam: fee.team, feeBuybacks: fee.buybacks, feeWinnersPot: fee.pot, feeMarketing: fee.marketing,
      tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    }).rpc();
    for (const batch of [kols.slice(10, 22), kols.slice(22)])
      await program.methods.addKols(batch).accountsPartial({ admin: admin.publicKey, config: configPda }).rpc();
    await program.methods.setFlag(flagged.publicKey).accountsPartial({ admin: admin.publicKey, config: configPda, flag: flagPda(flagged.publicKey), systemProgram: SystemProgram.programId }).rpc();
    const c = await program.account.config.fetch(configPda);
    assert.equal(c.kols.length, 34);
    await expectErr(program.methods.updateParams({ ...params, splitBps: [6000, 2000, 1000, 999] }, false)
      .accountsPartial({ admin: admin.publicKey, config: configPda }).rpc(), "BadParams");
  });

  const coinA = Keypair.generate().publicKey;
  let mA: PublicKey, r0: PublicKey;
  const pos: Record<string, PublicKey> = {};

  it("places bets and enforces min bet, blocklist and whale limits", async () => {
    mA = marketPda(coinA);
    await program.methods.createMarket(coinA, new BN(0)).accountsPartial({ resolver: resolver.publicKey, config: configPda, market: mA, systemProgram: SystemProgram.programId }).signers([resolver]).rpc();
    r0 = await openRound(mA, 0);

    pos.alice = await bet(alice, r0, 0, w(100));
    pos.bob = await bet(bob, r0, 1, w(300));
    pos.carol = await bet(carol, r0, 0, w(100));
    assert.equal(await bal(vaultPda(r0)), 500 * D);

    await expectErr(bet(dave, r0, 2, w(5)), "BetTooSmall");
    await expectErr(bet(dave, r0, 2, w(2501)), "BetTooLarge");
    await expectErr(bet(kolKey, r0, 3, w(50)), "BettorIsKol");
    await expectErr(bet(flagged, r0, 3, w(50)), "BettorFlagged");
    await expectErr(bet(dave, r0, 40, w(50)), "KolNotEligible");
    // pool 500: 600 more from one wallet would be 600/1100 = 54% > 40% once past the 500 floor
    await expectErr(bet(dave, r0, 2, w(600)), "WalletShareExceeded");
  });

  it("enforces the per-wallet round cap", async () => {
    await program.methods.updateParams({ ...params, maxBet: w(150), maxWalletRound: w(200) }, false).accountsPartial({ admin: admin.publicKey, config: configPda }).rpc();
    await expectErr(bet(alice, r0, 0, w(150)), "WalletCapExceeded"); // alice has 100, cap 200
    await program.methods.updateParams(params, false).accountsPartial({ admin: admin.publicKey, config: configPda }).rpc();
  });

  it("rejects a bad late-bet boundary (sniping) and resolves once with the buy proof", async () => {
    await sleep(6000); // > cutoffSlots (10) slots
    pos.eve = await bet(eve, r0, 0, w(200)); // lands right before the buy: a snipe
    const buySlot = await conn.getSlot("confirmed");
    // resolver tries to count eve's bet as fair: boundary check fails
    await expectErr(resolve(mA, r0, 1 << 0, buySlot, 4, [pos.eve]), "BadLateBoundary");
    await expectErr(resolve(mA, r0, new BN(1).shln(5).or(new BN(1).shln(40)), buySlot, 3, [pos.eve, pos.carol]), "BadWinners"); // bit 40 is not a listed KOL (only 34)
    await resolve(mA, r0, 1 << 0, buySlot, 3, [pos.eve, pos.carol]);
    const r = await program.account.round.fetch(r0);
    assert.equal(r.lateRemaining.toNumber(), 1);
    assert.equal(r.buySlot.toNumber(), buySlot);
    await expectErr(resolve(mA, r0, 1 << 0, buySlot, 3, [pos.eve, pos.carol]), "RoundNotOpen"); // no double settle
  });

  it("keeps claims closed during the dispute window and until late bets are voided", async () => {
    await expectErr(claim(alice, r0, pos.alice), "DisputeWindowOpen");
    await sleep(3500);
    await expectErr(claim(alice, r0, pos.alice), "LateBetsPending");
    await expectErr(program.methods.voidLateBet().accountsPartial({ round: r0, position: pos.carol }).rpc(), "NotLate");
    await program.methods.voidLateBet().accountsPartial({ round: r0, position: pos.eve }).rpc(); // permissionless crank
  });

  it("pays winners pro rata minus 2% fee on winnings, refunds the sniper, loser gets nothing", async () => {
    const before = { a: await bal(ata.get(alice.publicKey.toBase58())!), b: await bal(ata.get(bob.publicKey.toBase58())!), e: await bal(ata.get(eve.publicKey.toBase58())!) };
    await claim(alice, r0, pos.alice);
    await claim(carol, r0, pos.carol);
    await claim(bob, r0, pos.bob);
    await claim(eve, r0, pos.eve);
    // fair pools: kol0 = 200, kol1 = 300. alice: 100 + 150 winnings - 3 fee = 247
    assert.equal((await bal(ata.get(alice.publicKey.toBase58())!)) - before.a, 247 * D);
    assert.equal((await bal(ata.get(bob.publicKey.toBase58())!)) - before.b, 0);
    assert.equal((await bal(ata.get(eve.publicKey.toBase58())!)) - before.e, 200 * D);
    await expectErr(claim(alice, r0, pos.alice), "AccountNotInitialized"); // position closed, no double claim
  });

  it("sweeps the 6 $WPM fee 60/20/10/10 and closes the round", async () => {
    await program.methods.sweepFees().accountsPartial({
      config: configPda, round: r0, vault: vaultPda(r0), mint,
      feeTeam: fee.team, feeBuybacks: fee.buybacks, feeWinnersPot: fee.pot, feeMarketing: fee.marketing, tokenProgram: TOKEN_PROGRAM_ID,
    }).rpc();
    assert.equal(await bal(fee.team), 3.6 * D);
    assert.equal(await bal(fee.buybacks), 1.2 * D);
    assert.equal(await bal(fee.pot), 0.6 * D);
    assert.equal(await bal(fee.marketing), 0.6 * D);
    assert.equal(await bal(vaultPda(r0)), 0);
    await program.methods.closeRound().accountsPartial({
      config: configPda, round: r0, vault: vaultPda(r0), mint, rentPayer: resolver.publicKey, feeWinnersPot: fee.pot, tokenProgram: TOKEN_PROGRAM_ID,
    }).rpc();
    assert.isNull(await conn.getAccountInfo(r0));
    await program.methods.closeUserStake().accountsPartial({ owner: alice.publicKey, round: r0, userStake: stakePda(r0, alice.publicKey) }).signers([alice]).rpc();
  });

  it("next round excludes the KOL who bought; nobody on the winner means full refund", async () => {
    const r1 = await openRound(mA, 1);
    await expectErr(bet(dave, r1, 0, w(50)), "KolNotEligible");
    const p = await bet(bob, r1, 1, w(50));
    const before = await bal(ata.get(bob.publicKey.toBase58())!);
    await sleep(6000); // bet is well before the cutoff, so it is fair
    await resolve(mA, r1, 1 << 2, await conn.getSlot("confirmed"), 1, [p]); // winner kol 2, nobody bet on it
    await sleep(3500);
    await claim(bob, r1, p);
    assert.equal((await bal(ata.get(bob.publicKey.toBase58())!)) - before, 50 * D);
  });

  it("admin multisig can void a bad resolution inside the dispute window", async () => {
    const r2 = await openRound(mA, 2);
    const p = await bet(dave, r2, 3, w(40));
    await sleep(6000);
    await resolve(mA, r2, 1 << 3, await conn.getSlot("confirmed"), 1, [p]);
    await program.methods.disputeRound().accountsPartial({ admin: admin.publicKey, config: configPda, market: mA, round: r2 }).rpc();
    const before = await bal(ata.get(dave.publicKey.toBase58())!);
    await claim(dave, r2, p);
    assert.equal((await bal(ata.get(dave.publicKey.toBase58())!)) - before, 40 * D);
  });

  it("refunds everyone when no KOL buys before expiry", async () => {
    await program.methods.updateParams({ ...params, roundSecs: new BN(2) }, false).accountsPartial({ admin: admin.publicKey, config: configPda }).rpc();
    const coinB = Keypair.generate().publicKey, mB = marketPda(coinB);
    await program.methods.createMarket(coinB, new BN(0)).accountsPartial({ resolver: resolver.publicKey, config: configPda, market: mB, systemProgram: SystemProgram.programId }).signers([resolver]).rpc();
    const r = await openRound(mB, 0);
    const p = await bet(carol, r, 7, w(75));
    await expectErr(claim(carol, r, p), "RoundStillOpen");
    await expectErr(program.methods.expireRound().accountsPartial({ market: mB, round: r }).rpc(), "RoundNotExpired");
    await sleep(3000);
    await expectErr(bet(dave, r, 7, w(20)), "RoundExpired");
    await program.methods.expireRound().accountsPartial({ market: mB, round: r }).rpc();
    const before = await bal(ata.get(carol.publicKey.toBase58())!);
    await claim(carol, r, p);
    assert.equal((await bal(ata.get(carol.publicKey.toBase58())!)) - before, 75 * D);
  });
});
