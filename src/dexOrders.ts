// "Dex paid": DexScreener's Enhanced Token Info, the logo, banner, description and links on a token's DexScreener page.
// Bags sells it through an API: it builds the payment transaction and the bot signs it with a group's launch wallet. So
// before signing, the bot checks that the transaction pays Bags what it said and does nothing else. Orders are paid in
// USDC, a plain transfer: Bags' pay-with-SOL option builds a swap through lookup tables, which this check can't vouch
// for. No Telegram, no database and no network in here, so every rule can be tested on its own.
import bs58 from "bs58";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

export const DESCRIPTION_MIN = 10;
export const DESCRIPTION_MAX = 1000;
export const LINKS_MAX = 6;
const LINK_LABEL_MAX = 100;

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_PROGRAMS = new Set([TOKEN_PROGRAM, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const MEMO_PROGRAMS = new Set(["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo"]);
// A transaction that sets no compute limit can still use the most there is, so its priority fee is counted at that.
const MAX_COMPUTE_UNITS = 1_400_000n;
const LAMPORTS_PER_SIGNATURE = 5_000n;
const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280n;

export interface ListingLink {
  url: string;
  label?: string;
}

export function isHttpsUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === "https:" && Boolean(url.hostname);
  } catch {
    return false;
  }
}

/** One link per line, either "https://…" or "Label: https://…", the way people paste them. */
export function parseListingLinks(text: string): ListingLink[] {
  const links: ListingLink[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(/^(?:(.+?):\s+)?(\S+)$/);
    const label = match?.[1]?.trim();
    const url = match?.[2] ?? "";
    if (!isHttpsUrl(url)) throw new Error(`"${line.slice(0, 80)}" isn't an https link. Send one link per line, like "Website: https://…".`);
    if (label && label.length > LINK_LABEL_MAX) throw new Error(`A link's label can be at most ${LINK_LABEL_MAX} characters.`);
    links.push(label ? { url, label } : { url });
  }
  if (links.length === 0) throw new Error("Send at least one link, or tap Skip.");
  if (links.length > LINKS_MAX) throw new Error(`Send at most ${LINKS_MAX} links.`);
  return links;
}

/** DexScreener wants a square logo and a 3:1 banner. A photo sent in Telegram comes with its size, so it's checked here. */
export function listingImageProblem(kind: "icon" | "header", width: number, height: number): string | undefined {
  if (!(width > 0 && height > 0)) return "Telegram didn't say how big that image is. Send it again, or paste an https link.";
  const ratio = width / height;
  if (kind === "icon") {
    if (Math.abs(ratio - 1) > 0.05) return `The logo has to be square, and this one is ${width}×${height}.`;
    if (width < 100) return "The logo has to be at least 100×100.";
    return undefined;
  }
  if (ratio < 2.8 || ratio > 3.2) return `The banner has to be 3:1, like 1500×500, and this one is ${width}×${height}.`;
  if (width < 600) return "The banner has to be at least 600 pixels wide, like 1500×500.";
  return undefined;
}

/**
 * The status of a token's newest "tokenProfile" order from DexScreener's public orders API
 * (GET /orders/v1/solana/{token}), such as "processing", "approved" or "rejected". Undefined when it has none.
 *
 * With `paidSince`, orders paid before then don't count, so an old rejection isn't taken for a new order's. An approved
 * profile always counts: the token has one, whichever order it came from.
 */
export function profileOrderStatus(body: unknown, paidSince?: Date): string | undefined {
  const orders = Array.isArray(body) ? body : (body as { orders?: unknown } | null)?.orders;
  if (!Array.isArray(orders)) return undefined;
  const profiles = orders
    .filter((order): order is { status?: unknown; paymentTimestamp?: unknown } => (order as { type?: unknown })?.type === "tokenProfile")
    .sort((a, b) => Number(b.paymentTimestamp ?? 0) - Number(a.paymentTimestamp ?? 0));
  if (paidSince && profiles.some((order) => order.status === "approved")) return "approved";
  const newest = profiles.find((order) => {
    const paidAt = Number(order.paymentTimestamp ?? NaN);
    return !paidSince || !Number.isFinite(paidAt) || paidAt >= paidSince.getTime();
  });
  return typeof newest?.status === "string" ? newest.status : undefined;
}

