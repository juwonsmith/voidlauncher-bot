export type Launchpad = "pumpfun" | "bonk" | "bags" | "robinhood" | "elysium";

/** Launchpads that launch from the bot's EVM wallets (group_evm / user_evm). One key works on every EVM chain. */
export function isEvmLaunchpad(launchpad: Launchpad | undefined): launchpad is "robinhood" | "elysium" {
  return launchpad === "robinhood" || launchpad === "elysium";
}

/** The gas token an EVM launchpad's initial buy is paid in. */
export function evmNativeSymbol(launchpad: Launchpad | undefined): "ETH" | "HYPE" {
  return launchpad === "elysium" ? "HYPE" : "ETH";
}
export type ProposalStatus = "pending" | "approved" | "rejected" | "launched";

export interface CoinIdeaInput {
  launchpad: Launchpad;
  name: string;
  symbol: string;
  description: string;
  website?: string;
  telegram?: string;
  twitter?: string;
  image?: string;
  devBuySol?: number;
  /** Initial buy in the EVM chain's gas token: ETH on Robinhood Chain, HYPE on Elysium. */
  devBuyEth?: number;
  /** Elysium: what the coin is paired with — "HYPE", "USDC" or a token address. Holders are rewarded in it. */
  pairAsset?: string;
  /** Elysium: share of every trade paid to holders, in basis points (0, 100 or 300). */
  holderRewardBps?: number;
  pumpfunCashback?: boolean;
  pumpfunFeeShares?: string;
  customCaPosition?: "start" | "end";
  customCaPattern?: string;
  customCaFeeSol?: number;
}

export interface Proposal extends CoinIdeaInput {
  id: number;
  status: ProposalStatus;
  createdBy: number;
  createdByUsername?: string;
  /** The chat the idea was submitted in. Missing on ideas from before this was recorded. */
  chatId?: string;
  createdAt: string;
  approvedBy?: number;
  approvedAt?: string;
  rejectionReason?: string;
  launchSignature?: string;
}

export interface LaunchResult {
  launchpad: Launchpad;
  dryRun: boolean;
  mint?: string;
  signature?: string;
  explorerUrl?: string;
  metadataUri?: string;
  feeSharingSignature?: string;
  feeSharingUrl?: string;
  feeSharingError?: string;
  platformFeeSignature?: string;
  platformFeeUrl?: string;
  platformFeeError?: string;
  curve?: string;
  feeShare?: string;
  /** Members who bought as it launched. tokens: what each ordered, out of `supply`. */
  groupBuy?: {
    members: { id: number; name: string; tokens: bigint; outcome: "bought" | "failed" | "unknown" }[];
    supply: bigint;
    /** Left out right before the launch. */
    dropped: { name: string; reason: string }[];
  };
  message: string;
}
