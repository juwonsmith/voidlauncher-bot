// A launch that goes out as a Jito bundle: up to five transactions that run in order, all or nothing. Testing one,
// sending it, and finding out what became of it. Jito's answer never decides anything here: only the chain does.
import { config } from "../config.js";
import { solanaRpc } from "./solanaLaunch.js";

const JITO_TIMEOUT_MS = 10_000;
/** A bundle nobody has picked up yet is handed in again every few rounds. It's the same bundle, so it can only land once. */
const RESEND_EVERY_ROUNDS = 3;

// From Jito's getTipAccounts. They have been the same since Jito started; a wrong one would only mean nothing lands.
const TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT"
];

export function randomTipAccount(): string {
  return TIP_ACCOUNTS[Math.floor(Math.random() * TIP_ACCOUNTS.length)];
}

export type BundleTest =
  | { ok: true }
  /** The RPC can't test bundles. */
  | { ok: undefined; reason: string }
  | { ok: false; transaction: number; instruction?: number; reason: string };

/** Runs a signed bundle against the current chain without sending it. */
export async function testBundle(transactions: Uint8Array[]): Promise<BundleTest> {
  const none = transactions.map(() => null);
  let result: SimulatedBundle | undefined;
  try {
    result = await solanaRpc<SimulatedBundle>("simulateBundle", [
      { encodedTransactions: transactions.map(toBase64) },
      { preExecutionAccountsConfigs: none, postExecutionAccountsConfigs: none, transactionEncoding: "base64" }
    ]);
  } catch (error) {
    return { ok: undefined, reason: describe(error) };
  }
  const summary = result?.value?.summary;
  if (summary === "succeeded") return { ok: true };
  if (!summary) return { ok: undefined, reason: "the RPC gave no result" };
  // Jito stops at the first transaction that fails, so the failing one is the last one it reports on, or the next.
  const results = result?.value?.transactionResults ?? [];
  const failed = results.findIndex((entry) => entry.err);
  const transaction = failed >= 0 ? failed : Math.min(results.length, transactions.length - 1);
  const err = results[transaction]?.err ?? summary;
  const instruction = (err as { InstructionError?: [number, unknown] }).InstructionError?.[0];
  const logs = results[transaction]?.logs?.filter((line) => /error|insufficient|failed/i.test(line)).slice(-3) ?? [];
  return { ok: false, transaction, instruction, reason: [JSON.stringify(err), ...logs].join(" | ").slice(0, 600) };
}

interface SimulatedBundle {
  value?: { summary?: unknown; transactionResults?: { err?: unknown; logs?: string[] }[] };
}

/** What one try at handing in a bundle came to. Only "refused" means that it certainly didn't go in. */
type Handed = { as: "accepted"; id: string } | { as: "refused" | "unclear"; reason: string };

async function handIn(transactions: Uint8Array[]): Promise<Handed> {
  try {
    const response = await fetch(`${config.JITO_BLOCK_ENGINE_URL.replace(/\/+$/, "")}/api/v1/bundles`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendBundle", params: [transactions.map(toBase64), { encoding: "base64" }] }),
      signal: AbortSignal.timeout(JITO_TIMEOUT_MS)
    });
    const text = await response.text();
    const body = JSON.parse(text) as { result?: unknown; error?: { message?: string } };
    if (typeof body.result === "string") return { as: "accepted", id: body.result };
    const reason = body.error?.message ?? text.slice(0, 200);
    return { as: response.status === 400 && !/already/i.test(reason) ? "refused" : "unclear", reason: `Jito answered ${response.status}: ${reason}` };
  } catch (error) {
    return { as: "unclear", reason: describe(error) };
  }
}

export interface SentBundle {
  /** The coin. It only exists once the launch has landed. */
  mint: string;
  launchSignature: string;
  lastValidBlockHeight: number;
  /** tokenAccount: where the member's tokens arrive. Their own transaction creates it. */
  members: { signature: string; tokenAccount: string }[];
}

export type MemberOutcome = "bought" | "failed" | "unknown";

export type BundleOutcome =
  /** In the order of `members`. */
  | { launch: "landed"; members: MemberOutcome[] }
  /** It can never land any more. Nobody paid anything. */
  | { launch: "lost"; reason?: string }
  /** The launch ran and failed on-chain, which a bundle shouldn't let happen. Nobody bought; the launcher paid a network fee. */
  | { launch: "failed"; reason: string }
  | { launch: "unknown" };

/** Sends a bundle and waits until it's certain what became of it, or until the chain can't be asked for too long. */
export async function sendBundle(label: string, sent: SentBundle, transactions: Uint8Array[]): Promise<BundleOutcome> {
  const first = await handIn(transactions);
  console.log(`[${label}] bundle ${first.as}: ${first.as === "accepted" ? first.id : first.reason}`);
  if (first.as === "refused") return { launch: "lost", reason: first.reason };
  return watchBundle(label, sent, async () => {
    const again = await handIn(transactions);
    if (again.as !== "accepted") console.warn(`[${label}] bundle handed in again, ${again.as}: ${again.reason}`);
  });
}