/** Why the bot won't sign a payment. Shown to the group as it is. */
export class PaymentRefused extends Error {}

export interface PaymentCheckInput {
  /** Base58, as Bags returns it. */
  transaction: string;
  /** The launch wallet that pays. */
  payer: string;
  /** Where Bags says the payment goes. */
  recipient: string;
  /** The most the order may cost in SOL, in lamports. */
  maxLamports: bigint;
  /** The most the transaction may add as a priority fee, in lamports. */
  maxPriorityFeeLamports: bigint;
  /** Only when paying in USDC: Bags' quoted price, in USDC's smallest unit (6 decimals). */
  maxUsdc?: bigint;
}

export interface PaymentCheck {
  /** SOL paid to Bags. */
  lamports: bigint;
  /** USDC paid to Bags, in its smallest unit. */
  usdc: bigint;
  /** Network fee: the base fee per signature plus any priority fee. */
  networkFeeLamports: bigint;
  /** Rent for opening Bags' USDC account, when the transaction does that. */
  rentLamports: bigint;
}

/**
 * Checks Bags' payment transaction before the bot signs it with a group's wallet. Only these are allowed: compute
 * budget settings with a capped priority fee, memos, SOL transfers from the wallet to Bags' recipient and, when paying
 * in USDC, USDC transfers to the recipient's own USDC account (and opening that account). Anything else, a second
 * recipient, a different fee payer, or more than the configured limit, is refused, and nothing is signed.
 */
