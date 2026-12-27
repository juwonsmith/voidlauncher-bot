// Fee claims for Elysium launch wallets. The launchpad's FeeVault books every coin's creator fee (and the sniper tax)
// to the launch wallet, and holder rewards to whoever holds the coin, including the launch wallet's dev-buy coins.
// Both are paid in the coin's paired asset (HYPE, USDC, or any token), so amounts are grouped by that asset.
import { encodeFunctionData, getAddress, isAddress, parseEventLogs, type Hex, type TransactionReceipt } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  elysiumEnabled,
  elysiumFactory,
  elysiumPublicClient,
  elysiumTxUrl,
  elysiumWalletClient,
  errorText,
  factoryAbi,
  poolIdOf,
  tokenInfo,
  vaultAbi,
  type TokenInfo
} from "../launchpads/elysium.js";
import { UnconfirmedTransactionError, sendEvmTransaction } from "../launchpads/evmLaunch.js";
import type { ClaimRun, FeeLaunchpad } from "./types.js";

export interface ElysiumFeeSource {
  asset: TokenInfo;
  creator: bigint;
  holder: bigint;
}

export interface ElysiumFeePlan {
  wallet: Hex;
  vault: Hex;
  /** Launch pools whose creator fees belong to this wallet and are above zero. */
  creatorPools: Hex[];
  /** Launch tokens where this wallet has unclaimed holder rewards. */
  holderTokens: Hex[];
  sources: ElysiumFeeSource[];
}

const HOLDER_BATCH = 100;

/**
 * Reads what the wallet can claim: creator fees from the coins it launched (`tokens`), and holder rewards from those and
 * any other coin launched here that it holds (`otherTokens`). Read-only.
 */
export async function planElysiumFeeClaims(walletAddress: string, tokens: string[], otherTokens: string[] = []): Promise<ElysiumFeePlan> {
  const client = elysiumPublicClient();
  const wallet = getAddress(walletAddress);
  const vault = await client.readContract({ address: elysiumFactory(), abi: factoryAbi, functionName: "vault" });
  const plan: ElysiumFeePlan = { wallet, vault, creatorPools: [], holderTokens: [], sources: [] };
  const addresses = (list: string[]) => list.filter((token) => isAddress(token)).map((token) => getAddress(token));
  const launched = new Set(addresses(tokens));
  const all = [...new Set([...launched, ...addresses(otherTokens)])];
  if (all.length === 0) return plan;

  const bySource = new Map<string, ElysiumFeeSource>();
  const sourceFor = async (asset: Hex) => {
    const key = asset.toLowerCase();
    let source = bySource.get(key);
    if (!source) {
      source = { asset: await tokenInfo(client, asset), creator: 0n, holder: 0n };
      bySource.set(key, source);
    }
    return source;
  };

  const pending: bigint[] = [];
  for (let start = 0; start < all.length; start += HOLDER_BATCH) {
    const args = [wallet, all.slice(start, start + HOLDER_BATCH)] as const;
    pending.push(...(await client.readContract({ address: vault, abi: vaultAbi, functionName: "pendingHolder", args })));
  }
  for (const [index, token] of all.entries()) {
    if (!launched.has(token) && pending[index] === 0n) continue;
    const key = await client.readContract({ address: elysiumFactory(), abi: factoryAbi, functionName: "poolKeyOf", args: [token] });
    const poolId = poolIdOf(key);
    const [, quote, creator] = await client.readContract({ address: vault, abi: vaultAbi, functionName: "pools", args: [poolId] });

    if (creator === wallet) {
      const owed = await client.readContract({ address: vault, abi: vaultAbi, functionName: "creatorBalance", args: [poolId] });
      if (owed > 0n) {
        plan.creatorPools.push(poolId);
        (await sourceFor(quote)).creator += owed;
      }
    }
    if (pending[index] > 0n) {
      plan.holderTokens.push(token);
      (await sourceFor(quote)).holder += pending[index];
    }
  }
  plan.sources = [...bySource.values()];
  return plan;
}

