// The network behind "Dex paid": Bags' DexScreener order API, DexScreener's public orders API, and the Solana RPC for
// sending the payment. Every address comes from config, so tests can stand in for all three. Confirmation is polled
// over plain HTTP rather than subscribed to, so no websocket is needed.
import { config } from "./config.js";
import { profileOrderStatus, usdcAccountOf, type ListingLink } from "./dexOrders.js";

const TIMEOUT_MS = 20_000;

export interface BagsDexOrder {
  orderUUID: string;
  /** Where the payment goes: Bags' wallet. */
  recipientWallet: string;
  priceUSDC: number;
  /** The unsigned payment transaction, base58. */
  transaction: string;
  lastValidBlockHeight: number;
}

export interface BagsDexOrderRequest {
  tokenAddress: string;
  description: string;
  iconImageUrl: string;
  headerImageUrl: string;
  payerWallet: string;
  links?: ListingLink[];
  payWithSol: boolean;
}

async function bags<T>(method: "GET" | "POST", path: string, options: { query?: Record<string, string>; body?: unknown } = {}): Promise<T> {
  if (!config.BAGS_API_KEY) throw new Error("BAGS_API_KEY is missing, so the bot can't order from Bags.");
  const url = new URL(`${config.BAGS_API_URL.replace(/\/+$/, "")}${path}`);
  for (const [name, value] of Object.entries(options.query ?? {})) url.searchParams.set(name, value);
  const response = await fetch(url, {
    method,
    headers: { "x-api-key": config.BAGS_API_KEY, ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const envelope = (await response.json().catch(() => ({}))) as { success?: boolean; response?: T; error?: string };
  if (!response.ok || envelope.success !== true || envelope.response === undefined) {
    throw new Error(`Bags: ${envelope.error ?? `${response.status} ${response.statusText}`}`);
  }
  return envelope.response;
}

/** Whether Bags will take a DexScreener order for the token. False once it has a profile. */
export async function dexOrderAvailable(tokenAddress: string): Promise<boolean> {
  const result = await bags<{ available?: boolean }>("GET", "/solana/dexscreener/order-availability", { query: { tokenAddress } });
  return result.available === true;
}

/** Creates the order. Nothing is paid until the returned transaction is signed, sent and reported with submitDexPayment. */
export async function createDexOrder(request: BagsDexOrderRequest): Promise<BagsDexOrder> {
  const order = await bags<BagsDexOrder>("POST", "/solana/dexscreener/create-order", { body: request });
  if (
    typeof order.orderUUID !== "string" ||
    typeof order.transaction !== "string" ||
    typeof order.recipientWallet !== "string" ||
    !Number.isFinite(order.priceUSDC) ||
    !Number.isSafeInteger(order.lastValidBlockHeight)
  ) {
    throw new Error("Bags: the order came back incomplete.");
  }
  return order;
}

export async function submitDexPayment(orderUUID: string, paymentSignature: string): Promise<string> {
  return String(await bags<unknown>("POST", "/solana/dexscreener/submit-payment", { body: { orderUUID, paymentSignature } }));
}

/** The status of the token's newest DexScreener profile order ("processing", "approved", ...), or undefined for none. */
export async function dexProfileStatus(tokenAddress: string, paidSince?: Date): Promise<string | undefined> {
  const response = await fetch(
    `${config.DEXSCREENER_API_URL.replace(/\/+$/, "")}/orders/v1/solana/${encodeURIComponent(tokenAddress)}`,
    { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) }
  );
  if (!response.ok) throw new Error(`DexScreener: ${response.status} ${response.statusText}`);
  return profileOrderStatus(await response.json(), paidSince);
}

/** The RPC answered and refused: a transaction refused this way was never sent. */
export class RpcRefused extends Error {}

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const response = await fetch(config.SOLANA_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const body = (await response.json().catch(() => undefined)) as { result?: T; error?: { message?: string } } | undefined;
  if (body?.error) throw new RpcRefused(body.error.message ?? `${method} was refused`);
  if (!response.ok || !body || !("result" in body)) throw new Error(`Solana RPC ${method}: ${response.status} ${response.statusText}`);
  return body.result as T;
}

/** Sends a signed transaction (base64) after the RPC's own simulation, so one that would fail is refused unsent. */
export async function sendSignedTransaction(base64: string): Promise<string> {
  return rpc<string>("sendTransaction", [base64, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3 }]);
}

export async function signatureStatus(signature: string): Promise<{ confirmationStatus?: string; err?: unknown } | null> {
  const result = await rpc<{ value?: Array<{ confirmationStatus?: string; err?: unknown } | null> }>("getSignatureStatuses", [
    [signature],
    { searchTransactionHistory: true }
  ]);
  return result?.value?.[0] ?? null;
}

export async function currentBlockHeight(): Promise<number> {
  return rpc<number>("getBlockHeight", [{ commitment: "confirmed" }]);
}

/** A wallet's USDC, in USDC's smallest unit (6 decimals). Zero when it has never held any. */
export async function usdcBalance(owner: string): Promise<bigint> {
  try {
    const result = await rpc<{ value?: { amount?: string } }>("getTokenAccountBalance", [usdcAccountOf(owner), { commitment: "confirmed" }]);
    return BigInt(result?.value?.amount ?? "0");
  } catch (error) {
    if (error instanceof RpcRefused && /could not find account|invalid param/i.test(error.message)) return 0n;
    throw error;
  }
}
