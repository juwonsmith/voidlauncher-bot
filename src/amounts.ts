// Turning amounts people type into numbers, and numbers into wei. No config or network, so it can be tested on its own.
import { parseEther } from "viem";

/**
 * A plain decimal amount, or undefined if the text isn't one. Number() alone also takes "0x10" (16), "1e3" and "",
 * which nobody means when they type how much money to spend.
 */
export function parseDecimalAmount(text: string): number | undefined {
  const value = text.trim();
  return /^(\d+(\.\d*)?|\.\d+)$/.test(value) ? Number(value) : undefined;
}

/** An amount in wei. String() writes small numbers as "1e-7", which parseEther doesn't take. */
export function parseDecimalEther(amount: number): bigint {
  return parseEther(/e/i.test(String(amount)) ? amount.toFixed(18) : String(amount));
}
