// Robinhood Chain plumbing shared by the Pons and Bags launchers: chain definition, clients and the platform fee.
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  isAddress,
  type PrivateKeyAccount
} from "viem";
import { parseDecimalEther } from "../amounts.js";
import { config } from "../config.js";
import { UnconfirmedTransactionError, sendEvmTransaction } from "./evmLaunch.js";

export const ROBINHOOD_EXPLORER_URL = "https://robinhoodchain.blockscout.com";

export function robinhoodTxUrl(hash: string): string {
  return `${ROBINHOOD_EXPLORER_URL}/tx/${hash}`;
}

export const robinhoodChain = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: {
    default: { http: [config.ROBINHOOD_RPC_URL] }
  },
  blockExplorers: {
    default: { name: "Blockscout", url: ROBINHOOD_EXPLORER_URL }
  },
  contracts: {
    multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" }
  }
});

export function robinhoodPublicClient() {
  return createPublicClient({
    chain: robinhoodChain,
    transport: http(config.ROBINHOOD_RPC_URL, { batch: true }),
    batch: { multicall: true },
    pollingInterval: 500
  });
}

export function robinhoodWalletClient(account: PrivateKeyAccount) {
  return createWalletClient({
    account,
    chain: robinhoodChain,
    transport: http(config.ROBINHOOD_RPC_URL, { batch: true })
  });
}

/**
 * Sends ROBINHOOD_PLATFORM_FEE_ETH to the Robinhood treasury after a successful launch, and waits for it to land before
 * calling it paid. Failures come back as an error string instead of throwing, so a launch that already went through is
 * never reported as failed.
 */
export async function sendRobinhoodPlatformFee(
  publicClient: ReturnType<typeof robinhoodPublicClient>,
  walletClient: ReturnType<typeof robinhoodWalletClient>
): Promise<{ url?: string; error?: string }> {
  const feeEth = config.ROBINHOOD_PLATFORM_FEE_ETH;
  const treasury = config.ROBINHOOD_PLATFORM_TREASURY_WALLET;
  if (feeEth <= 0 || !treasury) return {};
  if (!isAddress(treasury)) return { error: "ROBINHOOD_PLATFORM_TREASURY_WALLET is not a valid EVM address." };

  try {
    const receipt = await sendEvmTransaction(
      { publicClient, walletClient, txUrl: robinhoodTxUrl },
      { to: getAddress(treasury), data: "0x", value: parseDecimalEther(feeEth) }
    );
    const url = robinhoodTxUrl(receipt.transactionHash);
    return receipt.status === "success" ? { url } : { error: `The fee transfer reverted: ${url}` };
  } catch (error) {
    if (error instanceof UnconfirmedTransactionError) return { error: `Sent, but not confirmed yet: ${robinhoodTxUrl(error.hash)}` };
    return { error: error instanceof Error ? error.message.split("\n")[0] : String(error) };
  }
}
