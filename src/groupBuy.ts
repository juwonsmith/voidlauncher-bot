// The rules of a group first buy: members of a group buying a coin in the moment it launches, each with their own money
// from their own wallet. Limits, prices, shares and who may join. No Telegram, network or database in here, so every
// rule can be tested on its own. Amounts are lamports and token base units, as bigints: this is other people's money.
import crypto from "node:crypto";
import type { Proposal } from "./types.js";

const LAMPORTS_PER_SOL = 1_000_000_000n;
/** How far above the amount they picked a member can be charged. Past it their buy fails and they keep their SOL. */
export const PRICE_ROOM_PERCENT = 3n;
/** Kept aside per member for the accounts their buy opens: about 0.004 SOL, and a wallet can't be left nearly empty. */
export const ACCOUNT_COSTS_LAMPORTS = 5_000_000n;
/** What the launching wallet pays the network for each transaction that carries members' buys. */
export const NETWORK_FEE_LAMPORTS = 15_000n;
/** Solana fits two members in a transaction, and Jito five transactions in a bundle. The first one is the launch. */
export const MEMBERS_PER_TRANSACTION = 2;
export const MOST_MEMBERS = 8;
/** What members choose from. */
export const GROUP_BUY_AMOUNTS = [50_000_000n, 100_000_000n, 250_000_000n, 500_000_000n];

/** Pump.fun's price for a coin nobody has bought yet. */
export interface OpeningPrice {
  virtualSol: bigint;
  virtualTokens: bigint;
  /** Tokens the curve can sell before the coin graduates. */
  sellableTokens: bigint;
  supply: bigint;
  feeBps: bigint;
}

export interface GroupBuyLimits {
  maxMembers: number;
  /** Shares of the coin's supply, in percent. The total counts the launch's own first buy. */
  memberPercent: number;
  totalPercent: number;
}

/** How many tokens each order gets when they run one after the other, starting from the coin's first trade. */
export function quoteInOrder(opening: OpeningPrice, orders: bigint[]): bigint[] {
  let { virtualSol, virtualTokens, sellableTokens } = opening;
  return orders.map((lamports) => {
    if (lamports <= 0n) return 0n;
    // The same steps as Pump.fun's own SDK: fees come off first, then the curve's constant product.
    const input = ((lamports - 1n) * 10_000n) / (opening.feeBps + 10_000n);
    const wanted = (input * virtualTokens) / (virtualSol + input);
    const tokens = wanted < sellableTokens ? wanted : sellableTokens;
    virtualSol += (tokens * virtualSol) / (virtualTokens - tokens) + 1n;
    virtualTokens -= tokens;
    sellableTokens -= tokens;
    return tokens;
  });
}

/** A number of tokens as a percentage of supply. */
export function shareOf(tokens: bigint, opening: Pick<OpeningPrice, "supply">): number {
  return Number((tokens * 1_000_000n) / opening.supply) / 10_000;
}

/** The most an order can cost: the amount picked, plus the price room. */
export function mostCharged(lamports: bigint): bigint {
  return lamports + (lamports * PRICE_ROOM_PERCENT) / 100n;
}

/** What a member's wallet has to hold for their buy. */
export function walletNeeds(lamports: bigint): bigint {
  return mostCharged(lamports) + ACCOUNT_COSTS_LAMPORTS;
}

/** What the launching wallet pays on top of an ordinary launch: the tip, and the network fee on the members' buys. */
export function launcherExtraSol(members: number, tipSol: number): number {
  if (members === 0) return 0;
  return solNumber(toLamports(tipSol) + NETWORK_FEE_LAMPORTS * BigInt(Math.ceil(members / MEMBERS_PER_TRANSACTION)));
}

/** Why this order would break a limit, or undefined if it fits at the end of the line. */
export function limitRefusal(
  opening: OpeningPrice,
  limits: GroupBuyLimits,
  firstBuyLamports: bigint,
  ahead: bigint[],
  lamports: bigint
): string | undefined {
  if (ahead.length >= Math.min(limits.maxMembers, MOST_MEMBERS)) return `All ${ahead.length} places are taken.`;
  const tokens = quoteInOrder(opening, [firstBuyLamports, ...ahead, lamports]);
  if (shareOf(tokens.at(-1)!, opening) > limits.memberPercent) return `One person can buy at most ${limits.memberPercent}% of supply.`;
  if (shareOf(sum(tokens), opening) > limits.totalPercent) {
    return `That would take the first buyers over ${limits.totalPercent}% of supply. Try a smaller amount.`;
  }
  return undefined;
}

/** The amounts someone can still join with. */
export function amountsThatFit(opening: OpeningPrice, limits: GroupBuyLimits, firstBuyLamports: bigint, ahead: bigint[]): bigint[] {
  return GROUP_BUY_AMOUNTS.filter((lamports) => limitRefusal(opening, limits, firstBuyLamports, ahead, lamports) === undefined);
}

/** Whether an idea can have a group first buy at all. */
export function groupBuyRefusal(
  idea: Pick<Proposal, "launchpad" | "status" | "chatId" | "customCaPattern">,
  place: { chatId?: string; inGroupChat: boolean },
  customCaReady: boolean
): string | undefined {
  if (idea.launchpad !== "pumpfun") return "Group first buys work for Pump.fun coins only.";
  if (idea.status !== "pending" && idea.status !== "approved") return `This idea is ${idea.status}.`;
  if (!place.inGroupChat || idea.chatId === undefined || idea.chatId !== place.chatId) return "Use this in the group the idea came from.";
  if (idea.customCaPattern && !customCaReady) return "The custom contract address isn't ready yet. Try again once the bot says it is.";
  return undefined;
}

/**
 * Everything about a coin that members agree to buy. If any of it changes, they have to confirm again. The settings are
 * passed in as the launch will use them, so a changed default counts as a change too.
 */
export function coinFingerprint(
  idea: Pick<Proposal, "name" | "symbol" | "description" | "image" | "website" | "telegram" | "twitter" | "customCaPattern" | "customCaPosition">,
  settings: { firstBuySol: number; feeShares: string }
): string {
  const parts = [
    idea.name,
    idea.symbol,
    idea.description,
    idea.image,
    idea.website,
    idea.telegram,
    idea.twitter,
    idea.customCaPattern,
    idea.customCaPosition,
    String(settings.firstBuySol),
    settings.feeShares
  ];
  return crypto.createHash("sha256").update(JSON.stringify(parts.map((part) => part ?? null))).digest("hex").slice(0, 32);
}

export function toLamports(sol: number): bigint {
  return BigInt(Math.round(sol * 1e9));
}

export function solNumber(lamports: bigint): number {
  return Number(lamports) / 1e9;
}

/** "0.05", "1.25": without a float's rounding or trailing zeros. */
export function formatSolAmount(lamports: bigint): string {
  const whole = lamports / LAMPORTS_PER_SOL;
  const rest = (lamports % LAMPORTS_PER_SOL).toString().padStart(9, "0").replace(/0+$/, "");
  return rest ? `${whole}.${rest}` : String(whole);
}

/** "4.2%", and never "0%" for someone who does hold some. */
export function formatShare(percent: number): string {
  if (percent > 0 && percent < 0.01) return "<0.01%";
  return `${Number(percent.toFixed(2))}%`;
}

export function ordinal(place: number): string {
  const tens = place % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[place % 10] ?? "th";
  return `${place}${suffix}`;
}

export function sum(values: bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n);
}
