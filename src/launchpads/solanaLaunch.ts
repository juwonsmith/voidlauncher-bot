// Sending a Solana launch and finding out whether it landed, shared by the Pump.fun, Bonk and Bags launchers.
import { SendTransactionError, type Connection } from "@solana/web3.js";
import { config } from "../config.js";
import { LaunchSentError, LaunchStoppedError } from "../launchErrors.js";

const RPC_TIMEOUT_MS = 15_000;

/**
 * Broadcasts a signed launch. Throws only when the RPC answered that it refused the transaction, so nothing went out.
 * With any other failure the RPC may have passed it on before the connection broke, so the caller has to go on and look
 * for it with confirmSolanaLaunch.
 */
export async function broadcastSolanaLaunch(connection: Connection, transaction: Uint8Array, proposalId: number): Promise<void> {
  try {
    await connection.sendRawTransaction(transaction, { maxRetries: 3, skipPreflight: false, preflightCommitment: "confirmed" });
  } catch (error) {
    if (error instanceof SendTransactionError && !/already been processed|internal error|timed? ?out/i.test(error.message)) throw error;
    console.warn(`[launch:${proposalId}] no clear answer to the launch broadcast; looking for it on-chain: ${describe(error)}`);
  }
}

/**
 * Waits for a launch that went out. Returns once it landed, throws LaunchStoppedError if it failed on-chain, and
 * LaunchSentError if that can't be told. An RPC that is down or behind never counts as "it didn't launch".
 */
export async function confirmSolanaLaunch(
  proposalId: number,
  sent: {
    signature?: string;
    /** The new coin's address, when the coin existing proves this launch landed. */
    mint?: string;
    detail?: string;
  }
): Promise<void> {
  for (let attempt = 1; attempt <= config.LAUNCH_CONFIRM_ATTEMPTS; attempt += 1) {
    const status = sent.signature ? await ask(proposalId, () => getSignatureStatus(sent.signature!)) : null;
    if (status?.err) throw await onChainFailure(proposalId, sent.signature!, status.err);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
      console.log(`[launch:${proposalId}] transaction ${status.confirmationStatus}`);
      return;
    }
    if (sent.mint && (await ask(proposalId, () => accountExists(sent.mint!)))) {
      console.log(`[launch:${proposalId}] the coin exists, though its transaction is not indexed yet`);
      return;
    }

    console.log(`[launch:${proposalId}] waiting for confirmation (${attempt}/${config.LAUNCH_CONFIRM_ATTEMPTS})`);
    await delay(config.LAUNCH_CONFIRM_DELAY_MS);
  }

  throw new LaunchSentError(
    sent.signature ? `https://solscan.io/tx/${sent.signature}` : `https://solscan.io/token/${sent.mint}`,
    sent.mint,
    sent.detail
  );
}

async function onChainFailure(proposalId: number, signature: string, err: unknown): Promise<LaunchStoppedError> {
  const logs = (await ask(proposalId, () => getTransactionLogs(signature))) ?? [];
  const insufficientLamports = logs.find((log) => log.includes("insufficient lamports"));
  return new LaunchStoppedError(
    (insufficientLamports
      ? `${insufficientLamports}. Fund the launch wallet or lower the dev buy. `
      : `Launch transaction failed on-chain: ${JSON.stringify(err)}. `) + `Solscan: https://solscan.io/tx/${signature}`
  );
}

/** One question to the RPC while waiting. A failure is no answer, and the next round asks again. */
async function ask<T>(proposalId: number, question: () => Promise<T>): Promise<T | undefined> {
  try {
    return await question();
  } catch (error) {
    console.warn(`[launch:${proposalId}] could not check the launch: ${describe(error)}`);
    return undefined;
  }
}

export async function getSignatureStatus(signature: string): Promise<{
  confirmationStatus?: "processed" | "confirmed" | "finalized";
  err?: unknown;
} | null> {
  const result = await solanaRpc<{ value?: Array<Awaited<ReturnType<typeof getSignatureStatus>>> }>("getSignatureStatuses", [
    [signature],
    { searchTransactionHistory: true }
  ]);
  return result?.value?.[0] ?? null;
}

export async function accountExists(address: string): Promise<boolean> {
  const result = await solanaRpc<{ value?: unknown }>("getAccountInfo", [address, { encoding: "base64" }]);
  return Boolean(result?.value);
}

async function getTransactionLogs(signature: string): Promise<string[]> {
  const result = await solanaRpc<{ meta?: { logMessages?: string[] } }>("getTransaction", [
    signature,
    { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }
  ]);
  return result?.meta?.logMessages ?? [];
}

async function solanaRpc<T>(method: string, params: unknown[]): Promise<T | undefined> {
  const response = await fetch(config.SOLANA_RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`Solana RPC ${method} returned ${response.status}`);
  const body = (await response.json()) as { result?: T; error?: { message?: string } };
  if (body.error) throw new Error(`Solana RPC ${method} failed: ${body.error.message ?? "unknown error"}`);
  return body.result;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
