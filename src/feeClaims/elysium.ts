// Fee claims for Elysium launch wallets. The launchpad's FeeVault books every coin's creator fee (and the sniper tax)
// to the launch wallet, and holder rewards to whoever holds the coin, including the launch wallet's dev-buy coins.
// Both are paid in the coin's paired asset (HYPE, USDC, or any token), so amounts are grouped by that asset.
import {
  BaseError,
  HttpRequestError,
  TimeoutError,
  encodeFunctionData,
  getAddress,
  isAddress,
  parseEventLogs,
  type Hex,
  type TransactionReceipt
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  elysiumEnabled,
  elysiumFactories,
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

/** What can be claimed from one deployment of the launchpad. */
export interface ElysiumVaultPlan {
  vault: Hex;
  /** Launch pools whose creator fees belong to this wallet and are above zero. */
  creatorPools: Hex[];
  /** Launch tokens where this wallet has unclaimed holder rewards. */
  holderTokens: Hex[];
}

export interface ElysiumFeePlan {
  wallet: Hex;
  /** The current launchpad's vault first, then those from before a redeploy. */
  vaults: ElysiumVaultPlan[];
  sources: ElysiumFeeSource[];
  /** Coins that couldn't be checked, usually because their paired token is broken. The rest can still be claimed. */
  unreadable: Hex[];
}

const HOLDER_BATCH = 100;

/**
 * Reads what the wallet can claim: creator fees from the coins it launched (`tokens`), and holder rewards from those and
 * any other coin launched here that it holds (`otherTokens`). Read-only.
 */
export async function planElysiumFeeClaims(walletAddress: string, tokens: string[], otherTokens: string[] = []): Promise<ElysiumFeePlan> {
  const client = elysiumPublicClient();
  const wallet = getAddress(walletAddress);
  const plan: ElysiumFeePlan = { wallet, vaults: [], sources: [], unreadable: [] };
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

  for (const factory of elysiumFactories()) {
    const vault = await client.readContract({ address: factory, abi: factoryAbi, functionName: "vault" });
    const vaultPlan: ElysiumVaultPlan = { vault, creatorPools: [], holderTokens: [] };
    plan.vaults.push(vaultPlan);

    const pending: bigint[] = [];
    for (let start = 0; start < all.length; start += HOLDER_BATCH) {
      const args = [wallet, all.slice(start, start + HOLDER_BATCH)] as const;
      pending.push(...(await client.readContract({ address: vault, abi: vaultAbi, functionName: "pendingHolder", args })));
    }
    for (const [index, token] of all.entries()) {
      if (!launched.has(token) && pending[index] === 0n) continue;
      try {
        const key = await client.readContract({ address: factory, abi: factoryAbi, functionName: "poolKeyOf", args: [token] });
        const poolId = poolIdOf(key);
        const [poolToken, quote, creator] = await client.readContract({ address: vault, abi: vaultAbi, functionName: "pools", args: [poolId] });
        if (poolToken !== token) continue; // launched through another deployment
        const owed =
          creator === wallet
            ? await client.readContract({ address: vault, abi: vaultAbi, functionName: "creatorBalance", args: [poolId] })
            : 0n;
        if (owed === 0n && pending[index] === 0n) continue;

        // Asks the paired token itself, which anyone can have written, so it comes before anything is added to the plan.
        const source = await sourceFor(quote);
        if (owed > 0n) {
          vaultPlan.creatorPools.push(poolId);
          source.creator += owed;
        }
        if (pending[index] > 0n) {
          vaultPlan.holderTokens.push(token);
          source.holder += pending[index];
        }
      } catch (error) {
        if (isRpcTrouble(error)) throw error;
        plan.unreadable.push(token);
      }
    }
  }
  plan.sources = [...bySource.values()];
  return plan;
}

/** The RPC didn't answer, which says nothing about the coin that was being read. */
function isRpcTrouble(error: unknown): boolean {
  return error instanceof BaseError && error.walk((cause) => cause instanceof HttpRequestError || cause instanceof TimeoutError) !== null;
}

/** Names the coins that were left out, or undefined if none were. */
export function unreadableCoinsText({ unreadable }: ElysiumFeePlan): string | undefined {
  if (unreadable.length === 0) return undefined;
  const names = unreadable.slice(0, 3).map((token) => `${token.slice(0, 6)}...${token.slice(-4)}`);
  const more = unreadable.length > names.length ? ` and ${unreadable.length - names.length} more` : "";
  return `Couldn't check the fees of ${names.join(", ")}${more}: the paired token doesn't answer as it should.`;
}

export function elysiumPlanHasFees(plan: ElysiumFeePlan): boolean {
  return plan.vaults.some((vault) => vault.creatorPools.length > 0 || vault.holderTokens.length > 0);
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

  const claimAll = async (vault: Hex, label: string, launchpad: FeeLaunchpad, functionName: "claimCreator" | "claimHolder", ids: Hex[]) => {
    const claim = async (batch: Hex[]) => {
      const data = encodeFunctionData({ abi: vaultAbi, functionName, args: [batch] });
      // Simulated first, so a claim that can't work costs no gas.
      await client.call({ account, to: vault, data });
      const receipt = await sendEvmTransaction(sender, { to: vault, data });
      if (receipt.status !== "success") throw new Error(`the claim reverted on-chain: ${elysiumTxUrl(receipt.transactionHash)}`);
      for (const [quote, amount] of claimedAmounts(receipt, vault)) {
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

  for (const { vault, creatorPools, holderTokens } of plan.vaults) {
    if (creatorPools.length > 0) await claimAll(vault, "Elysium creator fees", "elysium", "claimCreator", creatorPools);
    if (holderTokens.length > 0) await claimAll(vault, "Elysium holder rewards", "elysium-rewards", "claimHolder", holderTokens);
  }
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
