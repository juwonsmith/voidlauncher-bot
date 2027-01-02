// A Pump.fun launch with a group first buy: the launch, then the members' buys, in one bundle. Each member's buy is
// signed by their own wallet and pays into their own wallet. The launching wallet pays the network fees and Jito's tip.
import { createRequire } from "node:module";
import { type Connection, Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import { config } from "../config.js";
import { MEMBERS_PER_TRANSACTION, mostCharged, quoteInOrder, toLamports, type OpeningPrice } from "../groupBuy.js";
import { LaunchSentError, LaunchStoppedError, NonRetryableLaunchError } from "../launchErrors.js";
import { randomTipAccount, sendBundle, testBundle, type MemberOutcome, type SentBundle } from "./jitoBundle.js";
import { solanaConnection } from "./solanaLaunch.js";

const requireCommonJs = createRequire(import.meta.url);
const MAX_TRANSACTION_BYTES = 1232;
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/** Pump.fun's settings account, as its SDK reads it. */
export interface PumpGlobal {
  initialVirtualSolReserves: BN;
  initialVirtualTokenReserves: BN;
  initialRealTokenReserves: BN;
  tokenTotalSupply: BN;
  feeBasisPoints: BN;
  creatorFeeBasisPoints: BN;
}

export interface ReadyMember {
  id: number;
  name: string;
  keypair: Keypair;
  lamports: bigint;
}

/** What the launch needs from whoever keeps the list of members. */
export interface GroupBuyRun {
  /** Everyone who was left out since the run started. */
  readonly dropped: { name: string; reason: string }[];
  /** Everyone who can still pay and still fits the limits, in order. Asked again before every try. */
  ready(opening: OpeningPrice): Promise<ReadyMember[]>;
  /** Leaves someone out, because their buy wouldn't go through. */
  drop(member: ReadyMember, reason: string): Promise<void>;
  /** Called right before sending. If it fails, nothing is sent. */
  save(sent: { mint: string; launchSignature: string; lastValidBlockHeight: number; members: { id: number; tokens: bigint; signature: string }[] }): Promise<void>;
  /** What was sent can never land. */
  lost(launchSignature: string): Promise<void>;
}

export interface GroupBuyResult {
  launchSignature: string;
  members: { id: number; name: string; tokens: bigint; outcome: MemberOutcome }[];
  supply: bigint;
}

/** A signed launch, as prepared for an ordinary one. */
export interface PreparedLaunch {
  transaction: Transaction;
  latestBlockhash: { blockhash: string; lastValidBlockHeight: number };
  global: PumpGlobal;
  feeAccounts: PumpFeeAccounts;
}

/** Where Pump.fun's own fees go. It refuses a buy that names accounts it doesn't use any more. */
export interface PumpFeeAccounts {
  feeRecipient: PublicKey;
  buybackFeeRecipient: PublicKey;
}

/**
 * The fee accounts of the launch's own first buy, which the SDK reads live. For a buy on its own the SDK falls back on a
 * list inside the package, which goes out of date.
 */
export function feeAccountsOf(buy: TransactionInstruction): PumpFeeAccounts {
  return { feeRecipient: buy.keys[1].pubkey, buybackFeeRecipient: buy.keys.at(-1)!.pubkey };
}

export function openingPriceFrom(global: PumpGlobal): OpeningPrice {
  const big = (value: BN) => BigInt(value.toString());
  return {
    virtualSol: big(global.initialVirtualSolReserves),
    virtualTokens: big(global.initialVirtualTokenReserves),
    sellableTokens: big(global.initialRealTokenReserves),
    supply: big(global.tokenTotalSupply),
    feeBps: big(global.feeBasisPoints) + big(global.creatorFeeBasisPoints)
  };
}

/** Pump.fun's opening price, read live. */
export async function readOpeningPrice(connection: Connection = solanaConnection()): Promise<OpeningPrice> {
  const { OnlinePumpSdk } = requireCommonJs("@pump-fun/pump-sdk") as {
    OnlinePumpSdk: new (connection: Connection) => { fetchGlobal(): Promise<PumpGlobal> };
  };
  return openingPriceFrom(await new OnlinePumpSdk(connection).fetchGlobal());
}

export function tokenAccountOf(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()], ASSOCIATED_TOKEN_PROGRAM)[0];
}

