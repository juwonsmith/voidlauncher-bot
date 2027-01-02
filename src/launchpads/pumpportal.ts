import { downloadImage } from "./imageFetch.js";
import {
  ComputeBudgetProgram,
  type Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  type TransactionInstruction,
  VersionedTransaction
} from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import { createRequire } from "node:module";
import nacl from "tweetnacl";
import { config } from "../config.js";
import { customCaFeeSol, customCaKeypairProblem, describeCustomCa } from "../customCa.js";
import {
  consumeVanityMint,
  getCustomCaOrder,
  listAbandonedVanityMints,
  markCustomCaOrderUsed,
  markVanityMintUsed,
  quarantineVanityMint,
  releaseCustomCaOrder,
  releaseVanityMint,
  reopenCustomCaOrder,
  reserveCustomCaOrder
} from "../db.js";
import { feeRecipients } from "../feeShares.js";
import { toLamports } from "../groupBuy.js";
import { LaunchSentError, LaunchStoppedError, NonRetryableLaunchError } from "../launchErrors.js";
import { effectiveFeeShares } from "../launchSettings.js";
import { imageValidationSummary, validateImageFile } from "../imageValidation.js";
import type { LaunchResult, Proposal } from "../types.js";
import { decryptMintSecret, getSolBalance, readPoolMintSecret } from "../wallets.js";
import { feeAccountsOf, launchWithGroup, type GroupBuyRun, type PreparedLaunch } from "./groupBuyLaunch.js";
import {
  accountExists,
  broadcastSolanaLaunch,
  confirmSolanaLaunch,
  confirmSolanaTransaction,
  getSignatureStatus,
  solanaConnection
} from "./solanaLaunch.js";

type PumpSdkPackage = {
  getBuyTokenAmountFromSolAmount: (args: {
    global: unknown;
    feeConfig: unknown;
    mintSupply: unknown;
    bondingCurve: unknown;
    amount: BN;
  }) => BN;
  OnlinePumpSdk: new (connection: Connection) => { fetchGlobal: () => Promise<PreparedLaunch["global"]> };
  PumpSdk: new () => {
    createAndBuyInstructions: (args: Record<string, unknown>) => Promise<unknown[]>;
    createSharingConfigWithSocialRecipients: (args: Record<string, unknown>) => Promise<unknown[]>;
  };
  feeSharingConfigPda: (mint: PublicKey) => PublicKey;
};

const PUMPPORTAL_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 60_000;
/** No new attempt starts after this long. */
const RETRY_BUDGET_MS = 90_000;

interface PinataResponse {
  data?: {
    cid?: string;
  };
}

interface PumpPortalResponse {
  signature?: string;
  error?: string;
}

interface MintKeypair {
  publicKey?: Uint8Array;
  secretKeyBase58: string;
  address: string;
  source: "random" | "pool" | "custom";
  poolId?: number;
  customProposalId?: number;
}

interface FeeSharingResult {
  signature?: string;
  url?: string;
  error?: string;
}

export interface PlatformFeeResult {
  signature?: string;
  url?: string;
  error?: string;
}


// The SDK's ESM build is plain .js in a package without "type": "module", which Node only loads from 20.19/22.7 on
// (Render runs 20.18). Its CommonJS build loads on any version and shares @solana/web3.js with the bot, since that
// package has no separate ESM entry for Node.
const requireCommonJs = createRequire(import.meta.url);

export async function loadPumpSdk(): Promise<PumpSdkPackage> {
  return requireCommonJs("@pump-fun/pump-sdk") as PumpSdkPackage;
}

export async function launchWithPumpPortal(proposal: Proposal): Promise<LaunchResult> {
  if (proposal.launchpad === "pumpfun") {
    if (!config.PUMPFUN_SIGNER_PRIVATE_KEY) {
      throw new Error("PUMPFUN_SIGNER_PRIVATE_KEY is required for Pump.fun SDK launches outside group wallets.");
    }
    return launchWithPumpFunSdk(proposal, config.PUMPFUN_SIGNER_PRIVATE_KEY);
  }

  if (!config.PUMPPORTAL_API_KEY) {
    throw new Error("PUMPPORTAL_API_KEY is required for Bonk launches when DRY_RUN=false.");
  }
  return launchWithPumpPortalApiKey(proposal, config.PUMPPORTAL_API_KEY);
}

export async function launchWithPumpPortalApiKey(proposal: Proposal, pumpPortalApiKey: string): Promise<LaunchResult> {
  if (!proposal.image) {
    throw new Error("An image URL is required for launch metadata.");
  }

  if (proposal.launchpad === "bonk") {
    return launchBonkWithFreshMints(proposal, pumpPortalApiKey);
  }

  if (proposal.launchpad === "pumpfun") {
    throw new Error("Pump.fun launches now use the official Pump.fun SDK. Use group wallet launch or set PUMPFUN_SIGNER_PRIVATE_KEY.");
  }

  const mintKeypair = await getMintKeypair(proposal);

  try {
    console.log(`[launch:${proposal.id}] preparing metadata for ${proposal.launchpad}`);
    const metadataUri = await uploadPumpMetadataToPinata(proposal);

    console.log(`[launch:${proposal.id}] metadata ready: ${metadataUri}`);
    const signature = await sendCreateWithRetries(proposal, mintKeypair, metadataUri, pumpPortalApiKey);
    await settleMint(mintKeypair);

    return {
      launchpad: proposal.launchpad,
      dryRun: false,
      mint: mintKeypair.address,
      signature,
      explorerUrl: solscanUrl(signature, mintKeypair.address),
      metadataUri,
      message: `Launched ${proposal.name} ($${proposal.symbol}).`
    };
  } catch (error) {
    await settleMint(mintKeypair, error);
    throw error;
  }
}

