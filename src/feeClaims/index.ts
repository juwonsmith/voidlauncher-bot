// Creator-fee claiming for the bot's launch wallets. Every launch makes its launch wallet the coin's fee receiver;
// claiming pulls the fees into that wallet, and the group (or member) moves them on by exporting the wallet's key.
import { getWallet, listAllLaunchedMints, listEarlierGroupWallets, listLaunchedMints, type StoredWallet } from "../db.js";
import { ROBINHOOD_EXPLORER_URL } from "../launchpads/robinhoodChain.js";
import { escapeHtml } from "../messages.js";
import { exportWalletSecretBase58, getRobinhoodWalletSecret } from "../wallets.js";
import { elysiumEnabled, elysiumTxUrl, formatTokenAmount } from "../launchpads/elysium.js";
import { claimElysiumFees, planElysiumFeeClaims, unreadableCoinsText } from "./elysium.js";
import { claimPonsFees, planPonsFeeClaims } from "./robinhood.js";
import { claimSolanaFees, planSolanaFeeClaims, solanaPlanTotals } from "./solana.js";
import type { ClaimRun, FeeClaimed, FeeLaunchpad } from "./types.js";

export type FeeChain = "solana" | "robinhood" | "elysium";

export interface FeeClaimScope {
  kind: "group" | "user";
  id: string;
}

/** Elysium is only checked once the launchpad is configured. */
const chains = (): FeeChain[] => ["solana", "robinhood", ...(elysiumEnabled() ? (["elysium"] as const) : [])];
const WALLET_SCOPES: Record<FeeClaimScope["kind"], Record<FeeChain, StoredWallet["scope"]>> = {
  group: { solana: "group_portal", robinhood: "group_evm", elysium: "group_evm" },
  user: { solana: "user", robinhood: "user_evm", elysium: "user_evm" }
};
const LAUNCHPAD_LABELS: Record<FeeLaunchpad, string> = {
  pumpfun: "Pump.fun",
  bags: "Bags",
  pons: "Pons",
  elysium: "Creator fees",
  "elysium-rewards": "Holder rewards"
};

export interface ChainFeeStatus {
  chain: FeeChain;
  wallet: string;
  /** A wallet the group kept from before it became a supergroup. */
  earlier?: boolean;
  /** Amounts are in the chain's gas token unless symbol and decimals are set. */
  sources: Array<{ label: string; amount: bigint; symbol?: string; decimals?: number }>;
  notes: string[];
  error?: string;
}

export interface ChainClaimOutcome {
  chain: FeeChain;
  wallet: string;
  earlier?: boolean;
  claims: FeeClaimed[];
  errors: string[];
}

/**
 * The scope's launch wallets on a chain: its own, then for a group any it kept under its old chat id when it became a
 * supergroup while it already had a new one. Fees build up for whichever wallet paid for the launch.
 */
async function launchWallets(scope: FeeClaimScope, chain: FeeChain): Promise<Array<{ wallet: StoredWallet; earlier: boolean }>> {
  const storageScope = WALLET_SCOPES[scope.kind][chain];
  const current = await getWallet(storageScope, scope.id);
  const earlier = scope.kind === "group" ? await listEarlierGroupWallets(scope.id, [storageScope]) : [];
  return [...(current ? [{ wallet: current, earlier: false }] : []), ...earlier.map((wallet) => ({ wallet, earlier: true }))];
}

async function planElysiumWallet(wallet: string) {
  return planElysiumFeeClaims(wallet, await listLaunchedMints(wallet, "elysium"), await listAllLaunchedMints("elysium"));
}

/** A few of them: a message has only so much room. */
function uncheckedShares(errors: string[]): string[] {
  const lines = errors.slice(0, 3).map((error) => `Pump.fun fee sharing couldn't be checked for ${error.slice(0, 200)}`);
  return errors.length > 3 ? [...lines, `The same goes for ${errors.length - 3} more coins.`] : lines;
}

