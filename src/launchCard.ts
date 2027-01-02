// The card a one-message launch lives on: the coin's picture, what it will launch with, and how far it has got. The bot
// edits this one message from ready to live instead of posting a new one for every step.
import type { InlineKeyboardButton } from "telegraf/types";
import { config } from "./config.js";
import { launchpadSupportsMode } from "./launchPolicy.js";
import { cashbackNote } from "./launchSettings.js";
import { escapeHtml, feeShareLabel, groupBuyButton, launchKeyboard, launchpadName, proposalLinks } from "./messages.js";
import { evmNativeSymbol, isEvmLaunchpad, type LaunchResult, type Proposal } from "./types.js";

export type CardStage = "ready" | "queued" | "launching" | "retrying" | "live" | "tested" | "stopped" | "unconfirmed" | "rejected" | "discarded";

export interface CardPlace {
  /** In a group, so its wallet can pay. */
  inGroup: boolean;
  /** Made by a person rather than an anonymous admin or a channel, so there is a personal wallet to pay from. */
  hasCreator: boolean;
}

/** The coin's group first buy. Left out where it can't have one. */
export interface CardGroupBuy {
  on: boolean;
  joined: number;
}

const STAGES: Record<CardStage, { bar: string; title: string }> = {
  ready: { bar: "▰▱▱▱", title: "READY" },
  queued: { bar: "▰▰▱▱", title: "QUEUED" },
  launching: { bar: "▰▰▰▱", title: "LAUNCHING" },
  retrying: { bar: "▰▰▱▱", title: "TRYING AGAIN" },
  live: { bar: "▰▰▰▰", title: "LIVE" },
  tested: { bar: "▰▰▰▰", title: "TEST RUN DONE" },
  stopped: { bar: "▰▱▱▱", title: "NOT LAUNCHED" },
  unconfirmed: { bar: "▰▰▰▱", title: "CHECK BEFORE RETRYING" },
  rejected: { bar: "▱▱▱▱", title: "REJECTED" },
  discarded: { bar: "▱▱▱▱", title: "DISCARDED" }
};