export async function launchWithPumpFunSdk(
  proposal: Proposal,
  signerSecretKeyBase58: string,
  signerAddress?: string,
  /** Members who buy as it launches. Without them it's an ordinary launch. */
  groupBuy?: GroupBuyRun
): Promise<LaunchResult> {
  if (!proposal.image) {
    throw new Error("An image URL is required for Pump.fun metadata.");
  }
  if (proposal.launchpad !== "pumpfun") {
    throw new Error("Official Pump.fun SDK launch only supports Pump.fun proposals.");
  }

  const signerKeypair = Keypair.fromSecretKey(bs58.decode(signerSecretKeyBase58));
  if (signerAddress && signerKeypair.publicKey.toBase58() !== signerAddress) {
    throw new Error("Signer wallet secret does not match wallet address.");
  }

  await assertLocalWalletFunded(
    signerKeypair.publicKey.toBase58(),
    proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL,
    priorityFeeForLaunchpad(proposal.launchpad),
    customCaFeeSol(proposal)
  );
  pumpFunFeeRecipients(proposal, signerKeypair.publicKey);

  const mintKeypair = await getMintKeypair(proposal);
  const mintSigner = Keypair.fromSecretKey(bs58.decode(mintKeypair.secretKeyBase58));

  try {
    console.log(`[launch:${proposal.id}] preparing Pump.fun SDK metadata`);
    const metadataUri = await uploadPumpMetadataToPinata(proposal);
    console.log(`[launch:${proposal.id}] metadata ready: ${metadataUri}`);

    const group = groupBuy
      ? await launchWithGroup({
          label: `launch:${proposal.id}`,
          mint: mintSigner.publicKey,
          launcher: signerKeypair,
          firstBuyLamports: toLamports(proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL),
          run: groupBuy,
          prepare: () => buildPumpFunSdkCreate(proposal, signerKeypair, mintSigner, mintKeypair, metadataUri)
        })
      : undefined;
    const signature =
      group?.launchSignature ?? (await sendPumpFunSdkCreateWithRetries(proposal, signerKeypair, mintSigner, mintKeypair, metadataUri));
    const feeSharing: FeeSharingResult = await configurePumpFunFeeSharingIfEnabled(proposal, signerKeypair, mintSigner.publicKey).catch(
      (error) => ({ error: errorMessage(error) })
    );
    const platformFee: PlatformFeeResult = await sendPlatformFeeIfEnabled(
      signerSecretKeyBase58,
      signerKeypair.publicKey.toBase58(),
      customCaFeeSol(proposal)
    ).catch((error): PlatformFeeResult => ({ error: errorMessage(error) }));
    await settleMint(mintKeypair);

    return {
      launchpad: proposal.launchpad,
      dryRun: false,
      mint: mintKeypair.address,
      signature,
      explorerUrl: `https://solscan.io/tx/${signature}`,
      metadataUri,
      feeSharingSignature: feeSharing.signature,
      feeSharingUrl: feeSharing.url,
      feeSharingError: feeSharing.error,
      platformFeeSignature: platformFee.signature,
      platformFeeUrl: platformFee.url,
      platformFeeError: platformFee.error,
      groupBuy: group && { members: group.members, supply: group.supply, dropped: groupBuy!.dropped },
      message: `Launched ${proposal.name} ($${proposal.symbol}).`
    };
  } catch (error) {
    await settleMint(mintKeypair, error);
    throw error;
  }
}

async function launchBonkWithFreshMints(proposal: Proposal, pumpPortalApiKey: string): Promise<LaunchResult> {
  console.log(`[launch:${proposal.id}] preparing metadata for bonk`);
  const metadataUri = await uploadBonkMetadata(proposal);
  console.log(`[launch:${proposal.id}] metadata ready: ${metadataUri}`);

  let lastError: unknown;

  for (let attempt = 1; attempt <= config.LAUNCH_MAX_ATTEMPTS; attempt += 1) {
    const mintKeypair = await getMintKeypair(proposal);

    try {
      console.log(`[launch:${proposal.id}] sending Bonk create request (${attempt}/${config.LAUNCH_MAX_ATTEMPTS})`);
      const signature = await createAndConfirm(proposal, mintKeypair, metadataUri, pumpPortalApiKey);
      await settleMint(mintKeypair);

      return {
        launchpad: proposal.launchpad,
        dryRun: false,
        mint: mintKeypair.address,
        signature,
        explorerUrl: solscanUrl(signature, mintKeypair.address),
        metadataUri,
        message: `Launched ${proposal.name} ($${proposal.symbol}).`
      };
    } catch (error) {
      await settleMint(mintKeypair, error);
      // Only a create that PumpPortal refused gets here again with a fresh mint. One that went out never does.
      if (error instanceof LaunchStoppedError) throw error;
      lastError = error;
      console.warn(
        `[launch:${proposal.id}] Bonk launch attempt ${attempt}/${config.LAUNCH_MAX_ATTEMPTS} failed with mint ${
          mintKeypair.address
        }: ${errorMessage(error)}`
      );
      if (attempt < config.LAUNCH_MAX_ATTEMPTS) await delay(config.LAUNCH_RETRY_DELAY_MS);
    }
  }

  throw new Error(`Bonk launch failed after ${config.LAUNCH_MAX_ATTEMPTS} fresh mint attempts: ${errorMessage(lastError)}`);
}