export function checkPaymentTransaction(input: PaymentCheckInput): PaymentCheck {
  let transaction: VersionedTransaction;
  try {
    transaction = VersionedTransaction.deserialize(bs58.decode(input.transaction));
  } catch {
    throw new PaymentRefused("Bags sent a payment transaction the bot can't read, so nothing was signed.");
  }

  const { message } = transaction;
  if (message.addressTableLookups.length > 0) {
    throw new PaymentRefused("Bags' payment transaction uses address lookup tables, which the bot doesn't check, so nothing was signed.");
  }
  const keys = message.staticAccountKeys.map((key) => key.toBase58());
  if (keys[0] !== input.payer) {
    throw new PaymentRefused(`Bags' payment transaction would be paid for by ${keys[0]}, not the group wallet, so nothing was signed.`);
  }
  const signers = message.header.numRequiredSignatures;
  for (let index = 1; index < signers; index += 1) {
    if (transaction.signatures[index]?.every((byte) => byte === 0) ?? true) {
      throw new PaymentRefused(`Bags' payment transaction also needs a signature from ${keys[index]}, so nothing was signed.`);
    }
  }

  const refuse = (what: string): never => {
    throw new PaymentRefused(`Bags' payment transaction ${what}, so nothing was signed.`);
  };
  const recipientUsdcAccounts = new Set([...TOKEN_PROGRAMS].map((program) => associatedTokenAccount(input.recipient, USDC_MINT, program)));
  let lamports = 0n;
  let usdc = 0n;
  let rentLamports = 0n;
  let unitLimit: bigint | undefined;
  let unitPrice = 0n;

  for (const instruction of TransactionMessage.decompile(message).instructions) {
    const program = instruction.programId.toBase58();
    const data = Buffer.from(instruction.data);
    const account = (index: number) => instruction.keys[index]?.pubkey.toBase58();

    if (program === COMPUTE_BUDGET_PROGRAM) {
      if (data[0] === 2 && data.length === 5) unitLimit = BigInt(data.readUInt32LE(1));
      else if (data[0] === 3 && data.length === 9) unitPrice = data.readBigUInt64LE(1);
      else if (data[0] !== 1 && data[0] !== 4) refuse("changes the compute budget in a way the bot doesn't know");
      continue;
    }
    if (MEMO_PROGRAMS.has(program)) continue;

    if (program === SYSTEM_PROGRAM) {
      if (data.length !== 12 || data.readUInt32LE(0) !== 2) refuse("does something with SOL other than a plain transfer");
      if (account(0) !== input.payer) refuse(`moves SOL out of ${account(0)}, which isn't the group wallet`);
      if (account(1) !== input.recipient) refuse(`sends SOL to ${account(1)} as well as to Bags`);
      lamports += data.readBigUInt64LE(4);
      continue;
    }

    if (TOKEN_PROGRAMS.has(program)) {
      if (input.maxUsdc === undefined) refuse("moves tokens, but this order is paid in SOL");
      // Transfer: source, destination, authority. TransferChecked: source, mint, destination, authority.
      const checked = data[0] === 12 && data.length === 10;
      if (!checked && !(data[0] === 3 && data.length === 9)) refuse("does something with tokens other than paying USDC");
      if (checked && account(1) !== USDC_MINT) refuse(`sends a token other than USDC (${account(1)})`);
      const destination = account(checked ? 2 : 1);
      if (!destination || !recipientUsdcAccounts.has(destination)) refuse(`sends tokens to ${destination}, which isn't Bags' USDC account`);
      if (account(checked ? 3 : 2) !== input.payer) refuse("moves tokens the group wallet doesn't own");
      usdc += data.readBigUInt64LE(1);
      continue;
    }

    if (program === ASSOCIATED_TOKEN_PROGRAM) {
      // Opening Bags' USDC account so it can be paid. Accounts: funder, new account, owner, mint, system, token program.
      const opensRecipientUsdc =
        input.maxUsdc !== undefined &&
        (data.length === 0 || (data.length === 1 && (data[0] === 0 || data[0] === 1))) &&
        account(0) === input.payer &&
        account(2) === input.recipient &&
        account(3) === USDC_MINT;
      if (!opensRecipientUsdc) refuse("opens a token account the bot doesn't expect");
      rentLamports += TOKEN_ACCOUNT_RENT_LAMPORTS;
      continue;
    }

    refuse(`calls a program the bot doesn't check (${program})`);
  }

  if (lamports === 0n && usdc === 0n) refuse("doesn't pay Bags anything");
  if (input.maxUsdc !== undefined && lamports > 0n) refuse("sends SOL, but this order is paid in USDC");
  if (lamports > input.maxLamports) {
    refuse(`asks for ${formatSol(lamports)} SOL, more than the limit of ${formatSol(input.maxLamports)} SOL`);
  }
  if (input.maxUsdc !== undefined && usdc > input.maxUsdc) refuse("asks for more USDC than Bags quoted");

  const priorityFee = (unitPrice * (unitLimit ?? MAX_COMPUTE_UNITS) + 999_999n) / 1_000_000n;
  if (priorityFee > input.maxPriorityFeeLamports) refuse(`adds a ${formatSol(priorityFee)} SOL priority fee, more than the bot allows`);

  return { lamports, usdc, networkFeeLamports: priorityFee + LAMPORTS_PER_SIGNATURE * BigInt(signers), rentLamports };
}

export function formatSol(lamports: bigint): string {
  const whole = lamports / 1_000_000_000n;
  const fraction = (lamports % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/** A wallet's own USDC account: where its USDC sits, and where a USDC payment comes from. */
export function usdcAccountOf(owner: string): string {
  return associatedTokenAccount(owner, USDC_MINT, TOKEN_PROGRAM);
}

function associatedTokenAccount(owner: string, mint: string, tokenProgram: string): string {
  const [address] = PublicKey.findProgramAddressSync(
    [new PublicKey(owner).toBuffer(), new PublicKey(tokenProgram).toBuffer(), new PublicKey(mint).toBuffer()],
    new PublicKey(ASSOCIATED_TOKEN_PROGRAM)
  );
  return address.toBase58();
}