/** What each of the scope's launch wallets can claim right now. Read-only. */
export async function checkCreatorFees(scope: FeeClaimScope): Promise<ChainFeeStatus[]> {
  const statuses: ChainFeeStatus[] = [];

  for (const chain of chains()) for (const { wallet, earlier } of await launchWallets(scope, chain)) {
    const status: ChainFeeStatus = { chain, wallet: wallet.address, earlier, sources: [], notes: [] };
    statuses.push(status);

    try {
      if (chain === "solana") {
        if ((await listLaunchedMints(wallet.address, "bonk")).length > 0) {
          status.notes.push("Bonk fees can't be claimed through the bot yet.");
        }
        const plan = await planSolanaFeeClaims(wallet.address, await listLaunchedMints(wallet.address, "pumpfun"));
        const totals = solanaPlanTotals(plan);
        status.sources.push({ label: "Pump.fun", amount: totals.pumpfun }, { label: "Bags", amount: totals.bags });
        if (plan.bagsError) status.notes.push(`Bags couldn't be checked: ${plan.bagsError}`);
        status.notes.push(...uncheckedShares(plan.pumpShareErrors));
      } else if (chain === "elysium") {
        const plan = await planElysiumWallet(wallet.address);
        for (const source of plan.sources) {
          const unit = { symbol: source.asset.symbol, decimals: source.asset.decimals };
          status.sources.push({ label: "Creator fees", amount: source.creator, ...unit }, { label: "Holder rewards", amount: source.holder, ...unit });
        }
        const unreadable = unreadableCoinsText(plan);
        if (unreadable) status.notes.push(unreadable);
      } else {
        const plan = await planPonsFeeClaims(wallet.address, await listLaunchedMints(wallet.address, "robinhood"));
        status.sources.push({ label: "Pons", amount: plan.amount });
      }
    } catch (error) {
      status.error = errorText(error);
    }
  }
  return statuses;
}

/** Claims every launch wallet in the scope. The fees stay in those wallets. */
export async function claimCreatorFees(scope: FeeClaimScope): Promise<ChainClaimOutcome[]> {
  const outcomes: ChainClaimOutcome[] = [];

  for (const chain of chains()) for (const { wallet, earlier } of await launchWallets(scope, chain)) {
    const outcome: ChainClaimOutcome = { chain, wallet: wallet.address, earlier, claims: [], errors: [] };
    outcomes.push(outcome);

    try {
      let run: ClaimRun;
      if (chain === "solana") {
        const { secretKey } = await exportWalletSecretBase58(wallet.scope, wallet.scopeId);
        const plan = await planSolanaFeeClaims(wallet.address, await listLaunchedMints(wallet.address, "pumpfun"));
        if (plan.bagsError) outcome.errors.push(`Bags couldn't be checked: ${plan.bagsError}`);
        outcome.errors.push(...uncheckedShares(plan.pumpShareErrors));
        run = await claimSolanaFees(secretKey, plan);
      } else if (chain === "elysium") {
        const { privateKey } = await getRobinhoodWalletSecret(scope.kind, wallet.scopeId);
        const plan = await planElysiumWallet(wallet.address);
        const unreadable = unreadableCoinsText(plan);
        if (unreadable) outcome.errors.push(unreadable);
        run = await claimElysiumFees(privateKey, plan);
      } else {
        const { privateKey } = await getRobinhoodWalletSecret(scope.kind, wallet.scopeId);
        run = await claimPonsFees(
          privateKey,
          await planPonsFeeClaims(wallet.address, await listLaunchedMints(wallet.address, "robinhood"))
        );
      }
      outcome.claims = run.claims;
      outcome.errors.push(...run.errors);
    } catch (error) {
      outcome.errors.push(errorText(error));
    }
  }
  return outcomes;
}

