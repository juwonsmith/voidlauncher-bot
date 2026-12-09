// Shapes shared by the Solana, Robinhood and Elysium fee-claim modules.
export type FeeLaunchpad = "pumpfun" | "bags" | "pons" | "elysium" | "elysium-rewards";

/**
 * A claim that confirmed: `amount` is now in the launch wallet. Units are lamports or wei unless `symbol` and
 * `decimals` say otherwise (Elysium pays in each coin's paired asset).
 */
export interface FeeClaimed {
  launchpad: FeeLaunchpad;
  amount: bigint;
  tx: string;
  symbol?: string;
  decimals?: number;
}

export interface ClaimRun {
  claims: FeeClaimed[];
  errors: string[];
}