export async function launchWithPumpPortalLocal(
  proposal: Proposal,
  signerSecretKeyBase58: string,
  signerAddress: string
): Promise<LaunchResult> {
  if (!proposal.image) {
    throw new Error("An image URL is required for launch metadata.");
  }

  const signerKeypair = Keypair.fromSecretKey(bs58.decode(signerSecretKeyBase58));
  if (signerKeypair.publicKey.toBase58() !== signerAddress) {
    throw new Error("Signer wallet secret does not match wallet address.");
  }
  await assertLocalWalletFunded(
    signerAddress,
    proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL,
    priorityFeeForLaunchpad(proposal.launchpad),
    customCaFeeSol(proposal)
  );

  const mintKeypair = await getMintKeypair(proposal);
  const mintSigner = Keypair.fromSecretKey(bs58.decode(mintKeypair.secretKeyBase58));

  try {
    console.log(`[launch:${proposal.id}] preparing metadata for local ${proposal.launchpad}`);
    const metadataUri =
      proposal.launchpad === "bonk" ? await uploadBonkMetadata(proposal) : await uploadPumpMetadataToPinata(proposal);

    const signature = await sendLocalCreateWithRetries(proposal, signerKeypair, mintSigner, mintKeypair, metadataUri);
    const platformFee: PlatformFeeResult = await sendPlatformFeeIfEnabled(
      signerSecretKeyBase58,
      signerKeypair.publicKey.toBase58(),
      customCaFeeSol(proposal)
    ).catch((error): PlatformFeeResult => ({ error: errorMessage(error) }));
    await settleMint(mintKeypair);

    return {
      launchpad: proposal.launchpad,
      dryRun: false,
      mint: mintKeypair.address,
      signature,
      explorerUrl: `https://solscan.io/tx/${signature}`,
      metadataUri,
      platformFeeSignature: platformFee.signature,
      platformFeeUrl: platformFee.url,
      platformFeeError: platformFee.error,
      message: `Launched ${proposal.name} ($${proposal.symbol}).`
    };
  } catch (error) {
    await settleMint(mintKeypair, error);
    throw error;
  }
}

async function assertLocalWalletFunded(
  address: string,
  devBuySol: number,
  priorityFeeSol: number,
  extraFeeSol = 0
): Promise<void> {
  validatePlatformFeeConfig(extraFeeSol);
  const balance = await getSolBalance(address);
  const platformFeeSol = configuredPlatformFeeSol() + extraFeeSol;
  const required = devBuySol + priorityFeeSol + platformFeeSol + config.LOCAL_LAUNCH_MIN_SOL_BUFFER;
  if (balance < required) {
    throw new NonRetryableLaunchError(
      `Local launch wallet needs more SOL. Balance: ${balance.toFixed(6)} SOL. ` +
        `Required minimum: ${required.toFixed(6)} SOL (${devBuySol} dev buy + ${platformFeeSol} platform fee + fees/rent buffer). ` +
        `Fund this wallet, or lower DevBuySol. Address: ${address}`
    );
  }
}

/** Sends the platform fee plus any extra fee (such as a custom CA fee) to the treasury in one transfer. */
export async function sendPlatformFeeIfEnabled(
  signerSecretKeyBase58: string,
  signerAddress?: string,
  extraFeeSol = 0
): Promise<PlatformFeeResult> {
  const platformFeeSol = configuredPlatformFeeSol() + Math.max(0, extraFeeSol);
  if (platformFeeSol <= 0) return {};

  const treasury = platformTreasuryPublicKey();
  const signerKeypair = Keypair.fromSecretKey(bs58.decode(signerSecretKeyBase58));
  if (signerAddress && signerKeypair.publicKey.toBase58() !== signerAddress) {
    throw new Error("Platform fee signer secret does not match wallet address.");
  }

  const connection = solanaConnection();
  const lamports = Math.round(platformFeeSol * LAMPORTS_PER_SOL);
  const transaction = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: signerKeypair.publicKey,
      toPubkey: treasury,
      lamports
    })
  );
  transaction.feePayer = signerKeypair.publicKey;
  const latestBlockhash = await connection.getLatestBlockhash("confirmed");
  transaction.recentBlockhash = latestBlockhash.blockhash;
  transaction.sign(signerKeypair);

  const signature = bs58.encode(transaction.signature!);
  await broadcastSolanaLaunch(connection, transaction.serialize(), "The platform fee");
  await confirmSolanaTransaction(signature, "The platform fee");
  return { signature, url: `https://solscan.io/tx/${signature}` };
}

function configuredPlatformFeeSol(): number {
  return config.PLATFORM_FEE_SOL > 0 ? config.PLATFORM_FEE_SOL : 0;
}

function validatePlatformFeeConfig(extraFeeSol = 0): void {
  if (configuredPlatformFeeSol() + extraFeeSol <= 0) return;
  platformTreasuryPublicKey();
}

function platformTreasuryPublicKey(): PublicKey {
  if (!config.PLATFORM_TREASURY_WALLET) {
    throw new NonRetryableLaunchError("PLATFORM_TREASURY_WALLET is required when PLATFORM_FEE_SOL is greater than 0.");
  }

  try {
    return new PublicKey(config.PLATFORM_TREASURY_WALLET);
  } catch {
    throw new NonRetryableLaunchError("PLATFORM_TREASURY_WALLET must be a valid Solana wallet address.");
  }
}

function priorityFeeForLaunchpad(launchpad: Proposal["launchpad"]): number {
  if (launchpad === "bonk") return Math.max(config.DEFAULT_PRIORITY_FEE_SOL, 0.0005);
  return config.DEFAULT_PRIORITY_FEE_SOL;
}

async function sendLocalCreateWithRetries(
  proposal: Proposal,
  signerKeypair: Keypair,
  mintSigner: Keypair,
  mintKeypair: MintKeypair,
  metadataUri: string
): Promise<string> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= config.LAUNCH_MAX_ATTEMPTS; attempt += 1) {
    try {
      console.log(`[launch:${proposal.id}] requesting local transaction (${attempt}/${config.LAUNCH_MAX_ATTEMPTS})`);
      const signature = await sendLocalCreateRequest(proposal, signerKeypair, mintSigner, mintKeypair, metadataUri);
      console.log(`[launch:${proposal.id}] local launch signature: ${signature}`);
      await confirmSolanaLaunch(proposal.id, { signature, mint: mintKeypair.address });
      return signature;
    } catch (error) {
      if (error instanceof LaunchStoppedError) throw error;
      lastError = error;
      console.warn(
        `[launch:${proposal.id}] local launch attempt ${attempt}/${config.LAUNCH_MAX_ATTEMPTS} failed: ${errorMessage(
          error
        )}`
      );
      if (attempt < config.LAUNCH_MAX_ATTEMPTS) await delay(config.LAUNCH_RETRY_DELAY_MS);
    }
  }

  throw new Error(`Local launch failed after ${config.LAUNCH_MAX_ATTEMPTS} attempts: ${errorMessage(lastError)}`);
}