export function feeStatusMessage(scope: FeeClaimScope, statuses: ChainFeeStatus[]): { text: string; canClaim: boolean } {
  const lines = [scope.kind === "group" ? "&#128176; <b>Creator fees for this group</b>" : "&#128176; <b>Your creator fees</b>"];
  if (statuses.length === 0) {
    lines.push("", scope.kind === "group" ? "This group has no launch wallets yet." : "You don't have any launch wallets yet.");
    return { text: lines.join("\n"), canClaim: false };
  }

  let canClaim = false;
  for (const status of statuses) {
    lines.push("", `<b>${chainLabel(status.chain)}</b> · ${walletLabel(status)} <code>${shortAddress(status.wallet)}</code>`);
    const found = status.sources.filter((source) => source.amount > 0n);
    for (const source of found) lines.push(`${source.label}: <b>${formatAmount(source.amount, status.chain, source)}</b>`);
    if (status.error) lines.push(`Couldn't check for fees: ${escapeHtml(status.error)}`);
    else if (found.length === 0) lines.push("Nothing to claim right now.");
    for (const note of status.notes) lines.push(`<i>${escapeHtml(note)}</i>`);
    if (found.length > 0) canClaim = true;
  }

  if (canClaim) {
    lines.push(
      "",
      "<b>Claim fees</b> moves them into the launch wallets. Network fees are paid from those wallets, so leave a " +
        "little SOL, ETH or HYPE in them."
    );
  }
  return { text: lines.join("\n"), canClaim };
}

export function feeClaimResultMessage(scope: FeeClaimScope, outcomes: ChainClaimOutcome[]): string {
  const problems = outcomes.some((outcome) => outcome.errors.length > 0);
  const claimed = outcomes.some((outcome) => outcome.claims.length > 0);
  const lines = [
    problems ? "&#9888;&#65039; <b>Creator fee claim finished with problems</b>" : "&#9989; <b>Creator fees claimed</b>"
  ];

  for (const outcome of outcomes) {
    lines.push(
      "",
      `<b>${chainLabel(outcome.chain)}</b> · ${outcome.earlier ? `${walletLabel(outcome)} ` : ""}<code>${escapeHtml(outcome.wallet)}</code>`
    );
    for (const claim of outcome.claims) {
      lines.push(
        `${LAUNCHPAD_LABELS[claim.launchpad]}: <b>${formatAmount(claim.amount, outcome.chain, claim)}</b> · ` +
          `<a href="${explorerTxUrl(outcome.chain, claim.tx)}">transaction</a>`
      );
    }
    if (outcome.claims.length === 0 && outcome.errors.length === 0) lines.push("Nothing to claim.");
    for (const error of outcome.errors) lines.push(`• ${escapeHtml(error)}`);
  }

  if (claimed) {
    lines.push(
      "",
      scope.kind === "group"
        ? "The fees are in the group's launch wallet. The group's owner can export the wallet key in a DM with the " +
            "bot: <code>/exportgroupwallet</code>."
        : "The fees are in your launch wallet. Export its key in a DM with the bot: <code>/exportmywallet</code>."
    );
  }
  return lines.join("\n");
}

function walletLabel(wallet: { earlier?: boolean }): string {
  return wallet.earlier ? "earlier launch wallet (from before the group became a supergroup)" : "launch wallet";
}

export function chainLabel(chain: FeeChain): string {
  return chain === "solana" ? "Solana" : chain === "elysium" ? "Elysium" : "Robinhood Chain";
}

export function formatAmount(value: bigint, chain: FeeChain, unit?: { symbol?: string; decimals?: number }): string {
  if (unit?.symbol && unit.decimals !== undefined) return formatTokenAmount(value, unit.decimals, escapeHtml(unit.symbol));
  const symbol = chain === "solana" ? "SOL" : chain === "elysium" ? "HYPE" : "ETH";
  const amount = Number(value) / 10 ** (chain === "solana" ? 9 : 18);
  if (value > 0n && amount < 0.000001) return `&lt;0.000001 ${symbol}`;
  return `${amount.toLocaleString("en-US", { maximumFractionDigits: 6 })} ${symbol}`;
}

function explorerTxUrl(chain: FeeChain, tx: string): string {
  if (chain === "elysium") return elysiumTxUrl(tx);
  return chain === "solana" ? `https://solscan.io/tx/${tx}` : `${ROBINHOOD_EXPLORER_URL}/tx/${tx}`;
}

function shortAddress(address: string): string {
  return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

/** One line for Telegram: viem's short message when there is one, and never the multi-line details or logs. */
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return ((error as { shortMessage?: string }).shortMessage ?? error.message).split("\n")[0];
}
