// "Dex paid" checks on their own: no Telegram, no database, no network. Run with `npm test`.
// The payment check is what stands between Bags' API and a group's wallet, so it gets real transactions, hostile ones too.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import bs58 from "bs58";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction
} from "@solana/web3.js";
import {
  PaymentRefused,
  USDC_MINT,
  checkPaymentTransaction,
  formatSol,
  listingImageProblem,
  parseListingLinks,
  profileOrderStatus,
  type PaymentCheckInput
} from "../src/dexOrders.js";

const payer = Keypair.generate().publicKey;
const bags = Keypair.generate().publicKey;
const attacker = Keypair.generate().publicKey;
const BLOCKHASH = bs58.encode(Buffer.alloc(32, 7));
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const USDC = new PublicKey(USDC_MINT);
const SOL = 1_000_000_000;

const v0 = (instructions: TransactionInstruction[], feePayer = payer, tables: AddressLookupTableAccount[] = []) =>
  bs58.encode(
    new VersionedTransaction(new TransactionMessage({ payerKey: feePayer, recentBlockhash: BLOCKHASH, instructions }).compileToV0Message(tables)).serialize()
  );
const legacy = (instructions: TransactionInstruction[]) =>
  bs58.encode(
    new Transaction({ feePayer: payer, recentBlockhash: BLOCKHASH }).add(...instructions).serialize({ requireAllSignatures: false, verifySignatures: false })
  );
const pay = (lamports: number, to = bags, from = payer) => SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports });
const memo = new TransactionInstruction({ programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("order-123") });
const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units: 20_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 })];
const usdcAccount = (owner: PublicKey) => PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), USDC.toBuffer()], ATA_PROGRAM)[0];
const payUsdc = (amount: bigint, to = bags) => {
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(amount, 1);
  data[9] = 6;
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: usdcAccount(payer), isSigner: false, isWritable: true },
      { pubkey: USDC, isSigner: false, isWritable: false },
      { pubkey: usdcAccount(to), isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: false }
    ],
    data
  });
};
const openUsdcAccount = (owner = bags) =>
  new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: usdcAccount(owner), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: USDC, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false }
    ],
    data: Buffer.from([1])
  });

const input = (transaction: string, over: Partial<PaymentCheckInput> = {}): PaymentCheckInput => ({
  transaction,
  payer: payer.toBase58(),
  recipient: bags.toBase58(),
  maxLamports: BigInt(3 * SOL),
  maxPriorityFeeLamports: 10_000_000n,
  ...over
});
const refused = (transaction: string, pattern: RegExp, over: Partial<PaymentCheckInput> = {}) =>
  assert.throws(() => checkPaymentTransaction(input(transaction, over)), (error: unknown) => error instanceof PaymentRefused && pattern.test(error.message));

