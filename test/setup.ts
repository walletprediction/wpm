/* loaded before every test file. The money tests run with the wallet gate and payout review switched off, so they test
   settlement alone; gate.test.ts switches them on and tests them with their real defaults. */
process.env.WALLET_GATE = "off";
process.env.REVIEW_WIN_ABOVE = "1000000000000";
process.env.REVIEW_MIN_HISTORY = "1000000000";
process.env.REVIEW_LATE_STAKE = "1000000000000";