/**
 * The members' buys, two to a transaction, signed. Each is for an exact number of tokens at no more than the amount
 * they picked plus the price room: they get that, or their buy fails and they keep their SOL.
 */
export async function buildMemberBuys(input: {
  mint: PublicKey;
  launcher: Keypair;
  members: ReadyMember[];
  tokens: bigint[];
  blockhash: string;
  tipLamports: bigint;
  feeAccounts: PumpFeeAccounts;
}): Promise<Transaction[]> {
  const { PumpSdk } = requireCommonJs("@pump-fun/pump-sdk") as {
    PumpSdk: new () => {
      getBuyInstructionRaw(args: { user: PublicKey; mint: PublicKey; creator: PublicKey; amount: BN; solAmount: BN } & PumpFeeAccounts): Promise<TransactionInstruction>;
    };
  };
  const sdk = new PumpSdk();
  const transactions: Transaction[] = [];
  for (let start = 0; start < input.members.length; start += MEMBERS_PER_TRANSACTION) {
    const pair = input.members.slice(start, start + MEMBERS_PER_TRANSACTION);
    const transaction = new Transaction();
    transaction.feePayer = input.launcher.publicKey;
    transaction.recentBlockhash = input.blockhash;
    for (const [offset, member] of pair.entries()) {
      const user = member.keypair.publicKey;
      transaction.add(
        createTokenAccountInstruction(user, input.mint),
        await sdk.getBuyInstructionRaw({
          user,
          mint: input.mint,
          creator: input.launcher.publicKey,
          amount: new BN(input.tokens[start + offset].toString()),
          solAmount: new BN(mostCharged(member.lamports).toString()),
          ...input.feeAccounts
        })
      );
    }
    // In the last transaction, so the tip is only paid when everything before it went through.
    if (start + MEMBERS_PER_TRANSACTION >= input.members.length) {
      transaction.add(
        SystemProgram.transfer({ fromPubkey: input.launcher.publicKey, toPubkey: new PublicKey(randomTipAccount()), lamports: input.tipLamports })
      );
    }
    const message = transaction.compileMessage();
    const size = 1 + 64 * message.header.numRequiredSignatures + message.serialize().length;
    if (size > MAX_TRANSACTION_BYTES) throw new NonRetryableLaunchError(`The group's buys are ${size} bytes, over Solana's ${MAX_TRANSACTION_BYTES}-byte limit.`);
    transaction.sign(input.launcher, ...pair.map((member) => member.keypair));
    transactions.push(transaction);
  }
  return transactions;
}

/** The member's own token account, paid for by them. Does nothing if it already exists. */
function createTokenAccountInstruction(owner: PublicKey, mint: PublicKey): TransactionInstruction {
  return {
    programId: ASSOCIATED_TOKEN_PROGRAM,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: tokenAccountOf(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false }
    ],
    data: Buffer.from([1])
  };
}

/**
 * Launches with the group. A try that can never land is followed by another, with balances read again. It never launches
 * without the group: if nobody is left, or no try lands, it stops and nobody has paid.
 */