export function launchCardText(proposal: Proposal, stage: CardStage, place: CardPlace, result?: LaunchResult, groupBuy?: CardGroupBuy): string {
  const links = proposalLinks(proposal);
  const { bar, title } = STAGES[stage];
  const note = stageNote(proposal, stage, place);
  return [
    `<b>◉ ${escapeHtml(proposal.name)}</b>  <code>$${escapeHtml(proposal.symbol)}</code>`,
    `<i>${escapeHtml(proposal.description)}</i>`,
    "",
    `<pre>${[...specs(proposal), ...(groupBuy?.on && stage !== "live" ? [["GROUP BUY", `${groupBuy.joined} joined`]] : [])]
      .map(([label, value]) => `${label.padEnd(11)}${escapeHtml(value)}`)
      .join("\n")}</pre>`,
    links.length > 0 ? links.join("  ·  ") : undefined,
    "",
    `<b>${bar}  ${title}</b>  ·  #${proposal.id}`,
    result?.mint ? `<code>${escapeHtml(result.mint)}</code>` : undefined,
    note
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

/** What it launches with, defaults included: nobody should have to guess what "default" spends. */
function specs(proposal: Proposal): [label: string, value: string][] {
  const evm = isEvmLaunchpad(proposal.launchpad);
  const evmDefault = proposal.launchpad === "elysium" ? config.DEFAULT_DEV_BUY_HYPE : config.DEFAULT_DEV_BUY_ETH;
  const buy = evm ? proposal.devBuyEth ?? evmDefault : proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL;
  const rows: [string, string][] = [
    ["LAUNCHPAD", launchpadName(proposal.launchpad)],
    ["FIRST BUY", buy === 0 ? "None" : `${buy} ${evm ? evmNativeSymbol(proposal.launchpad) : "SOL"}`]
  ];
  if (proposal.launchpad === "pumpfun") {
    const fees = feeShareLabel(proposal).replace(/<[^>]+>/g, "");
    rows.push(["FEE SHARE", fees.length > 18 ? "Custom split" : fees]);
  }
  if (proposal.launchpad === "elysium") {
    const pair = proposal.pairAsset ?? "HYPE";
    rows.push(
      ["PAIR", pair.length > 12 ? `${pair.slice(0, 6)}...${pair.slice(-4)}` : pair],
      ["HOLDERS", `${(proposal.holderRewardBps ?? config.ELYSIUM_HOLDER_REWARD_BPS) / 100}% of trades`]
    );
  }
  return rows;
}

function stageNote(proposal: Proposal, stage: CardStage, place: CardPlace): string | undefined {
  if (stage === "ready" || stage === "stopped") {
    const personal = place.hasCreator && launchpadSupportsMode("personal", proposal.launchpad);
    const group = proposal.status === "approved" ? "Group wallet: ready, an admin launches it." : "Group wallet: an admin approves it first.";
    return [personal ? "Your wallet: launch now, no approval needed." : undefined, place.inGroup ? group : undefined, cashbackNote(proposal)]
      .filter(Boolean)
      .join("\n");
  }
  if (stage === "queued") return "Next in line.";
  if (stage === "launching") return "Uploading the picture and sending the launch.";
  if (stage === "retrying") return "Nothing went out. The bot tries again shortly.";
  if (stage === "unconfirmed") return "It may have gone through. Check the explorer link below first.";
  if (stage === "tested") return "The bot is in test mode, so nothing was launched.";
  return undefined;
}

export function launchCardKeyboard(
  proposal: Proposal,
  stage: CardStage,
  place: CardPlace,
  result?: LaunchResult,
  groupBuy?: CardGroupBuy
): InlineKeyboardButton[][] {
  if (stage === "live") return (result && launchKeyboard(result)) ?? [];
  if (stage !== "ready" && stage !== "stopped" && stage !== "tested") return [];
  const rows: InlineKeyboardButton[][] = [];
  if (place.hasCreator && launchpadSupportsMode("personal", proposal.launchpad)) {
    rows.push([{ text: "⚡ Launch · My Wallet", callback_data: `launch_me:${proposal.id}` }]);
  }
  if (place.inGroup) {
    rows.push([
      proposal.status === "approved"
        ? { text: "◈ Launch · Group Wallet", callback_data: `launch_group:${proposal.id}` }
        : { text: "◈ Approve for Group Wallet", callback_data: `approve:${proposal.id}` }
    ]);
  }
  if (proposal.launchpad === "pumpfun") {
    if (groupBuy) rows.push([groupBuyButton(proposal.id, groupBuy.on)]);
    rows.push([{ text: "Fees", callback_data: `fees_menu:${proposal.id}` }]);
  }
  rows.push([{ text: "Discard", callback_data: `launch_discard:${proposal.id}` }]);
  return rows;
}

export function oneShotUsage(): string {
  return [
    "<b>◉ ONE-MESSAGE LAUNCH</b>",
    "",
    "Send the coin's picture with this as its caption:",
    "<pre>/launch Void Cat $VCAT</pre>",
    "That's enough. It launches on Pump.fun with the bot's usual settings, and nothing is spent until you confirm.",
    "",
    "<b>Add what you like</b>",
    `<pre>${escapeHtml("/launch bonk Void Cat $VCAT\nThe cat that jumped into the void.\nx.com/voidcat t.me/voidcat\nhttps://voidcat.xyz\nbuy: 0.05")}</pre>`,
    "Launchpads: <code>pumpfun</code>, <code>bonk</code>, <code>bags</code>, <code>robinhood</code>, <code>elysium</code>",
    "",
    "Already posted the picture? Reply to it with <code>/launch</code>.",
    "Prefer questions? Use <code>/idea</code>."
  ].join("\n");
}