async function sendPumpFunSdkCreateWithRetries(
  proposal: Proposal,
  signerKeypair: Keypair,
  mintSigner: Keypair,
  mintKeypair: MintKeypair,
  metadataUri: string
): Promise<string> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= config.LAUNCH_MAX_ATTEMPTS; attempt += 1) {
    try {
      console.log(`[launch:${proposal.id}] sending Pump.fun SDK create (${attempt}/${config.LAUNCH_MAX_ATTEMPTS})`);
      const signature = await sendPumpFunSdkCreateRequest(proposal, signerKeypair, mintSigner, mintKeypair, metadataUri);
      console.log(`[launch:${proposal.id}] Pump.fun SDK launch signature: ${signature}`);
      await confirmSolanaLaunch(proposal.id, { signature, mint: mintKeypair.address });
      return signature;
    } catch (error) {
      if (error instanceof LaunchStoppedError) throw error;
      lastError = error;
      console.warn(
        `[launch:${proposal.id}] Pump.fun SDK attempt ${attempt}/${config.LAUNCH_MAX_ATTEMPTS} failed: ${errorMessage(
          error
        )}`
      );
      if (attempt < config.LAUNCH_MAX_ATTEMPTS) await delay(config.LAUNCH_RETRY_DELAY_MS);
    }
  }

  throw new Error(`Pump.fun SDK launch failed after ${config.LAUNCH_MAX_ATTEMPTS} attempts: ${errorMessage(lastError)}`);
}

async function sendPumpFunSdkCreateRequest(
  proposal: Proposal,
  signerKeypair: Keypair,
  mintSigner: Keypair,
  mintKeypair: MintKeypair,
  metadataUri: string
): Promise<string> {
  const { transaction } = await buildPumpFunSdkCreate(proposal, signerKeypair, mintSigner, mintKeypair, metadataUri);
  const signature = bs58.encode(transaction.signature!);
  await broadcastSolanaLaunch(solanaConnection(), transaction.serialize(), proposal.id);
  return signature;
}

/** The launch with its first buy: built, signed and tested, but not sent. */
async function buildPumpFunSdkCreate(
  proposal: Proposal,
  signerKeypair: Keypair,
  mintSigner: Keypair,
  mintKeypair: MintKeypair,
  metadataUri: string
): Promise<PreparedCreateTransaction & PreparedLaunch> {
  const mintAddress = mintSigner.publicKey.toBase58();
  if (mintAddress !== mintKeypair.address) {
    throw new Error(`Prepared mint address mismatch: ${mintKeypair.address} != ${mintAddress}.`);
  }

  const { getBuyTokenAmountFromSolAmount, OnlinePumpSdk, PumpSdk } = await loadPumpSdk();
  const connection = solanaConnection();
  const onlineSdk = new OnlinePumpSdk(connection);
  const sdk = new PumpSdk();
  const global = await onlineSdk.fetchGlobal();
  const devBuyLamports = Math.round((proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL) * LAMPORTS_PER_SOL);
  const solAmount = new BN(devBuyLamports);
  const tokenAmount = getBuyTokenAmountFromSolAmount({
    global,
    feeConfig: null,
    mintSupply: null,
    bondingCurve: null,
    amount: solAmount
  });

  // Always without cashback, whatever an older idea says: Pump.fun refuses it (see launchSettings.ts).
  const createInstructions = await sdk.createAndBuyInstructions({
    global,
    mint: mintSigner.publicKey,
    name: proposal.name,
    symbol: proposal.symbol,
    uri: metadataUri,
    creator: signerKeypair.publicKey,
    user: signerKeypair.publicKey,
    solAmount,
    amount: tokenAmount
  });

  const prepared = await preparePumpFunCreateTransaction(
    connection,
    createInstructions as Parameters<Transaction["add"]>,
    signerKeypair,
    mintSigner,
    priorityFeeForLaunchpad(proposal.launchpad)
  );
  const { priorityFee } = prepared;
  console.log(
    priorityFee
      ? `[launch:${proposal.id}] priority fee ${priorityFee.sol} SOL (${priorityFee.microLamports} microLamports/CU, limit ${priorityFee.unitLimit} CU)`
      : `[launch:${proposal.id}] no room for a priority fee in this create transaction; sending without one`
  );
  // The first buy is the last instruction.
  return { ...prepared, global, feeAccounts: feeAccountsOf((createInstructions as TransactionInstruction[]).at(-1)!) };
}

const MAX_TRANSACTION_BYTES = 1232;

export interface PreparedCreateTransaction {
  transaction: Transaction;
  latestBlockhash: { blockhash: string; lastValidBlockHeight: number };
  priorityFee?: { sol: number; microLamports: number; unitLimit: number };
}

/**
 * Builds, signs and simulates the Pump.fun create+buy transaction, adding a priority fee when it fits in
 * Solana's 1,232-byte limit. A coin whose name, ticker and metadata link leave no room for it goes out without one.
 */