export async function launchWithGroup(input: {
  label: string;
  mint: PublicKey;
  launcher: Keypair;
  firstBuyLamports: bigint;
  run: GroupBuyRun;
  /** Builds, signs and tests the launch itself, with a fresh blockhash. */
  prepare(): Promise<PreparedLaunch>;
}): Promise<GroupBuyResult> {
  const { label, mint, run } = input;
  let reason: string | undefined;
  for (let attempt = 1; attempt <= config.LAUNCH_MAX_ATTEMPTS; attempt += 1) {
    console.log(`[${label}] group first buy, try ${attempt}/${config.LAUNCH_MAX_ATTEMPTS}`);
    const prepared = await input.prepare();
    const opening = openingPriceFrom(prepared.global);
    const ready = await fitForSending(input, prepared, opening);
    const launchSignature = bs58.encode(prepared.transaction.signature!);
    const signatures = ready.transactions.map((transaction) => bs58.encode(transaction.signature!));
    const signatureOf = (index: number) => signatures[Math.floor(index / MEMBERS_PER_TRANSACTION)];
    const sent: SentBundle = {
      mint: mint.toBase58(),
      launchSignature,
      lastValidBlockHeight: prepared.latestBlockhash.lastValidBlockHeight,
      members: ready.members.map((member, index) => ({
        signature: signatureOf(index),
        tokenAccount: tokenAccountOf(member.keypair.publicKey, mint).toBase58()
      }))
    };

    await run.save({
      mint: sent.mint,
      launchSignature,
      lastValidBlockHeight: sent.lastValidBlockHeight,
      members: ready.members.map((member, index) => ({ id: member.id, tokens: ready.tokens[index], signature: signatureOf(index) }))
    });
    const outcome = await sendBundle(label, sent, [prepared.transaction, ...ready.transactions].map((transaction) => transaction.serialize()));
    console.log(`[${label}] bundle outcome: ${JSON.stringify(outcome)}`);

    if (outcome.launch === "landed") {
      return {
        launchSignature,
        supply: opening.supply,
        members: ready.members.map((member, index) => ({ id: member.id, name: member.name, tokens: ready.tokens[index], outcome: outcome.members[index] }))
      };
    }
    if (outcome.launch === "unknown") throw new LaunchSentError(`https://solscan.io/tx/${launchSignature}`, sent.mint, "sent together with the group first buy");
    await run.lost(launchSignature);
    if (outcome.launch === "failed") {
      throw new LaunchStoppedError(`The launch failed on-chain, so nobody in the group bought: ${outcome.reason}. Solscan: https://solscan.io/tx/${launchSignature}`);
    }
    reason = outcome.reason;
    if (attempt < config.LAUNCH_MAX_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, config.LAUNCH_RETRY_DELAY_MS));
  }
  throw new LaunchStoppedError(
    `The launch with the group didn't get picked up after ${config.LAUNCH_MAX_ATTEMPTS} tries. Nothing launched and nobody was charged.${reason ? ` (${reason})` : ""}`
  );
}

/** Builds the members' buys and tests the whole bundle, leaving out anyone whose buy doesn't pass. */
async function fitForSending(
  input: { label: string; mint: PublicKey; launcher: Keypair; firstBuyLamports: bigint; run: GroupBuyRun },
  prepared: PreparedLaunch,
  opening: OpeningPrice
): Promise<{ members: ReadyMember[]; tokens: bigint[]; transactions: Transaction[] }> {
  let members = await input.run.ready(opening);
  for (;;) {
    if (members.length === 0) {
      throw new NonRetryableLaunchError("Nobody in the group first buy can pay for their buy any more, so nothing was launched. You can launch without the group.");
    }
    const [, ...tokens] = quoteInOrder(opening, [input.firstBuyLamports, ...members.map((member) => member.lamports)]);
    const transactions = await buildMemberBuys({
      mint: input.mint,
      launcher: input.launcher,
      members,
      tokens,
      blockhash: prepared.latestBlockhash.blockhash,
      tipLamports: toLamports(config.JITO_TIP_SOL),
      feeAccounts: prepared.feeAccounts
    });
    const test = await testBundle([prepared.transaction, ...transactions].map((transaction) => transaction.serialize()));
    if (test.ok === true) return { members, tokens, transactions };
    if (test.ok === undefined) {
      // The launch itself was tested on its own, and a bundle that can't go through doesn't land, so this costs nothing.
      console.warn(`[${input.label}] the RPC can't test the bundle, sending it untested: ${test.reason}`);
      return { members, tokens, transactions };
    }
    console.warn(`[${input.label}] bundle test failed in transaction ${test.transaction + 1}: ${test.reason}`);
    // Two instructions per member, in order. Anything else isn't one member's doing.
    const index = (test.transaction - 1) * MEMBERS_PER_TRANSACTION + Math.floor((test.instruction ?? -1) / 2);
    const culprit = test.transaction > 0 && test.instruction !== undefined && test.instruction < MEMBERS_PER_TRANSACTION * 2 ? members[index] : undefined;
    if (!culprit) throw new NonRetryableLaunchError(`The launch with the group didn't pass its test run, so nothing was sent: ${test.reason}`);
    await input.run.drop(culprit, "Their buy didn't pass the test run.");
    members = members.filter((member) => member !== culprit);
  }
}
