// A Pump.fun idea's settings as its launch will use them: what the idea says, or the bot's defaults when it says nothing.
// Cards and launches both read them here, so a card can't show something else than what gets launched.
import { config } from "./config.js";
import type { CoinIdeaInput } from "./types.js";

export function effectiveCashback(idea: Pick<CoinIdeaInput, "pumpfunCashback">): boolean {
  return idea.pumpfunCashback ?? config.PUMPFUN_CASHBACK;
}

/** "wallet:bps" pairs, "none", or empty. */
export function effectiveFeeShares(idea: Pick<CoinIdeaInput, "pumpfunFeeShares">): string {
  return (idea.pumpfunFeeShares ?? config.PUMPFUN_FEE_SHARES).trim();
}
