// A Telegram group that becomes a supergroup gets a new chat id. Telegram does this on its own, for example when a group
// gets a public link. The bot keeps wallets and ideas per chat id, so they have to follow the group: see moveGroupToChat
// in db.ts. No Telegram and no database in here, so all of it can be tested on its own.
import type { GroupMove, StoredWallet } from "./db.js";

// Supergroup and channel ids are -1000000000000 minus the channel's own id. Basic groups, the only chats that can be
// upgraded, sit above that.
const LOWEST_BASIC_GROUP_ID = -1_000_000_000_000n;

/** A basic group: the only kind of chat Telegram upgrades, and so the only kind whose id can go stale. */
export function isBasicGroupChatId(chatId: string): boolean {
  return /^-\d{1,13}$/.test(chatId) && BigInt(chatId) > LOWEST_BASIC_GROUP_ID;
}

/**
 * The group's new chat id, from Telegram's refusal to write to a group that became a supergroup. Telegram only gives
 * that answer to calls that write to the chat, and the answer comes from Telegram itself, so it can't be made up.
 */
export function upgradedChatIdFrom(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { parameters, response } = error as {
    parameters?: { migrate_to_chat_id?: unknown };
    response?: { parameters?: { migrate_to_chat_id?: unknown } };
  };
  const id = parameters?.migrate_to_chat_id ?? response?.parameters?.migrate_to_chat_id;
  return (typeof id === "number" && Number.isInteger(id)) || (typeof id === "string" && /^-\d+$/.test(id)) ? String(id) : undefined;
}

type WalletLine = Pick<StoredWallet, "scope" | "address">;

export function walletChainLabel(scope: StoredWallet["scope"]): string {
  if (scope === "group_evm" || scope === "user_evm") return "EVM (Robinhood Chain + Elysium)";
  if (scope === "group") return "Solana (old local wallet)";
  return "Solana";
}

/**
 * What the group hears about its wallets after a move. `restored`: wallets that were stuck under the old id and are
 * back (only when an operator moves a group late). `kept`: the group's earlier wallets, left under the old id because
 * the group already had a new one on that chain. Nothing to say about a clean move as it happens: nothing changes.
 */
export function groupMoveNotice(restored: WalletLine[], kept: WalletLine[]): string | undefined {
  if (restored.length === 0 && kept.length === 0) return undefined;
  const lines = ["&#128274; <b>Wallets from before this group became a supergroup</b>"];
  if (restored.length > 0) {
    lines.push("", "Back with the group, and used for launches again:", ...restored.map(walletLine));
  }
  if (kept.length > 0) {
    lines.push(
      "",
      "Kept as they were, because the group had made a new wallet by then:",
      ...kept.map(walletLine),
      "",
      "Launches keep using the newer wallet. The group's owner can export the earlier one's key with " +
        "<code>/exportgroupwallet</code> in a DM with the bot, and <code>/claimfees</code> claims its fees too."
    );
  }
  return lines.join("\n");
}

/** What an operator who moved a group by hand gets back. */
export function groupMoveSummary(fromChatId: string, toChatId: string, move: GroupMove): string {
  const lines = [`<b>Group ${code(fromChatId)} is now ${code(toChatId)}</b>`];
  if (move.movedWallets.length > 0) lines.push("", "Wallets moved:", ...move.movedWallets.map(walletLine));
  if (move.keptWallets.length > 0) {
    lines.push(
      "",
      "Kept under the old id, because the new group already has a wallet on that chain. They stay reachable: the " +
        "owner's export and /claimfees include them.",
      ...move.keptWallets.map(walletLine)
    );
  }
  const rows = [
    [move.proposals, "idea"],
    [move.launchJobs, "launch job"],
    [move.launchAttempts, "launch attempt"],
    [move.customCaOrders, "custom CA order"]
  ] as const;
  const other = rows.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}${count === 1 ? "" : "s"}`);
  if (other.length > 0) lines.push("", `Also moved: ${other.join(", ")}.`);
  if (move.movedWallets.length === 0 && move.keptWallets.length === 0 && other.length === 0) {
    lines.push("", "Nothing was left under the old id: the group had already been moved.");
  }
  return lines.join("\n");
}

function walletLine(wallet: WalletLine): string {
  return `${walletChainLabel(wallet.scope)}: ${code(wallet.address)}`;
}

function code(text: string): string {
  return `<code>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</code>`;
}
