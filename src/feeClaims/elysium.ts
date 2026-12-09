// Fee claims for Elysium launch wallets. The launchpad's FeeVault books every coin's creator fee (and the sniper tax)
// to the launch wallet, and holder rewards to whoever holds the coin, including the launch wallet's dev-buy coins.
// Both are paid in the coin's paired asset (HYPE, USDC, or any token), so amounts are grouped by that asset.
import { getAddress, isAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  elysiumEnabled,
  elysiumFactory,
  elysiumPublicClient,
  elysiumTxUrl,
  elysiumWalletClient,
  elysiumChain,
  errorText,
  factoryAbi,
  poolIdOf,
  tokenInfo,
  vaultAbi,
  type TokenInfo
} from "../launchpads/elysium.js";
import type { ClaimRun } from "./types.js";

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

/** Reads what the wallet can claim from the Elysium coins it launched (`tokens`). Read-only. */
export async function planElysiumFeeClaims(walletAddress: string, tokens: string[]): Promise<ElysiumFeePlan> {
  const client = elysiumPublicClient();
  const wallet = getAddress(walletAddress);
  const vault = await client.readContract({ address: elysiumFactory(), abi: factoryAbi, functionName: "vault" });
  const plan: ElysiumFeePlan = { wallet, vault, creatorPools: [], holderTokens: [], sources: [] };
  const launched = tokens.filter((token) => isAddress(token)).map((token) => getAddress(token));
  if (launched.length === 0) return plan;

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

  const pending = await client.readContract({ address: vault, abi: vaultAbi, functionName: "pendingHolder", args: [wallet, launched] });
  for (const [index, token] of launched.entries()) {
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

/** Claims creator fees and holder rewards into the launch wallet: one transaction each. */
export async function claimElysiumFees(privateKey: Hex, plan: ElysiumFeePlan): Promise<ClaimRun> {
  const run: ClaimRun = { claims: [], errors: [] };
  if (!elysiumEnabled() || !elysiumPlanHasFees(plan)) return run;

  const account = privateKeyToAccount(privateKey);
  if (account.address !== plan.wallet) throw new Error("EVM wallet key does not match its address.");
  const client = elysiumPublicClient();
  const wallet = elysiumWalletClient(account);

  const send = async (label: string, functionName: "claimCreator" | "claimHolder", args: readonly [readonly Hex[]]) => {
    await client.simulateContract({ account, address: plan.vault, abi: vaultAbi, functionName, args } as never);
    const hash = await wallet.writeContract({ account, chain: elysiumChain, address: plan.vault, abi: vaultAbi, functionName, args } as never);
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`${label} reverted on-chain: ${elysiumTxUrl(hash)}`);
    return hash;
  };

  if (plan.creatorPools.length > 0) {
    try {
      const tx = await send("Elysium creator fee claim", "claimCreator", [plan.creatorPools]);
      for (const source of plan.sources) {
        if (source.creator > 0n) {
          run.claims.push({ launchpad: "elysium", amount: source.creator, tx, symbol: source.asset.symbol, decimals: source.asset.decimals });
        }
      }
    } catch (error) {
      run.errors.push(`Elysium creator fees: ${claimErrorText(error, account.address)}`);
    }
  }
  if (plan.holderTokens.length > 0) {
    try {
      const tx = await send("Elysium holder reward claim", "claimHolder", [plan.holderTokens]);
      for (const source of plan.sources) {
        if (source.holder > 0n) {
          run.claims.push({
            launchpad: "elysium-rewards",
            amount: source.holder,
            tx,
            symbol: source.asset.symbol,
            decimals: source.asset.decimals
          });
        }
      }
    } catch (error) {
      run.errors.push(`Elysium holder rewards: ${claimErrorText(error, account.address)}`);
    }
  }
  return run;
}

function claimErrorText(error: unknown, wallet: string): string {
  const message = errorText(error);
  if (/insufficient funds|exceeds the balance/i.test(message)) {
    return `the launch wallet needs a little HYPE on Elysium for gas. Send about 0.005 HYPE to ${wallet} and try again.`;
  }
  return message;
}