export function elysiumPlanHasFees(plan: ElysiumFeePlan): boolean {
  return plan.creatorPools.length > 0 || plan.holderTokens.length > 0;
}

/**
 * Claims creator fees and holder rewards into the launch wallet: one transaction each. One coin whose paired token can't
 * be paid out makes the whole transaction fail, so then every coin is claimed on its own and only that one is left.
 */
export async function claimElysiumFees(privateKey: Hex, plan: ElysiumFeePlan): Promise<ClaimRun> {
  const run: ClaimRun = { claims: [], errors: [] };
  if (!elysiumEnabled() || !elysiumPlanHasFees(plan)) return run;

  const account = privateKeyToAccount(privateKey);
  if (account.address !== plan.wallet) throw new Error("EVM wallet key does not match its address.");
  const client = elysiumPublicClient();
  const sender = { publicClient: client, walletClient: elysiumWalletClient(account), txUrl: elysiumTxUrl };

  const claimAll = async (label: string, launchpad: FeeLaunchpad, functionName: "claimCreator" | "claimHolder", ids: Hex[]) => {
    const claim = async (batch: Hex[]) => {
      const data = encodeFunctionData({ abi: vaultAbi, functionName, args: [batch] });
      // Simulated first, so a claim that can't work costs no gas.
      await client.call({ account, to: plan.vault, data });
      const receipt = await sendEvmTransaction(sender, { to: plan.vault, data });
      if (receipt.status !== "success") throw new Error(`the claim reverted on-chain: ${elysiumTxUrl(receipt.transactionHash)}`);
      for (const [quote, amount] of claimedAmounts(receipt, plan.vault)) {
        const asset = await tokenInfo(client, quote);
        run.claims.push({ launchpad, amount, tx: receipt.transactionHash, symbol: asset.symbol, decimals: asset.decimals });
      }
    };

    try {
      await claim(ids);
    } catch (error) {
      const reason = claimErrorText(error, account.address);
      // Without gas, or with a claim that may still land, trying coin by coin only makes it worse.
      if (ids.length === 1 || error instanceof UnconfirmedTransactionError || /needs a little HYPE/.test(reason)) {
        run.errors.push(`${label}: ${reason}`);
        return;
      }
      for (const id of ids) {
        try {
          await claim([id]);
        } catch (single) {
          run.errors.push(`${label} (${id.slice(0, 6)}...${id.slice(-4)}): ${claimErrorText(single, account.address)}`);
          if (single instanceof UnconfirmedTransactionError) return;
        }
      }
    }
  };

  if (plan.creatorPools.length > 0) await claimAll("Elysium creator fees", "elysium", "claimCreator", plan.creatorPools);
  if (plan.holderTokens.length > 0) await claimAll("Elysium holder rewards", "elysium-rewards", "claimHolder", plan.holderTokens);
  return run;
}

/** What the vault says it paid out in this transaction, per paired asset. */
function claimedAmounts(receipt: TransactionReceipt, vault: Hex): Map<Hex, bigint> {
  const amounts = new Map<Hex, bigint>();
  const logs = receipt.logs.filter((log) => log.address.toLowerCase() === vault.toLowerCase());
  for (const { args } of parseEventLogs({ abi: vaultAbi, logs, eventName: ["CreatorClaimed", "HolderClaimed"] })) {
    amounts.set(args.quote, (amounts.get(args.quote) ?? 0n) + args.amount);
  }
  return amounts;
}

function claimErrorText(error: unknown, wallet: string): string {
  if (error instanceof UnconfirmedTransactionError) return `the claim was sent but not confirmed yet: ${elysiumTxUrl(error.hash)}`;
  const message = errorText(error);
  if (/insufficient funds|exceeds the balance/i.test(message)) {
    return `the launch wallet needs a little HYPE on Elysium for gas. Send about 0.005 HYPE to ${wallet} and try again.`;
  }
  return message;
}