describe("Bags' payment transaction, paid in SOL", () => {
  it("accepts a plain transfer to Bags, as a v0 or a legacy transaction", () => {
    for (const transaction of [v0([...budget, pay(1.25 * SOL), memo]), legacy([...budget, pay(1.25 * SOL), memo])]) {
      const check = checkPaymentTransaction(input(transaction));
      assert.equal(check.lamports, BigInt(1.25 * SOL));
      assert.equal(check.usdc, 0n);
      assert.equal(check.networkFeeLamports, 5_000n + 1_000n); // one signature, 20,000 units at 0.05 lamports
    }
  });

  it("adds up several transfers to Bags", () => {
    assert.equal(checkPaymentTransaction(input(v0([pay(SOL), pay(0.5 * SOL)]))).lamports, BigInt(1.5 * SOL));
  });

  it("refuses a second recipient", () => {
    refused(v0([pay(1.25 * SOL), pay(0.5 * SOL, attacker)]), /sends SOL to .* as well as to Bags/);
  });

  it("refuses a transaction the group wallet doesn't pay for", () => {
    refused(v0([pay(1.25 * SOL, bags, attacker)], attacker), /would be paid for by/);
  });

  it("refuses one that needs someone else's signature too", () => {
    refused(v0([pay(SOL), pay(SOL, bags, attacker)]), /also needs a signature/);
  });

  it("refuses more than the configured limit", () => {
    refused(v0([pay(4 * SOL)]), /4 SOL, more than the limit of 3 SOL/);
  });

  it("refuses a huge priority fee, counted at the most compute a transaction can use when it sets no limit", () => {
    refused(v0([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000_000_000 }), pay(SOL)]), /priority fee/);
    const modest = checkPaymentTransaction(input(v0([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }), pay(SOL)])));
    assert.equal(modest.networkFeeLamports, 5_000n + 140_000n);
  });

  it("refuses programs it doesn't check, token moves, and anything other than a transfer", () => {
    const swap = new TransactionInstruction({ programId: new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"), keys: [{ pubkey: payer, isSigner: true, isWritable: true }], data: Buffer.from([1]) });
    refused(v0([swap, pay(SOL)]), /calls a program the bot doesn't check \(JUP6/);
    refused(v0([payUsdc(299_000_000n), pay(SOL)]), /moves tokens, but this order is paid in SOL/);
    refused(v0([SystemProgram.assign({ accountPubkey: payer, programId: attacker }), pay(SOL)]), /other than a plain transfer/);
  });

  it("refuses one that pays nothing", () => {
    refused(v0([...budget, memo]), /doesn't pay Bags anything/);
  });

  it("refuses address lookup tables, which would hide where money goes", () => {
    const table = new AddressLookupTableAccount({
      key: Keypair.generate().publicKey,
      state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: [bags] }
    });
    refused(v0([pay(SOL)], payer, [table]), /address lookup tables/);
  });

  it("refuses something that isn't a transaction", () => {
    refused("not-base58-0OIl", /can't read/);
    refused(bs58.encode(Buffer.from("hello")), /can't read/);
  });
});

describe("Bags' payment transaction, paid in USDC", () => {
  const quoted = { maxUsdc: 299_000_000n, maxLamports: 0n };

  it("accepts USDC to Bags' own USDC account, opening it if needed", () => {
    const check = checkPaymentTransaction(input(v0([openUsdcAccount(), payUsdc(299_000_000n)]), quoted));
    assert.equal(check.usdc, 299_000_000n);
    assert.equal(check.lamports, 0n);
    assert.equal(check.rentLamports, 2_039_280n);
  });

  it("accepts the shape Bags' real USDC payments have on-chain: a legacy transaction with a compute budget", () => {
    const check = checkPaymentTransaction(input(legacy([...budget, openUsdcAccount(), payUsdc(299_000_000n)]), quoted));
    assert.equal(check.usdc, 299_000_000n);
    assert.equal(check.networkFeeLamports, 5_000n + 1_000n);
  });

  // An unpaid quote Bags really returned on 2026-11-26, for a made-up token and a throwaway payer that was never funded.
  const realQuote = {
    transaction:
      "L4Ue3akEN77AyWsLycRxKMJR2SiEkufwZCN6d5Exy7P261d3qBHsYqTai4nafQVDwk2opxPYgh8pVGep4S5awV33onWXX1yJ956dWFVnSSmeYeC47EhwHZECCLsqdPRov95AMQncdexo646np6bsjg1ZjKJNN1B5MyRRG4sTkyuxgRPa5c5E4dTqkXSMB9S36Z4kSNCfqXeu7N7g2AQenxPS9k7bgVzbzQhf47Sy5wxmTgPCsG1sbNQUPE9DfBfLmu764GZJvc3uQFaRjhXAWbVEqhZ4LAN9jenFNoVUEvdH9GWn6q19i7NAfHcgAKMjV3Pc7M2hucDKWrTsXv1cGUMSksQz4nJdLQB1eyGMcB8aspbBSuGE8VksqBgeucCyVzgowseJeden5NgXRZEnKoupi1ENcgkLejPcg32cizRGL8oJhH2zYdgmpNCiTwrg1F8UP6BXNeYdEhy7JccwASXrg3JkB5JaMGeYCFL9n7FomnUJaCJePJuaRY5JYFN3grzr9xSQuL34iHqoHpwgxRRYL6RFnkBrDSPi4pdu",
    payer: "9FAdEFfnfh4y22AmZjJWUSDjqoc3U71KZQ514yUwvzuA",
    recipient: "DEXpcAGLZu1iguWx4mHgsgnje2ffoWSnsYqN6tQo8FVR",
    maxLamports: 0n,
    maxPriorityFeeLamports: 10_000_000n,
    maxUsdc: 300_000_000n
  };

  it("accepts the payment Bags really sends: a compute budget, 300 USDC to its USDC account, the order id as a memo", () => {
    const check = checkPaymentTransaction(realQuote);
    assert.equal(check.usdc, 300_000_000n);
    assert.equal(check.lamports, 0n);
    assert.equal(check.networkFeeLamports, 5_000n + 16_650n); // 50,000 compute units at 0.333 lamports each
    assert.equal(check.rentLamports, 0n);
  });

  it("refuses that same payment against a lower quote, another payer or another recipient", () => {
    assert.throws(() => checkPaymentTransaction({ ...realQuote, maxUsdc: 299_000_000n }), /more USDC than Bags quoted/);
    assert.throws(() => checkPaymentTransaction({ ...realQuote, payer: attacker.toBase58() }), /would be paid for by/);
    assert.throws(() => checkPaymentTransaction({ ...realQuote, recipient: attacker.toBase58() }), /isn't Bags' USDC account/);
  });

  it("refuses USDC sent elsewhere, more than quoted, or a token account for someone else", () => {
    refused(v0([payUsdc(299_000_000n, attacker)]), /isn't Bags' USDC account/, quoted);
    refused(v0([payUsdc(300_000_000n)]), /more USDC than Bags quoted/, quoted);
    refused(v0([openUsdcAccount(attacker), payUsdc(299_000_000n)]), /opens a token account/, quoted);
  });

  it("refuses SOL on top of the USDC", () => {
    refused(v0([payUsdc(299_000_000n), pay(SOL)]), /sends SOL, but this order is paid in USDC/, quoted);
  });
});

describe("listing links", () => {
  it("reads one link per line, with or without a label", () => {
    assert.deepEqual(parseListingLinks("Website: https://example.com\nhttps://x.com/coin\n\nTelegram chat: https://t.me/coin"), [
      { url: "https://example.com", label: "Website" },
      { url: "https://x.com/coin" },
      { url: "https://t.me/coin", label: "Telegram chat" }
    ]);
  });

  it("refuses anything but https links, and too many", () => {
    assert.throws(() => parseListingLinks("Website: http://example.com"), /isn't an https link/);
    assert.throws(() => parseListingLinks("example.com"), /isn't an https link/);
    assert.throws(() => parseListingLinks("   "), /at least one link/);
    assert.throws(() => parseListingLinks(Array.from({ length: 7 }, (_, i) => `https://e.com/${i}`).join("\n")), /at most 6/);
  });
});

describe("listing images", () => {
  it("wants a square logo of at least 100×100", () => {
    assert.equal(listingImageProblem("icon", 512, 512), undefined);
    assert.match(listingImageProblem("icon", 800, 400) ?? "", /has to be square/);
    assert.match(listingImageProblem("icon", 64, 64) ?? "", /at least 100×100/);
  });

  it("wants a 3:1 banner at least 600 wide", () => {
    assert.equal(listingImageProblem("header", 1500, 500), undefined);
    assert.equal(listingImageProblem("header", 1280, 427), undefined);
    assert.match(listingImageProblem("header", 1000, 1000) ?? "", /has to be 3:1/);
    assert.match(listingImageProblem("header", 450, 150) ?? "", /at least 600 pixels wide/);
    assert.match(listingImageProblem("header", 0, 0) ?? "", /didn't say how big/);
  });
});

describe("DexScreener's orders for a token", () => {
  it("reads the newest profile order, in the shape the API returns today", () => {
    const body = {
      orders: [
        { type: "tokenAd", status: "approved", paymentTimestamp: 3 },
        { type: "tokenProfile", status: "rejected", paymentTimestamp: 1 },
        { type: "tokenProfile", status: "processing", paymentTimestamp: 2 }
      ],
      boosts: []
    };
    assert.equal(profileOrderStatus(body), "processing");
  });

  it("reads the older bare-array shape, and finds nothing when there's no profile order", () => {
    assert.equal(profileOrderStatus([{ type: "tokenProfile", status: "approved", paymentTimestamp: 1 }]), "approved");
    assert.equal(profileOrderStatus({ orders: [], boosts: [] }), undefined);
    assert.equal(profileOrderStatus(null), undefined);
    assert.equal(profileOrderStatus("oops"), undefined);
  });
});

describe("amounts", () => {
  it("shows SOL without trailing zeros", () => {
    assert.equal(formatSol(1_250_000_000n), "1.25");
    assert.equal(formatSol(3_000_000_000n), "3");
    assert.equal(formatSol(5_000n), "0.000005");
  });
});