/**
 * Finds out what became of a bundle. "lost" is only ever said with proof: its blockhash is out of date in a finalized
 * block, and an RPC that has seen that block says the coin doesn't exist.
 */
export async function watchBundle(label: string, sent: SentBundle, resend?: () => Promise<void>): Promise<BundleOutcome> {
  let landed = false;
  let deadAt: number | undefined;
  let members: (MemberOutcome | undefined)[] = sent.members.map(() => undefined);
  const settled = (): BundleOutcome => ({ launch: "landed", members: members.map((outcome) => outcome ?? "unknown") });

  // A blockhash lives about a minute, and a block is final a little later. Four times the usual wait leaves room for both.
  const rounds = config.LAUNCH_CONFIRM_ATTEMPTS * 4;
  for (let round = 1; round <= rounds; round += 1) {
    const statuses = await ask(label, () => signatureStatuses([sent.launchSignature, ...sent.members.map((member) => member.signature)]));
    const launch = statuses?.[0];
    if (!landed && launch?.err && isSettled(launch)) return { launch: "failed", reason: JSON.stringify(launch.err) };
    if (isConfirmed(launch)) landed = true;

    deadAt ??= await ask(label, () => finalSlotAfter(sent.lastValidBlockHeight));
    if (!landed && deadAt !== undefined) {
      const exists = await ask(label, () => existsAt(sent.mint, deadAt!));
      if (exists === false) return { launch: "lost" };
      if (exists) landed = true;
    }

    if (landed) {
      const seen = members;
      members = await Promise.all(
        sent.members.map(async (member, index): Promise<MemberOutcome | undefined> => {
          if (seen[index]) return seen[index];
          const status = statuses?.[index + 1];
          if (status?.err && isSettled(status)) return "failed";
          if (isConfirmed(status)) return "bought";
          // No trace of it, and it's too late for it to land: no token account means no buy. An account that
          // does exist proves nothing: they may have bought the coin themselves since.
          if (deadAt === undefined || status) return undefined;
          return (await ask(label, () => existsAt(member.tokenAccount, deadAt!))) === false ? "failed" : undefined;
        })
      );
      if (members.every((outcome) => outcome !== undefined)) return settled();
    } else if (resend && deadAt === undefined && round % RESEND_EVERY_ROUNDS === 0) {
      await resend();
    }
    await new Promise((resolve) => setTimeout(resolve, config.LAUNCH_CONFIRM_DELAY_MS));
  }
  return landed ? settled() : { launch: "unknown" };
}

interface SignatureStatus {
  confirmationStatus?: string;
  err?: unknown;
}

/** Past the point where the block it's in can still be dropped, and its result with it. */
function isSettled(status: SignatureStatus | null | undefined): boolean {
  return status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized";
}

function isConfirmed(status: SignatureStatus | null | undefined): boolean {
  return !status?.err && isSettled(status);
}

async function signatureStatuses(signatures: string[]): Promise<(SignatureStatus | null)[]> {
  // Two members share each transaction, so the same signature comes up twice.
  const distinct = [...new Set(signatures)];
  const result = await solanaRpc<{ value?: (SignatureStatus | null)[] }>("getSignatureStatuses", [distinct, { searchTransactionHistory: true }]);
  return signatures.map((signature) => result?.value?.[distinct.indexOf(signature)] ?? null);
}

/** A finalized slot past the point where a transaction could still land, or undefined while it still can. */
async function finalSlotAfter(lastValidBlockHeight: number): Promise<number | undefined> {
  const epoch = await solanaRpc<{ absoluteSlot?: number; blockHeight?: number }>("getEpochInfo", [{ commitment: "finalized" }]);
  return epoch?.absoluteSlot !== undefined && epoch.blockHeight !== undefined && epoch.blockHeight > lastValidBlockHeight
    ? epoch.absoluteSlot
    : undefined;
}

/** Whether an account exists, asked of an RPC that has seen `slot`. One that is behind refuses to answer instead of saying no. */
async function existsAt(address: string, slot: number): Promise<boolean> {
  const result = await solanaRpc<{ context?: { slot?: number }; value?: unknown }>("getAccountInfo", [
    address,
    { encoding: "base64", commitment: "finalized", minContextSlot: slot }
  ]);
  if (result?.value) return true;
  if (!result || result.value !== null || (result.context?.slot ?? 0) < slot) throw new Error("the RPC is behind");
  return false;
}

async function ask<T>(label: string, question: () => Promise<T>): Promise<T | undefined> {
  try {
    return await question();
  } catch (error) {
    console.warn(`[${label}] could not check the bundle: ${describe(error)}`);
    return undefined;
  }
}

function toBase64(transaction: Uint8Array): string {
  return Buffer.from(transaction).toString("base64");
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