export async function preparePumpFunCreateTransaction(
  connection: Connection,
  instructions: Parameters<Transaction["add"]>,
  feePayer: Keypair,
  mintSigner: Keypair,
  priorityFeeSol: number
): Promise<PreparedCreateTransaction> {
  const latestBlockhash = await connection.getLatestBlockhash("confirmed");
  const build = (...computeBudget: Parameters<Transaction["add"]>) => {
    const transaction = new Transaction().add(...computeBudget, ...instructions);
    transaction.feePayer = feePayer.publicKey;
    transaction.recentBlockhash = latestBlockhash.blockhash;
    return transaction;
  };

  const base = build();
  const baseSize = signedSize(base);
  if (baseSize > MAX_TRANSACTION_BYTES) {
    throw new NonRetryableLaunchError(
      `Pump.fun create transaction is ${baseSize} bytes, over Solana's ${MAX_TRANSACTION_BYTES}-byte limit. ` +
        "Shorten the coin name or ticker."
    );
  }
  base.sign(feePayer, mintSigner);

  const simulation = await connection.simulateTransaction(base);
  if (simulation.value.err) {
    throw new NonRetryableLaunchError(
      `Pump.fun SDK simulation failed: ${JSON.stringify(simulation.value.err)}${
        simulation.value.logs?.length ? ` | logs: ${simulation.value.logs.slice(-8).join(" | ")}` : ""
      }`
    );
  }

  // A limit just above the simulated usage (~190k CU) buys more priority per unit for the same fee.
  const unitsConsumed = simulation.value.unitsConsumed;
  const unitLimit = unitsConsumed ? Math.min(1_400_000, Math.ceil(unitsConsumed * 1.1) + 1_000) : 450_000;
  const microLamports = Math.ceil((priorityFeeSol * LAMPORTS_PER_SOL * 1_000_000) / unitLimit);
  const prioritized = build(
    ComputeBudgetProgram.setComputeUnitLimit({ units: unitLimit }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports })
  );
  if (signedSize(prioritized) > MAX_TRANSACTION_BYTES) return { transaction: base, latestBlockhash };

  prioritized.sign(feePayer, mintSigner);
  return { transaction: prioritized, latestBlockhash, priorityFee: { sol: priorityFeeSol, microLamports, unitLimit } };
}

/** Wire size once signed: a 1-byte signature count, 64 bytes per required signature, then the message. */
function signedSize(transaction: Transaction): number {
  const message = transaction.compileMessage();
  return 1 + message.header.numRequiredSignatures * 64 + message.serialize().length;
}

async function configurePumpFunFeeSharingIfEnabled(
  proposal: Proposal,
  signerKeypair: Keypair,
  mint: PublicKey
): Promise<FeeSharingResult> {
  const shareholders = pumpFunFeeRecipients(proposal, signerKeypair.publicKey);
  if (shareholders.length === 0) return {};

  const { PumpSdk } = await loadPumpSdk();
  const connection = solanaConnection();
  const sdk = new PumpSdk();
  const instructions = await sdk.createSharingConfigWithSocialRecipients({
    creator: signerKeypair.publicKey,
    mint,
    pool: null,
    newShareholders: shareholders.map((shareholder) => ({
      address: shareholder.address,
      shareBps: shareholder.shareBps
    }))
  });

  const transaction = new Transaction().add(...(instructions as Parameters<Transaction["add"]>));
  transaction.feePayer = signerKeypair.publicKey;
  const latestBlockhash = await connection.getLatestBlockhash("confirmed");
  transaction.recentBlockhash = latestBlockhash.blockhash;
  transaction.sign(signerKeypair);

  const signature = bs58.encode(transaction.signature!);
  await broadcastSolanaLaunch(connection, transaction.serialize(), "The fee sharing setup");
  await confirmSolanaTransaction(signature, "The fee sharing setup");
  return { signature, url: `https://solscan.io/tx/${signature}` };
}

/**
 * Sets up fee sharing for a coin that launched without it going through. Does nothing when it's already set up, which
 * also covers an earlier try that landed without the bot hearing about it.
 */
export async function retryPumpFunFeeSharing(
  proposal: Proposal,
  signerSecretKeyBase58: string,
  mintAddress: string
): Promise<FeeSharingResult & { alreadySet?: boolean }> {
  const mint = new PublicKey(mintAddress);
  const { feeSharingConfigPda } = await loadPumpSdk();
  if (await accountExists(feeSharingConfigPda(mint).toBase58())) return { alreadySet: true };
  return configurePumpFunFeeSharingIfEnabled(proposal, Keypair.fromSecretKey(bs58.decode(signerSecretKeyBase58)), mint);
}

/** Who gets the coin's creator fees. Checked before launching: Pump.fun would only refuse it once the coin is out. */
function pumpFunFeeRecipients(proposal: Proposal, creator: PublicKey): Array<{ address: PublicKey; shareBps: number }> {
  try {
    return feeRecipients(effectiveFeeShares(proposal), creator);
  } catch (error) {
    throw new NonRetryableLaunchError(`The fee sharing on this launch isn't valid: ${errorMessage(error)}`);
  }
}

async function sendLocalCreateRequest(
  proposal: Proposal,
  signerKeypair: Keypair,
  mintSigner: Keypair,
  mintKeypair: MintKeypair,
  metadataUri: string
): Promise<string> {
  const mintAddress = mintSigner.publicKey.toBase58();
  if (mintAddress !== mintKeypair.address) {
    throw new Error(`Prepared mint address mismatch: ${mintKeypair.address} != ${mintAddress}.`);
  }
  const payload = {
    publicKey: signerKeypair.publicKey.toBase58(),
    action: "create",
    tokenMetadata: {
      name: proposal.name,
      symbol: proposal.symbol,
      uri: metadataUri
    },
    mint: mintAddress,
    denominatedInSol: "true",
    amount: proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL,
    slippage: config.DEFAULT_SLIPPAGE_PERCENT,
    priorityFee: priorityFeeForLaunchpad(proposal.launchpad),
    pool: proposal.launchpad === "bonk" ? "bonk" : "pump",
  };

  console.log(
    `[launch:${proposal.id}] local create payload: ${JSON.stringify({
      publicKey: payload.publicKey,
      action: payload.action,
      tokenMetadata: payload.tokenMetadata,
      mint: payload.mint,
      denominatedInSol: payload.denominatedInSol,
      amount: payload.amount,
      slippage: payload.slippage,
      priorityFee: payload.priorityFee,
      pool: payload.pool,
      quoteMint: "quoteMint" in payload ? payload.quoteMint : undefined
    })}`
  );

  const response = await retryFetch("PumpPortal local create request", () =>
    fetch("https://pumpportal.fun/api/trade-local", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(PUMPPORTAL_TIMEOUT_MS)
    })
  );

  if (!response.ok) {
    const body = await response.text().catch(() => response.statusText);
    const detail = response.statusText && response.statusText !== "Bad Request" ? response.statusText : body;
    if (response.status === 400) {
      throw new NonRetryableLaunchError(
        `PumpPortal local create rejected the request: ${detail || "Bad Request"}. ` +
          "PumpPortal only supports Bonk token creation through the Lightning API."
      );
    }
    throw new Error(`PumpPortal local launch failed: ${response.status} ${detail || response.statusText}`);
  }

  const txBytes = new Uint8Array(await response.arrayBuffer());
  const transaction = VersionedTransaction.deserialize(txBytes);
  transaction.sign([mintSigner, signerKeypair]);

  const connection = solanaConnection();
  await broadcastSolanaLaunch(connection, transaction.serialize(), proposal.id);
  return bs58.encode(transaction.signatures[0]);
}

