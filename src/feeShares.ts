// Pump.fun creator-fee sharing: the "wallet:percent" text people type, and what it means. No config, database or
// Telegram in here, so it can be tested on its own.
import { PublicKey } from "@solana/web3.js";

/** Stored when someone picks no fee sharing, so the bot's PUMPFUN_FEE_SHARES default doesn't step in. */
export const NO_FEE_SHARES = "none";
/** Pump.fun refuses more, and only after the coin has launched. */
export const MAX_FEE_RECIPIENTS = 10;
const TOTAL_BPS = 10_000;

/**
 * Turns "none", "creator" or "wallet:50,creator:50" into what the bot stores: "none", or "wallet:bps" pairs totalling
 * 10000. Numbers are percentages when they add up to 100 and basis points when they add up to 10000.
 */
export function normalizeFeeShareSetting(value: string): string {
  const text = value.trim();
  if (/^(none|off|no)$/i.test(text)) return NO_FEE_SHARES;
  if (/^creator(:10000|:100%?)?$/i.test(text)) return `creator:${TOTAL_BPS}`;

  const parts = text.split(",").map((part) => {
    const pieces = part.split(":").map((piece) => piece.trim());
    const [wallet, share] = pieces;
    if (pieces.length !== 2 || !wallet || !share) throw new Error("Custom fees must be wallet:percent pairs.");
    const isCreator = wallet.toLowerCase() === "creator";
    if (!isCreator && !isSolanaAddress(wallet)) throw new Error("Custom fees must use real Solana wallet addresses, or creator.");
    const number = share.replace(/%$/, "");
    if (!/^\d+(\.\d+)?$/.test(number) || Number(number) <= 0) throw new Error("Custom fees must be wallet:percent pairs.");
    return { wallet: isCreator ? "creator" : wallet, amount: Number(number), percent: share.endsWith("%") };
  });

  if (parts.length > MAX_FEE_RECIPIENTS) {
    throw new Error(`Pump.fun allows at most ${MAX_FEE_RECIPIENTS} fee recipients. This has ${parts.length}.`);
  }
  if (new Set(parts.map((part) => part.wallet)).size !== parts.length) {
    throw new Error("Each wallet can only be listed once in a fee split.");
  }

  const sum = parts.reduce((total, part) => total + part.amount, 0);
  const allBps = Math.abs(sum - TOTAL_BPS) < 1e-9 && parts.every((part) => !part.percent);
  const shares = parts.map((part) => (allBps || (!part.percent && part.amount > 100) ? part.amount : Math.round(part.amount * 100)));
  if (shares.some((share) => !Number.isInteger(share) || share <= 0)) throw new Error("Custom fees must be wallet:percent pairs.");
  const total = shares.reduce((all, share) => all + share, 0);
  if (total !== TOTAL_BPS) throw new Error(`Fee shares must add up to 100%. This adds up to ${total / 100}%.`);
  return parts.map((part, index) => `${part.wallet}:${shares[index]}`).join(",");
}

/** The recipients of a stored setting, with "creator" filled in. Empty for no fee sharing. Throws if Pump.fun would refuse it. */
export function feeRecipients(setting: string, creator: PublicKey): Array<{ address: PublicKey; shareBps: number }> {
  const text = setting.trim();
  if (!text) return [];
  const stored = normalizeFeeShareSetting(text);
  if (stored === NO_FEE_SHARES) return [];

  // The creator's own address can be listed next to "creator": that's one recipient, and Pump.fun refuses duplicates.
  const byAddress = new Map<string, number>();
  for (const part of stored.split(",")) {
    const [wallet, bps] = part.split(":");
    const address = wallet === "creator" ? creator.toBase58() : wallet;
    byAddress.set(address, (byAddress.get(address) ?? 0) + Number(bps));
  }
  return [...byAddress].map(([address, shareBps]) => ({ address: new PublicKey(address), shareBps }));
}

function isSolanaAddress(text: string): boolean {
  try {
    return new PublicKey(text).toBase58() === text;
  } catch {
    return false;
  }
}
