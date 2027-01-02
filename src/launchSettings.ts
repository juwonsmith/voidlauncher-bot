// A Pump.fun idea's settings as its launch will use them: what the idea says, or the bot's defaults when it says nothing.
// Cards and launches both read them here, so a card can't show something else than what gets launched.
import { config } from "./config.js";
import { coinFingerprint } from "./groupBuy.js";
import type { CoinIdeaInput, Proposal } from "./types.js";

/** Pump.fun refuses a create with cashback (error 6082, CashbackDeprecated), so every launch goes out without it. */
export const CASHBACK_ENDED = "Pump.fun no longer accepts new cashback coins, so every coin launches without cashback.";

/** For an idea saved with cashback on, before Pump.fun ended it: says what changed. Nothing for any other idea. */
export function cashbackNote(idea: Pick<Proposal, "launchpad" | "pumpfunCashback" | "status">): string | undefined {
  if (idea.launchpad !== "pumpfun" || !idea.pumpfunCashback) return undefined;
  if (idea.status === "launched" || idea.status === "rejected") return undefined;
  return "Cashback was on for this coin, but Pump.fun has ended it. It launches without cashback.";
}

/** The coin's own first buy on a Solana launchpad. */
export function firstBuySol(idea: Pick<CoinIdeaInput, "devBuySol">): number {
  return idea.devBuySol ?? config.DEFAULT_DEV_BUY_SOL;
}

/** The coin as members of its group first buy agree to it. See coinFingerprint. */
export function ideaFingerprint(idea: Proposal): string {
  return coinFingerprint(idea, { firstBuySol: firstBuySol(idea), feeShares: effectiveFeeShares(idea) });
}

/** "wallet:bps" pairs, "none", or empty. */
export function effectiveFeeShares(idea: Pick<CoinIdeaInput, "pumpfunFeeShares">): string {
  return (idea.pumpfunFeeShares ?? config.PUMPFUN_FEE_SHARES).trim();
}