async function sendCreateWithRetries(
  proposal: Proposal,
  mintKeypair: MintKeypair,
  metadataUri: string,
  pumpPortalApiKey: string
): Promise<string | undefined> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= config.LAUNCH_MAX_ATTEMPTS; attempt += 1) {
    try {
      console.log(`[launch:${proposal.id}] sending create request (${attempt}/${config.LAUNCH_MAX_ATTEMPTS})`);
      return await createAndConfirm(proposal, mintKeypair, metadataUri, pumpPortalApiKey);
    } catch (error) {
      if (error instanceof LaunchStoppedError) throw error;

      lastError = error;
      console.warn(
        `[launch:${proposal.id}] launch attempt ${attempt}/${config.LAUNCH_MAX_ATTEMPTS} failed: ${errorMessage(error)}`
      );

      if (attempt < config.LAUNCH_MAX_ATTEMPTS) {
        await delay(config.LAUNCH_RETRY_DELAY_MS);
      }
    }
  }

  throw new Error(`Launch failed after ${config.LAUNCH_MAX_ATTEMPTS} attempts: ${errorMessage(lastError)}`);
}

/**
 * One launch through PumpPortal, which signs and sends it. Any error other than LaunchStoppedError means PumpPortal
 * refused it, so nothing went out. The signature is missing when only the coin itself shows that it landed.
 */
async function createAndConfirm(
  proposal: Proposal,
  mintKeypair: MintKeypair,
  metadataUri: string,
  pumpPortalApiKey: string
): Promise<string | undefined> {
  const sent = await sendCreateRequest(proposal, mintKeypair, metadataUri, pumpPortalApiKey);
  console.log(`[launch:${proposal.id}] launch signature: ${sent.signature ?? `unknown (${sent.detail})`}`);
  await confirmSolanaLaunch(proposal.id, { ...sent, mint: mintKeypair.address });
  return sent.signature;
}

