// Sending an EVM transaction that spends the launch wallet's money, and finding out whether it landed. Shared by the
// Pons, Bags (Robinhood Chain) and Elysium launchers.
import {
  BaseError,
  RpcRequestError,
  keccak256,
  type Chain,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
  type WalletClient
} from "viem";
import { LaunchSentError, LaunchStoppedError } from "../launchErrors.js";

const RECEIPT_POLL_MS = 1_000;

/** The transaction went out, but no receipt was found in time. */
export class UnconfirmedTransactionError extends Error {
  constructor(readonly hash: Hex) {
    super(`Transaction ${hash} was submitted but not confirmed.`);
  }
}

export interface EvmSender {
  publicClient: PublicClient<Transport, Chain>;
  walletClient: WalletClient<Transport, Chain, PrivateKeyAccount>;
  txUrl: (hash: Hex) => string;
  /** How long to look for the receipt. */
  timeoutMs?: number;
}

/**
 * Signs and sends one transaction, then waits for its receipt. The hash is known before anything is sent, so a
 * connection that breaks halfway can't lose track of it. Throws UnconfirmedTransactionError when it may have landed, and
 * the RPC's own error when the RPC refused it.
 */
export async function sendEvmTransaction(
  { publicClient, walletClient, timeoutMs = 120_000 }: EvmSender,
  transaction: { to: Hex; data: Hex; value?: bigint }
): Promise<TransactionReceipt> {
  const request = await walletClient.prepareTransactionRequest(transaction);
  const serializedTransaction = await walletClient.signTransaction(request);
  const hash = keccak256(serializedTransaction);

  try {
    await walletClient.sendRawTransaction({ serializedTransaction });
  } catch (error) {
    if (wasRefused(error)) throw error;
    console.warn(`[evm] no clear answer to sending ${hash}; looking for it on-chain`);
  }

  const deadline = Date.now() + timeoutMs;
  do {
    // Not found yet and RPC trouble look the same here: ask again until time runs out.
    const receipt = await publicClient.getTransactionReceipt({ hash }).catch(() => undefined);
    if (receipt) return receipt;
    await new Promise((resolve) => setTimeout(resolve, RECEIPT_POLL_MS));
  } while (Date.now() < deadline);
  throw new UnconfirmedTransactionError(hash);
}

/** Sends the launch itself. If it can't be confirmed, the error says it may have launched. */
export async function sendEvmLaunch(
  sender: EvmSender,
  label: string,
  transaction: { to: Hex; data: Hex; value?: bigint }
): Promise<TransactionReceipt> {
  const receipt = await sendEvmTransaction(sender, transaction).catch((error) => {
    throw error instanceof UnconfirmedTransactionError ? new LaunchSentError(sender.txUrl(error.hash)) : error;
  });
  if (receipt.status !== "success") {
    throw new LaunchStoppedError(`${label} launch transaction reverted on-chain: ${sender.txUrl(receipt.transactionHash)}`);
  }
  return receipt;
}

/**
 * Whether the RPC answered that it won't take the transaction. viem sends the same signed bytes again after a lost
 * answer, so "already known" and "nonce too low" can mean that the first copy got through.
 */
function wasRefused(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  const answer = error.walk((cause) => cause instanceof RpcRequestError) as RpcRequestError | null;
  return Boolean(answer) && !/already|known|nonce too low|internal|timed? ?out/i.test(`${answer!.details} ${answer!.shortMessage}`);
}