async function sendCreateRequest(
  proposal: Proposal,
  mintKeypair: MintKeypair,
  metadataUri: string,
  pumpPortalApiKey: string
): Promise<{ signature?: string; detail?: string }> {
  const payload = {
    action: "create",
    tokenMetadata: {
      name: proposal.name,
      symbol: proposal.symbol,
      uri: metadataUri
    },
    mint: mintKeypair.secretKeyBase58,
    denominatedInSol: "true",
    amount: proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL,
    slippage: config.DEFAULT_SLIPPAGE_PERCENT,
    priorityFee: priorityFeeForLaunchpad(proposal.launchpad),
    pool: proposal.launchpad === "bonk" ? "bonk" : "pump",
  };

  console.log(
    `[launch:${proposal.id}] PumpPortal create payload: ${JSON.stringify({
      action: payload.action,
      tokenMetadata: payload.tokenMetadata,
      mint: mintKeypair.address,
      denominatedInSol: payload.denominatedInSol,
      amount: payload.amount,
      slippage: payload.slippage,
      priorityFee: payload.priorityFee,
      pool: payload.pool,
      quoteMint: "quoteMint" in payload ? payload.quoteMint : undefined
    })}`
  );

  // Not retried here: when the answer gets lost, PumpPortal may already have launched the coin.
  let response: Response;
  let responseText: string;
  try {
    response = await fetch(`https://pumpportal.fun/api/trade?api-key=${encodeURIComponent(pumpPortalApiKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(PUMPPORTAL_TIMEOUT_MS)
    });
    responseText = await response.text();
  } catch (error) {
    return { detail: `no answer from PumpPortal: ${errorMessage(error)}` };
  }

  const body = parsePumpPortalResponse(responseText);
  if (body.signature) return { signature: body.signature };

  const detail = body.error ?? "";
  if (detail.includes("sufficient quoteMint tokens")) {
    throw new NonRetryableLaunchError(
      "PumpPortal says the launch wallet does not have enough quoteMint tokens. " +
        "For SOL-funded Bonk launches, quoteMint must be omitted from the create request."
    );
  }
  const summary = `PumpPortal answered ${response.status} ${response.statusText}`.trim() + (detail ? `: ${detail.slice(0, 500)}` : "");
  // A 4xx, or an error about the request itself, is a refusal. A server error or an answer that says neither isn't.
  const refused =
    (response.status >= 400 && response.status < 500 && response.status !== 408) || /insufficient|not enough|invalid|simulation failed|custom program error/i.test(detail);
  if (refused) throw new Error(detail || summary);
  return { detail: summary };
}

function solscanUrl(signature: string | undefined, mint: string): string {
  return signature ? `https://solscan.io/tx/${signature}` : `https://solscan.io/token/${mint}`;
}

function parsePumpPortalResponse(text: string): PumpPortalResponse {
  try {
    // Read defensively: a reply of an unexpected shape must not look like a refusal, which would launch again.
    const body = JSON.parse(text) as Record<string, unknown> | null;
    const errors = [body?.error, body?.errors].flat().filter(Boolean);
    return {
      signature: typeof body?.signature === "string" ? body.signature : undefined,
      error: errors.map((error) => (typeof error === "string" ? error : JSON.stringify(error))).join("; ")
    };
  } catch {
    return text ? { error: text } : {};
  }
}

export async function testLaunchImageFetch(proposal: Proposal): Promise<string> {
  if (!proposal.image) {
    throw new Error("Proposal has no image.");
  }

  const file = await downloadImage(proposal.image, `${proposal.symbol}-image-test`, 2);
  return imageValidationSummary(await validateImageFile(file));
}

export async function inspectLaunchOnchain(signature: string, mintAddress?: string): Promise<{
  signatureStatus: string;
  signatureError?: string;
  mintExists?: boolean;
}> {
  const status = await getSignatureStatus(signature);
  return {
    signatureStatus: status?.confirmationStatus ?? "not found",
    signatureError: status?.err ? JSON.stringify(status.err) : undefined,
    mintExists: mintAddress ? await accountExists(mintAddress) : undefined
  };
}

export async function probePumpPortalLocalCreate(
  proposal: Proposal,
  signerAddress: string,
  amountOverride?: number
): Promise<{ ok: boolean; status: number; detail: string; mint: string }> {
  if (!proposal.image) {
    throw new Error("An image URL is required for launch metadata.");
  }

  console.log(`[launch:${proposal.id}] probing PumpPortal local create`);
  const metadataUri =
    proposal.launchpad === "bonk" ? await uploadBonkMetadata(proposal) : await uploadPumpMetadataToPinata(proposal);
  const mint = Keypair.generate().publicKey.toBase58();
  const payload = {
    publicKey: signerAddress,
    action: "create",
    tokenMetadata: {
      name: proposal.name,
      symbol: proposal.symbol,
      uri: metadataUri
    },
    mint,
    denominatedInSol: "true",
    amount: amountOverride ?? proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL,
    slippage: config.DEFAULT_SLIPPAGE_PERCENT,
    priorityFee: priorityFeeForLaunchpad(proposal.launchpad),
    pool: proposal.launchpad === "bonk" ? "bonk" : "pump",
  };

  console.log(`[launch:${proposal.id}] local probe payload: ${JSON.stringify(payload)}`);
  const response = await fetch("https://pumpportal.fun/api/trade-local", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(PUMPPORTAL_TIMEOUT_MS)
  });
  const contentType = response.headers.get("content-type") ?? "";
  const detail = contentType.includes("application/json")
    ? JSON.stringify(await response.json().catch(() => ({})))
    : await response.text().catch(() => response.statusText);

  return {
    ok: response.ok,
    status: response.status,
    detail: detail || response.statusText,
    mint
  };
}

async function getMintKeypair(proposal: Proposal): Promise<MintKeypair> {
  if (proposal.customCaPattern) return reserveCustomMint(proposal);

  const suffix = mintSuffixForLaunchpad(proposal).trim();
  while (suffix) {
    const mint = await consumeVanityMint(suffix, proposal.id);
    if (!mint) {
      throw new Error(
        `No pre-generated ${proposal.launchpad} mint ending in "${suffix}" is ready. ` +
          "Start the vanity worker for this suffix, wait for /launchcheck to show mints ready, then launch again."
      );
    }
    let secretKeyBase58: string;
    try {
      if (!mint.address.endsWith(suffix)) throw new Error(`it doesn't end with "${suffix}"`);
      secretKeyBase58 = readPoolMintSecret(mint.secretKeyBase58);
    } catch (error) {
      // Back in the pool it would be the next one taken again, and stop every launch.
      console.error(`[launch:${proposal.id}] skipping vanity mint ${mint.address}: ${errorMessage(error)}`);
      await quarantineVanityMint(mint.id);
      continue;
    }

    return {
      secretKeyBase58,
      address: mint.address,
      source: "pool",
      poolId: mint.id
    };
  }

  const keypair = nacl.sign.keyPair();
  return {
    publicKey: keypair.publicKey,
    secretKeyBase58: bs58.encode(keypair.secretKey),
    address: bs58.encode(keypair.publicKey),
    source: "random"
  };
}

async function reserveCustomMint(proposal: Proposal): Promise<MintKeypair> {
  const request = { position: proposal.customCaPosition ?? "end", pattern: proposal.customCaPattern ?? "" };
  const order = await reserveCustomCaOrder(proposal.id);
  if (!order?.address || !order.encryptedSecretKey) {
    const current = await getCustomCaOrder(proposal.id);
    const reason =
      current?.status === "used"
        ? "was already used by an earlier launch attempt"
        : current?.status === "cancelled"
          ? "was cancelled"
          : current?.status === "reserved"
            ? "is being used by another launch right now"
            : "is still being generated. Keep the grinder running and launch again once the bot says it is ready";
    throw new NonRetryableLaunchError(`Custom CA for #${proposal.id} (${describeCustomCa(request)}) ${reason}.`);
  }

  const secretKeyBase58 = decryptMintSecret(order.encryptedSecretKey);
  const problem = customCaKeypairProblem(request, order.address, secretKeyBase58);
  if (problem) {
    await releaseCustomCaOrder(proposal.id);
    throw new NonRetryableLaunchError(`Stored custom CA for #${proposal.id} is invalid: ${problem}.`);
  }

  return { secretKeyBase58, address: order.address, source: "custom", customProposalId: proposal.id };
}

/**
 * Whether an idea's custom CA is free again. One is marked used when its launch may have gone out; if its coin still
 * doesn't exist a while later, that launch never landed.
 */
export async function reopenUnlaunchedCustomCa(proposalId: number): Promise<boolean> {
  const order = await getCustomCaOrder(proposalId);
  if (order?.status !== "used" || !order.address || (await accountExists(order.address))) return false;
  return reopenCustomCaOrder(proposalId);
}

/**
 * Marks a mint used once its coin launched or may have, and frees it otherwise. A database error here is only logged: it
 * must not turn a finished launch into a failed one, or hide the error that says the launch may have landed.
 */
async function settleMint(mint: MintKeypair, error?: unknown): Promise<void> {
  try {
    if (error === undefined || error instanceof LaunchSentError) await markMintUsed(mint);
    else await releaseMint(mint);
  } catch (dbError) {
    console.error(`[launch] could not update mint ${mint.address}: ${errorMessage(dbError)}`);
  }
}

async function markMintUsed(mint: MintKeypair): Promise<void> {
  if (mint.poolId) await markVanityMintUsed(mint.poolId);
  if (mint.customProposalId) await markCustomCaOrderUsed(mint.customProposalId);
}

async function releaseMint(mint: MintKeypair): Promise<void> {
  if (mint.poolId) await releaseVanityMint(mint.poolId);
  if (mint.customProposalId) await releaseCustomCaOrder(mint.customProposalId);
}

/**
 * Settles pool mints that a stopped bot left reserved. One whose coin exists is used up; the rest go back in the pool.
 * They were reserved over half an hour ago, long past the point where a transaction sent back then could still land.
 */
export async function recoverAbandonedMints(): Promise<number> {
  const mints = await listAbandonedVanityMints();
  for (const mint of mints) {
    if (await accountExists(mint.address)) await markVanityMintUsed(mint.id);
    else await releaseVanityMint(mint.id);
  }
  return mints.length;
}

function mintSuffixForLaunchpad(proposal: Proposal): string {
  if (proposal.launchpad === "pumpfun") return config.PUMP_MINT_SUFFIX;
  if (proposal.launchpad === "bonk") return config.BONK_MINT_SUFFIX;
  return "";
}

async function uploadPumpMetadataToPinata(proposal: Proposal): Promise<string> {
  if (!config.PINATA_JWT) {
    throw new Error("PINATA_JWT is required for Pump.fun metadata when DRY_RUN=false.");
  }
  if (!proposal.image) {
    throw new Error("An image URL is required for Pump.fun metadata.");
  }

  console.log(`[launch:${proposal.id}] downloading/uploading image to Pinata`);
  const imageUri = await uploadFileToPinata(proposal.image, `${proposal.symbol}-image`);
  console.log(`[launch:${proposal.id}] image uploaded: ${imageUri}`);
  const metadata = {
    name: proposal.name,
    symbol: proposal.symbol,
    description: proposal.description,
    image: imageUri,
    website: proposal.website,
    telegram: proposal.telegram,
    twitter: proposal.twitter
  };

  const file = new File([JSON.stringify(metadata)], `${proposal.symbol}-metadata.json`, {
    type: "application/json"
  });
  return uploadBlobToPinata(file);
}

async function uploadBonkMetadata(proposal: Proposal): Promise<string> {
  if (!proposal.image) {
    throw new Error("An image URL is required for Bonk metadata.");
  }

  console.log(`[launch:${proposal.id}] downloading image for Bonk metadata`);
  const imageFile = await downloadImage(proposal.image, `${proposal.symbol}-image`);
  const validatedImage = await validateImageFile(imageFile);
  const imageFormData = new FormData();
  imageFormData.append("image", validatedImage.file);

  const imageResponse = await fetch("https://nft-storage.letsbonk22.workers.dev/upload/img", {
    method: "POST",
    body: imageFormData,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
  });
  const imageUri = await imageResponse.text();
  if (!imageResponse.ok || !imageUri) {
    throw new Error(`Bonk image upload failed: ${imageResponse.status} ${imageResponse.statusText}`);
  }

  const metadataResponse = await fetch("https://nft-storage.letsbonk22.workers.dev/upload/meta", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      createdOn: "https://bonk.fun",
      description: proposal.description,
      image: imageUri,
      name: proposal.name,
      symbol: proposal.symbol,
      website: proposal.website,
      telegram: proposal.telegram,
      twitter: proposal.twitter
    }),
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
  });

  const metadataUri = await metadataResponse.text();
  if (!metadataResponse.ok || !metadataUri) {
    throw new Error(`Bonk metadata upload failed: ${metadataResponse.status} ${metadataResponse.statusText}`);
  }

  return metadataUri;
}

async function uploadFileToPinata(url: string, fallbackName: string): Promise<string> {
  const file = await downloadImage(url, fallbackName);
  const validatedImage = await validateImageFile(file);
  return uploadBlobToPinata(validatedImage.file);
}

async function uploadBlobToPinata(file: File): Promise<string> {
  const formData = new FormData();
  formData.append("network", "public");
  formData.append("file", file);

  const response = await retryFetch("Pinata upload request", () =>
    fetch("https://uploads.pinata.cloud/v3/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${config.PINATA_JWT}` },
      body: formData,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
    })
  );

  const body = (await response.json().catch(() => ({}))) as PinataResponse;
  if (!response.ok || !body.data?.cid) {
    throw new Error(`Pinata metadata upload failed: ${response.status} ${response.statusText}`);
  }

  return `https://ipfs.io/ipfs/${body.data.cid}`;
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);

  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

async function retryFetch(label: string, run: () => Promise<Response>, attempts = 5): Promise<Response> {
  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await run();
      if (response.ok || attempt === attempts || !isRetryableStatus(response.status)) return response;

      console.warn(`[retry] ${label} returned ${response.status}. Attempt ${attempt}/${attempts}`);
      lastError = new Error(`${response.status} ${response.statusText}`);
    } catch (error) {
      lastError = error;
      console.warn(`[retry] ${label} failed. Attempt ${attempt}/${attempts}: ${errorMessage(error)}`);
    }

    // Launches run one at a time, so a service that keeps hanging would hold up everyone's.
    if (Date.now() - startedAt > RETRY_BUDGET_MS) break;
    await delay(750 * attempt);
  }

  throw new Error(`${label} kept failing: ${errorMessage(lastError)}`);
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

