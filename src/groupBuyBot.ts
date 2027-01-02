// The group first buy in Telegram: turning it on for a coin, joining and leaving, the message that lists who's in, and
// sorting out a launch the bot lost track of. The rules are in groupBuy.ts, the sending in launchpads/groupBuyLaunch.ts.
//
// Nobody can spend someone else's money here: a join is only ever made by the account whose wallet pays, for one coin,
// one amount and one launch, from a message that says what it costs.
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import type { Context, Telegraf } from "telegraf";
import type { InlineKeyboardButton } from "telegraf/types";
import { config } from "./config.js";
import {
  cancelOutdatedJoins,
  dropGroupBuyMember,
  finishGroupBuy,
  getCustomCaOrder,
  getGroupBuy,
  getLaunchJob,
  getProposal,
  groupBuyLaunchProblem,
  GROUP_BUY_CHECKING,
  GROUP_BUYS_OFF,
  joinedMembers,
  joinGroupBuy,
  leaveGroupBuy,
  listUnsettledGroupBuys,
  markCustomCaOrderUsed,
  markGroupBuySent,
  openGroupBuy,
  recordFoundLaunch,
  recordLostLaunch,
  reopenUnlandedGroupBuy,
  setGroupBuyBoard,
  turnOffGroupBuy,
  type GroupBuy,
  type GroupBuyMember
} from "./db.js";
import {
  amountsThatFit,
  formatShare,
  formatSolAmount,
  groupBuyRefusal,
  GROUP_BUY_AMOUNTS,
  limitRefusal,
  mostCharged,
  ordinal,
  quoteInOrder,
  shareOf,
  sum,
  toLamports,
  walletNeeds,
  type GroupBuyLimits,
  type OpeningPrice
} from "./groupBuy.js";
import { LaunchRetryError, NonRetryableLaunchError } from "./launchErrors.js";
import { canManageIdea, isIdeaCreator, type Actor, type LaunchMode } from "./launchPolicy.js";
import { effectiveFeeShares, firstBuySol, ideaFingerprint } from "./launchSettings.js";
import { readOpeningPrice, tokenAccountOf, type GroupBuyRun, type ReadyMember } from "./launchpads/groupBuyLaunch.js";
import { watchBundle } from "./launchpads/jitoBundle.js";
import { solanaRpc } from "./launchpads/solanaLaunch.js";
import { logError, logInfo } from "./logger.js";
import { escapeHtml, groupBuyResultLines, launchKeyboard, launchMessage, telegramReplyOptions } from "./messages.js";
import { NO_FEE_SHARES } from "./feeShares.js";
import type { LaunchResult, Proposal } from "./types.js";
import { exportWalletSecretBase58, getOrCreateWallet, getSolBalance } from "./wallets.js";

/** What the bot's main file lends this one. */
export interface GroupBuyHelpers {
  actorFrom(ctx: Context): Promise<Actor>;
  inBackground(ctx: Context, label: string, work: () => Promise<unknown>): void;
  safeAnswerCallback(ctx: Context, text: string): Promise<void>;
  pressedButtonIsOnMessage(ctx: Context): boolean;
  audit(ctx: Context, action: string, proposalId?: number, details?: unknown): void;
  /** Why this person can't start this launch here, or undefined if they can. */
  launchRefusalFor(ctx: Context, mode: LaunchMode, proposal: Proposal): Promise<string | undefined>;
  /** Posts the spend card, after answering the press. */
  confirmFromButton(ctx: Context, mode: LaunchMode, id: number): Promise<void>;
  /** Shows a change on the coin's own launch card, if it has one and isn't launching. With `launched`, that it's live. */
  updateLaunchCard(proposalId: number, launched?: LaunchResult): Promise<unknown>;
}

const limits: GroupBuyLimits = {
  maxMembers: config.GROUP_FIRST_BUY_MAX_MEMBERS,
  memberPercent: config.GROUP_FIRST_BUY_MEMBER_PERCENT,
  totalPercent: config.GROUP_FIRST_BUY_TOTAL_PERCENT
};
/** How long after joining closes the coin can still launch with the people who joined. */
const VALID_MINUTES = 120;
const PRICE_TTL_MS = 5 * 60_000;
const SETTLE_RETRY_MS = 5 * 60_000;
const NOT_ON_MESSAGE = "That button isn't on this message.";
const NOT_YOURS = "This one is for someone else. Press Join on the group first buy.";
const CREATOR_IS_FIRST = "You're the coin's creator: the coin's own first buy is yours to set, so you can't join as a member.";

let telegram: Telegraf["telegram"];
let helpers: GroupBuyHelpers;
let price: { opening: OpeningPrice; readAt: number } | undefined;
let settling = false;
let settleTimer: NodeJS.Timeout | undefined;

export function registerGroupBuy(bot: Telegraf, lent: GroupBuyHelpers): void {
  telegram = bot.telegram;
  helpers = lent;
  const background = (ctx: Context, label: string, work: () => Promise<string | undefined>) =>
    helpers.inBackground(ctx, label, async () => {
      // Always answered, or the button keeps spinning. Telegram takes 200 characters at most.
      let answer: string | undefined = "Something went wrong. Try again in a moment.";
      try {
        answer = await work();
      } finally {
        if (answer !== undefined) await helpers.safeAnswerCallback(ctx, answer.slice(0, 195));
      }
    });

  bot.action(/^gb_open:(\d+)$/, (ctx) => background(ctx, "group_buy_open_failed", () => turnOn(ctx, Number(ctx.match[1]))));
  bot.action(/^gb_join:(\d+)$/, (ctx) => background(ctx, "group_buy_join_failed", () => askAmount(ctx, Number(ctx.match[1]))));
  bot.action(/^gb_amt:(\d+):(\d+):(\d)$/, (ctx) =>
    background(ctx, "group_buy_amount_failed", () => askConfirmation(ctx, Number(ctx.match[1]), Number(ctx.match[2]), Number(ctx.match[3])))
  );
  bot.action(/^gb_ok:(\d+):(\d+):(\d)$/, (ctx) =>
    background(ctx, "group_buy_confirm_failed", () => join(ctx, Number(ctx.match[1]), Number(ctx.match[2]), Number(ctx.match[3])))
  );
  bot.action(/^gb_no:(\d+):(\d+)$/, (ctx) =>
    background(ctx, "group_buy_cancel_failed", async () => {
      if (!helpers.pressedButtonIsOnMessage(ctx)) return NOT_ON_MESSAGE;
      if (ctx.from.id !== Number(ctx.match[2])) return NOT_YOURS;
      await ctx.deleteMessage().catch(() => ctx.editMessageReplyMarkup(undefined).catch(() => undefined));
      return "Cancelled. You haven't joined.";
    })
  );
  bot.action(/^gb_leave:(\d+)$/, (ctx) => background(ctx, "group_buy_leave_failed", () => leave(ctx, Number(ctx.match[1]))));
  bot.action(/^gb_off:(\d+)$/, (ctx) => background(ctx, "group_buy_off_failed", () => turnOff(ctx, Number(ctx.match[1]))));
  bot.action(/^gb_solo:(group|personal):(\d+)$/, (ctx) =>
    background(ctx, "group_buy_solo_failed", () => launchWithoutGroup(ctx, ctx.match[1] as LaunchMode, Number(ctx.match[2])))
  );
}

// ---------- Turning it on and off ----------

/** An idea's creator, in its group, and everyone who can manage the idea. */
function mayRun(actor: Actor, proposal: Proposal): boolean {
  return canManageIdea(actor, proposal) || (isIdeaCreator(actor, proposal) && proposal.chatId === actor.chatId);
}

/** Whether a group can turn it on for its coins. One that's already on goes ahead, whatever the list says by then. */
function offeredIn(chatId: string | undefined): boolean {
  const only = config.GROUP_FIRST_BUY_CHAT_IDS;
  return config.GROUP_FIRST_BUY_ENABLED && chatId !== undefined && (only.length === 0 || only.includes(chatId));
}

async function turnOn(ctx: Context, id: number): Promise<string> {
  if (!config.GROUP_FIRST_BUY_ENABLED) return GROUP_BUYS_OFF;
  const proposal = await getProposal(id);
  if (!proposal) return "Proposal not found.";
  const existing = await getGroupBuy(id);
  if (existing?.status === "open") {
    await postBoard(proposal, existing);
    return "It's on. Here's the list again.";
  }
  if (!mayRun(await helpers.actorFrom(ctx), proposal)) return "Only the coin's creator or a group admin can turn this on.";
  const customCaReady = !proposal.customCaPattern || (await getCustomCaOrder(id))?.status === "ready";
  const inGroupChat = ctx.chat?.type === "group" || ctx.chat?.type === "supergroup";
  const problem = groupBuyRefusal(proposal, { chatId: ctx.chat && String(ctx.chat.id), inGroupChat }, customCaReady);
  if (problem) return problem;
  if (!offeredIn(proposal.chatId)) return "Group first buys aren't available in this group yet.";
  const opening = await openingPrice();
  if (!opening) return PRICE_UNREADABLE;
  if (amountsThatFit(opening, limits, toLamports(firstBuySol(proposal)), []).length === 0) {
    return `The coin's own first buy already takes most of the ${limits.totalPercent}% that first buyers can have, so nobody else fits.`;
  }

  const { groupBuy, refusal } = await openGroupBuy(id, ctx.from!.id, { open: config.GROUP_FIRST_BUY_OPEN_MINUTES, valid: VALID_MINUTES });
  if (!groupBuy) return refusal!;
  helpers.audit(ctx, "group_buy_opened", id);
  await postBoard(proposal, groupBuy);
  await helpers.updateLaunchCard(id);
  return "Group first buy is on.";
}

async function turnOff(ctx: Context, id: number): Promise<string> {
  if (!helpers.pressedButtonIsOnMessage(ctx)) return NOT_ON_MESSAGE;
  const proposal = await getProposal(id);
  if (!proposal) return "Proposal not found.";
  if (!mayRun(await helpers.actorFrom(ctx), proposal)) return "Only the coin's creator or a group admin can turn this off.";
  const before = joinedMembers(await getGroupBuy(id)).length;
  const { refusal } = await turnOffGroupBuy(id);
  if (refusal) return refusal;
  helpers.audit(ctx, "group_buy_turned_off", id, { members: before });
  await refreshGroupBuy(id);
  return before > 0 ? "It's off. Everyone is out and nobody was charged." : "Group first buy is off.";
}

/** For when the launch with the group didn't work out, or can't: takes everyone out, then asks for the usual Confirm. */
async function launchWithoutGroup(ctx: Context, mode: LaunchMode, id: number): Promise<string | undefined> {
  if (!helpers.pressedButtonIsOnMessage(ctx)) return NOT_ON_MESSAGE;
  const proposal = await getProposal(id);
  if (!proposal) return "Proposal not found.";
  const refusal = (await helpers.launchRefusalFor(ctx, mode, proposal)) ?? (await turnOffGroupBuy(id)).refusal;
  if (refusal) return refusal;
  helpers.audit(ctx, "group_buy_turned_off", id, { forSoloLaunch: true });
  await refreshGroupBuy(id);
  await helpers.confirmFromButton(ctx, mode, id);
  return undefined;
}

// ---------- Joining ----------

const PRICE_UNREADABLE = "Pump.fun's price couldn't be read just now. Try again in a moment.";

/** Pump.fun's opening price hardly ever changes, so joining uses one a few minutes old. The launch reads it live. */
async function openingPrice(): Promise<OpeningPrice | undefined> {
  if (price && Date.now() - price.readAt < PRICE_TTL_MS) return price.opening;
  try {
    price = { opening: await readOpeningPrice(), readAt: Date.now() };
    return price.opening;
  } catch (error) {
    logError("group_buy_price_failed", error);
    return undefined;
  }
}

/** Everything that has to be right before someone is asked for an amount, and again before they confirm one. */
async function joinable(ctx: Context, id: number): Promise<{ problem: string } | { proposal: Proposal; groupBuy: GroupBuy; opening: OpeningPrice; ahead: bigint[] }> {
  if (!config.GROUP_FIRST_BUY_ENABLED) return { problem: GROUP_BUYS_OFF };
  const proposal = await getProposal(id);
  const groupBuy = await getGroupBuy(id);
  if (!proposal || groupBuy?.status !== "open") return { problem: groupBuy?.status === "sent" ? GROUP_BUY_CHECKING : "The group first buy is off for this coin." };
  if (proposal.status !== "pending" && proposal.status !== "approved") return { problem: `This idea is ${proposal.status}.` };
  if (proposal.chatId === undefined || String(ctx.chat?.id) !== proposal.chatId) return { problem: "Join from the group the coin came from." };
  if (groupBuy.closesAt.getTime() <= Date.now()) return { problem: "Joining has closed." };
  if (isIdeaCreator({ userId: ctx.from?.id }, proposal)) return { problem: CREATOR_IS_FIRST };
  if (!(await isMember(ctx))) return { problem: "Only members of this group can join." };
  const members = joinedMembers(groupBuy);
  if (members.some((member) => member.userId === ctx.from!.id)) return { problem: "You're already in. Leave first to change your amount." };
  const opening = await openingPrice();
  if (!opening) return { problem: PRICE_UNREADABLE };
  return { proposal, groupBuy, opening, ahead: members.map((member) => member.lamports) };
}

async function isMember(ctx: Context): Promise<boolean> {
  if (!ctx.from || ctx.from.is_bot) return false;
  try {
    const member = await ctx.getChatMember(ctx.from.id);
    return ["creator", "administrator", "member"].includes(member.status) || (member.status === "restricted" && member.is_member);
  } catch (error) {
    logError("group_buy_member_check_failed", error, { chatId: ctx.chat?.id });
    return false;
  }
}

async function askAmount(ctx: Context, id: number): Promise<string> {
  const now = await joinable(ctx, id);
  if ("problem" in now) return now.problem;
  const fits = amountsThatFit(now.opening, limits, toLamports(firstBuySol(now.proposal)), now.ahead);
  if (fits.length === 0) {
    return now.ahead.length >= limits.maxMembers ? `All ${now.ahead.length} places are taken.` : `First buyers already have the ${limits.totalPercent}% they can have.`;
  }
  const user = ctx.from!.id;
  await ctx.reply(`${mention(ctx)}, how much of <b>$${escapeHtml(now.proposal.symbol)}</b> do you want to buy as it launches?`, {
    ...telegramReplyOptions,
    reply_markup: {
      inline_keyboard: [
        ...pairs(fits.map((lamports) => ({ text: `${formatSolAmount(lamports)} SOL`, callback_data: `gb_amt:${id}:${user}:${GROUP_BUY_AMOUNTS.indexOf(lamports)}` }))),
        [{ text: "Cancel", callback_data: `gb_no:${id}:${user}` }]
      ]
    }
  });
  return "Pick an amount.";
}

async function askConfirmation(ctx: Context, id: number, userId: number, choice: number): Promise<string> {
  if (!helpers.pressedButtonIsOnMessage(ctx)) return NOT_ON_MESSAGE;
  if (ctx.from!.id !== userId) return NOT_YOURS;
  const lamports = GROUP_BUY_AMOUNTS[choice];
  if (lamports === undefined) return NOT_ON_MESSAGE;
  const now = await joinable(ctx, id);
  if ("problem" in now) return now.problem;
  const firstBuy = toLamports(firstBuySol(now.proposal));
  const refusal = limitRefusal(now.opening, limits, firstBuy, now.ahead, lamports);
  if (refusal) return refusal;
  const wallet = await getOrCreateWallet("user", String(userId));
  if (wallet.keyError) return "The bot can't open your wallet right now, so you can't join. Ask the bot's operator.";

  const tokens = quoteInOrder(now.opening, [firstBuy, ...now.ahead, lamports]).at(-1)!;
  const needs = walletNeeds(lamports);
  const symbol = `$${escapeHtml(now.proposal.symbol)}`;
  // Only a courtesy here: the balance is checked when they confirm, and again right before the launch.
  const balance = await quickBalance(wallet.address);
  const missing = balance === undefined ? 0n : needs - toLamports(balance);
  await ctx.editMessageText(
    [
      `${mention(ctx)}, <b>check your buy of ${symbol}</b>`,
      "",
      `You're buying ${symbol} with <b>${formatSolAmount(lamports)} SOL</b> from your own wallet, the moment it launches. You go <b>${ordinal(now.ahead.length + 2)}</b>, so you pay slightly more than the people before you.`,
      "New coins often lose most of their value. If the launch doesn't go through, you aren't charged.",
      "",
      `You get: about <b>${formatTokens(tokens)}</b> (${formatShare(shareOf(tokens, now.opening))} of supply)`,
      `Most you can be charged: <b>${formatSolAmount(mostCharged(lamports))} SOL</b>, plus about 0.004 SOL for account costs`,
      `Your wallet: <code>${escapeHtml(wallet.address)}</code>`,
      missing > 0n
        ? `&#9888; <b>Add ${formatSolAmount(roundUp(missing))} SOL to it before you confirm.</b>`
        : `It has to hold <b>${formatSolAmount(needs)} SOL</b> until the launch.`,
      "",
      `This stands until ${utcTime(now.groupBuy.expiresAt)}. To sell later, get your wallet's key with /exportmywallet in a DM and open it in a wallet app.`
    ].join("\n"),
    {
      ...telegramReplyOptions,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Confirm my buy", callback_data: `gb_ok:${id}:${userId}:${choice}` },
            { text: "Cancel", callback_data: `gb_no:${id}:${userId}` }
          ]
        ]
      }
    }
  );
  return "Check it, then confirm.";
}

async function join(ctx: Context, id: number, userId: number, choice: number): Promise<string> {
  if (!helpers.pressedButtonIsOnMessage(ctx)) return NOT_ON_MESSAGE;
  if (ctx.from!.id !== userId) return NOT_YOURS;
  const lamports = GROUP_BUY_AMOUNTS[choice];
  if (lamports === undefined) return NOT_ON_MESSAGE;
  const now = await joinable(ctx, id);
  if ("problem" in now) return now.problem;
  const wallet = await getOrCreateWallet("user", String(userId));
  if (wallet.keyError) return "The bot can't open your wallet right now, so you can't join. Ask the bot's operator.";
  let balance: bigint;
  try {
    balance = toLamports(await getSolBalance(wallet.address));
  } catch {
    return "Your wallet's balance couldn't be read just now. Try again in a moment.";
  }

  const firstBuy = toLamports(firstBuySol(now.proposal));
  const { groupBuy, refusal } = await joinGroupBuy(
    id,
    {
      userId,
      name: ctx.from!.username ? `@${ctx.from!.username}` : ctx.from!.first_name.slice(0, 32) || "Someone",
      walletAddress: wallet.address,
      lamports,
      reservedLamports: walletNeeds(lamports),
      fingerprint: ideaFingerprint(now.proposal)
    },
    (ahead, promised) => {
      const overLimit = limitRefusal(now.opening, limits, firstBuy, ahead, lamports);
      if (overLimit) return overLimit;
      const missing = walletNeeds(lamports) + promised - balance;
      if (missing <= 0n) return undefined;
      const elsewhere = promised > 0n ? " Your other group first buys count too." : "";
      return `Add ${formatSolAmount(roundUp(missing))} SOL to your wallet first, then press Confirm again.${elsewhere}`;
    }
  );
  if (!groupBuy) return refusal!;
  helpers.audit(ctx, "group_buy_joined", id, { lamports: String(lamports), wallet: wallet.address });
  await ctx.deleteMessage().catch(() => ctx.editMessageReplyMarkup(undefined).catch(() => undefined));
  await refreshGroupBuy(id);
  const place = joinedMembers(groupBuy).findIndex((member) => member.userId === userId) + 2;
  return `You're in with ${formatSolAmount(lamports)} SOL, ${ordinal(place)} in line. Keep the SOL in your wallet until it launches.`;
}

async function leave(ctx: Context, id: number): Promise<string> {
  const { refusal } = await leaveGroupBuy(id, ctx.from!.id);
  if (refusal) return refusal;
  helpers.audit(ctx, "group_buy_left", id);
  await refreshGroupBuy(id);
  return "You're out. Nothing was charged.";
}

// ---------- The list everyone sees ----------

async function postBoard(proposal: Proposal, groupBuy: GroupBuy): Promise<void> {
  const message = await telegram.sendMessage(proposal.chatId!, boardText(proposal, groupBuy, await openingPrice()), {
    ...telegramReplyOptions,
    reply_markup: { inline_keyboard: boardKeyboard(proposal, groupBuy) }
  });
  await setGroupBuyBoard(proposal.id, proposal.chatId!, message.message_id);
  // The one before it would go on showing an old list.
  if (groupBuy.boardChatId && groupBuy.boardMessageId) await telegram.deleteMessage(groupBuy.boardChatId, groupBuy.boardMessageId).catch(() => undefined);
}

/** Shows a change on the list and on the coin's launch card. Never throws: a message that can't be edited changes nothing. */
export async function refreshGroupBuy(proposalId: number): Promise<void> {
  try {
    const groupBuy = await getGroupBuy(proposalId);
    if (!groupBuy) return;
    const proposal = await getProposal(proposalId);
    if (proposal && groupBuy.boardChatId && groupBuy.boardMessageId) {
      await telegram
        .editMessageText(groupBuy.boardChatId, groupBuy.boardMessageId, undefined, boardText(proposal, groupBuy, await openingPrice()), {
          ...telegramReplyOptions,
          reply_markup: { inline_keyboard: boardKeyboard(proposal, groupBuy) }
        })
        .catch((error) => {
          if (!/message is not modified/i.test(String(error))) logInfo("group_buy_board_not_updated", { proposalId, reason: String(error).slice(0, 200) });
        });
    }
    if (groupBuy.status !== "sent" && (proposal?.status === "pending" || proposal?.status === "approved")) await helpers.updateLaunchCard(proposalId);
  } catch (error) {
    logError("group_buy_refresh_failed", error, { proposalId });
  }
}

export function boardText(proposal: Proposal, groupBuy: GroupBuy, opening?: OpeningPrice): string {
  const head = `<b>◎ GROUP FIRST BUY</b>  ·  <code>$${escapeHtml(proposal.symbol)}</code>  ·  #${proposal.id}`;
  if (groupBuy.status === "done") {
    const members = groupBuy.members.filter((member) => member.tokens !== undefined);
    return [head, "", ...groupBuyResultLines(resultOf(members, opening)), ...(groupBuy.mint ? [`<code>${escapeHtml(groupBuy.mint)}</code>`] : [])].join("\n");
  }
  if (proposal.status === "rejected") return [head, "", "The idea was taken back, so this is off. Nobody was charged."].join("\n");
  if (proposal.status === "launched") return [head, "", "The coin has launched."].join("\n");
  if (groupBuy.status === "off") return [head, "", "Turned off. Nobody was charged."].join("\n");

  if (groupBuy.status === "sent") {
    const sent = groupBuy.members.filter((member) => member.status === "sent");
    return [head, "", ...lineUp(proposal, sent, opening).rows, "", "The launch went out with these buys. The bot is checking how it ended."].join("\n");
  }

  const line = lineUp(proposal, joinedMembers(groupBuy), opening);
  return [
    head,
    "Buy in the same moment it launches, with your own SOL, into your own wallet.",
    "",
    ...line.rows,
    "",
    `<b>${line.count} of ${limits.maxMembers} places taken</b>${line.total === undefined ? "" : `  ·  ${formatShare(line.total)} of supply, limit ${limits.totalPercent}%`}`,
    `Joining closes at ${utcTime(groupBuy.closesAt)}.`,
    ...groupBuy.members.filter((member) => member.status === "dropped").map((member) => `Left out: ${escapeHtml(member.name)}. ${escapeHtml(member.error ?? "")}`)
  ].join("\n");
}

function boardKeyboard(proposal: Proposal, groupBuy: GroupBuy): InlineKeyboardButton[][] {
  if (groupBuy.status !== "open" || (proposal.status !== "pending" && proposal.status !== "approved")) return [];
  return [
    [
      { text: "Join First Buy", callback_data: `gb_join:${proposal.id}` },
      { text: "Leave", callback_data: `gb_leave:${proposal.id}` }
    ],
    [{ text: "Turn Off", callback_data: `gb_off:${proposal.id}` }]
  ];
}

/** Who buys, in order, the coin's own first buy included. */
function lineUp(proposal: Proposal, members: GroupBuyMember[], opening?: OpeningPrice): { rows: string[]; count: number; total?: number } {
  const orders = [toLamports(firstBuySol(proposal)), ...members.map((member) => member.lamports)];
  const tokens = opening && quoteInOrder(opening, orders);
  const rows = orders.map((lamports, index) => {
    const name = index === 0 ? "Coin's first buy" : members[index - 1].name;
    return `${index + 1}. ${escapeHtml(name)}  ·  ${formatSolAmount(lamports)} SOL${tokens ? `  ·  ${formatShare(shareOf(tokens[index], opening))}` : ""}`;
  });
  return { rows, count: members.length, total: tokens && shareOf(sum(tokens), opening) };
}

/** For a coin's cards: whether its group first buy is on and how many are in. Undefined when it can't have one. */
export async function groupBuyBadge(proposal: Proposal, inGroup: boolean): Promise<{ on: boolean; joined: number } | undefined> {
  if (!offeredIn(proposal.chatId) || !inGroup || proposal.launchpad !== "pumpfun") return undefined;
  const groupBuy = await getGroupBuy(proposal.id);
  return { on: groupBuy?.status === "open", joined: joinedMembers(groupBuy).length };
}

/** For the spend card: who buys along with this launch. Empty when nobody does. */
export async function groupBuySpendLines(proposal: Proposal): Promise<string[]> {
  const groupBuy = await getGroupBuy(proposal.id);
  const members = joinedMembers(groupBuy);
  if (groupBuy?.status !== "open" || members.length === 0) return [];
  const line = lineUp(proposal, members, await openingPrice());
  return [
    "",
    `<b>Group first buy: ${plural(members.length)}</b>${line.total === undefined ? "" : `, ${formatShare(line.total)} of supply together with yours`}`,
    ...line.rows,
    `Each member pays from their own wallet. You pay a ${config.JITO_TIP_SOL} SOL tip so that it all goes out together. People can join or leave until you confirm.`
  ];
}

/** After a change to the coin's settings: whoever agreed to the old ones has to confirm again. */
export async function groupBuySettingsChanged(proposal: Proposal): Promise<void> {
  try {
    const out = await cancelOutdatedJoins(proposal.id, ideaFingerprint(proposal));
    if (out.length === 0) return;
    await refreshGroupBuy(proposal.id);
    if (!proposal.chatId) return;
    await telegram.sendMessage(
      proposal.chatId,
      `<b>$${escapeHtml(proposal.symbol)} changed, so its group first buy starts over.</b>\n${out.map((member) => escapeHtml(member.name)).join(", ")}: nothing was charged. Join again if you still want in.`,
      telegramReplyOptions
    );
  } catch (error) {
    logError("group_buy_change_failed", error, { proposalId: proposal.id });
  }
}

// ---------- The launch ----------

const NOBODY_LEFT = "Everyone in the group first buy was left out, so nothing was launched. You can launch without the group.";

/**
 * What the launcher needs to buy for an idea's members, or undefined when nobody has joined. Throws when people are in it
 * and it can't go ahead: it must never turn into a launch without them. `retry`: this launch job has been tried before.
 */
export async function groupBuyRunFor(proposal: Proposal, mode: LaunchMode, payerAddress: string, retry: boolean): Promise<GroupBuyRun | undefined> {
  const first = await getGroupBuy(proposal.id);
  if (!first) return undefined;
  const problem = groupBuyLaunchProblem(first, mode);
  if (problem) throw new NonRetryableLaunchError(problem);
  if (first.status !== "open") return undefined;
  if (joinedMembers(first).length === 0) {
    if (retry && first.members.some((member) => member.status === "dropped")) throw new NonRetryableLaunchError(NOBODY_LEFT);
    return undefined;
  }
  const dropped: GroupBuyRun["dropped"] = [];
  const leaveOut = async (member: { id: number; name: string }, reason: string) => {
    await dropGroupBuyMember(member.id, reason);
    dropped.push({ name: member.name, reason });
    logInfo("group_buy_member_dropped", { proposalId: proposal.id, memberId: member.id, reason });
  };
  return {
    dropped,
    drop: leaveOut,
    async ready(opening) {
      const members = joinedMembers(await getGroupBuy(proposal.id));
      const balances = await readBalances(members.map((member) => member.walletAddress));
      const fingerprint = ideaFingerprint(proposal);
      const ready: ReadyMember[] = [];
      for (const [index, member] of members.entries()) {
        const keypair = await memberKeypair(member);
        const problem =
          member.fingerprint !== fingerprint
            ? "The coin changed after they joined."
            : member.walletAddress === payerAddress
              ? "Their wallet pays for the launch itself."
              : !keypair
                ? "The bot can't open their wallet."
                : balances[index] < walletNeeds(member.lamports)
                  ? "Their wallet is short of SOL."
                  : limitRefusal(opening, limits, toLamports(firstBuySol(proposal)), ready.map((other) => other.lamports), member.lamports);
        if (problem) await leaveOut(member, problem);
        else ready.push({ id: member.id, name: member.name, keypair: keypair!, lamports: member.lamports });
      }
      return ready;
    },
    save: (sent) => markGroupBuySent(proposal.id, sent),
    lost: (launchSignature) => reopenUnlandedGroupBuy(proposal.id, launchSignature)
  };
}

async function memberKeypair(member: GroupBuyMember): Promise<Keypair | undefined> {
  try {
    const keypair = Keypair.fromSecretKey(bs58.decode((await exportWalletSecretBase58("user", String(member.userId))).secretKey));
    return keypair.publicKey.toBase58() === member.walletAddress ? keypair : undefined;
  } catch (error) {
    logError("group_buy_wallet_failed", error, { memberId: member.id });
    return undefined;
  }
}

/** All at once, so everyone is checked against the same moment. A wallet nobody has paid into yet has nothing. */
async function readBalances(addresses: string[]): Promise<bigint[]> {
  if (addresses.length === 0) return [];
  try {
    const result = await solanaRpc<{ value?: ({ lamports: number } | null)[] }>("getMultipleAccounts", [
      addresses,
      { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 } }
    ]);
    if (result?.value?.length !== addresses.length) throw new Error("the RPC gave no answer");
    return result.value.map((account) => BigInt(account?.lamports ?? 0));
  } catch (error) {
    throw new LaunchRetryError(`Couldn't check the group's wallets, so nothing was sent: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Buttons under "the launch didn't work": the bot never launches without the group by itself. */
export async function groupBuyRetryKeyboard(proposalId: number, mode: LaunchMode): Promise<InlineKeyboardButton[][] | undefined> {
  const groupBuy = await getGroupBuy(proposalId).catch(() => undefined);
  if (mode === "api" || groupBuy?.status !== "open") return undefined;
  if (!groupBuy.members.some((member) => member.status === "joined" || member.status === "dropped")) return undefined;
  const again = { text: "Try Again with the Group", callback_data: mode === "group" ? `launch_group:${proposalId}` : `launch_me:${proposalId}` };
  const solo = { text: "Launch without the Group", callback_data: `gb_solo:${mode}:${proposalId}` };
  return joinedMembers(groupBuy).length > 0 ? [[again], [solo]] : [[solo]];
}

/** Before a spend card: why people who joined stand in the way of this launch, with the way around it. */
export async function groupBuyBlock(proposalId: number, mode: LaunchMode): Promise<{ text: string; keyboard: InlineKeyboardButton[][] } | undefined> {
  const groupBuy = await getGroupBuy(proposalId);
  const text = groupBuy && groupBuyLaunchProblem(groupBuy, mode);
  if (!text) return undefined;
  const solo = { text: "Launch without the Group", callback_data: `gb_solo:${mode}:${proposalId}` };
  return { text, keyboard: mode === "api" || groupBuy.status !== "open" ? [] : [[solo]] };
}

/** How many people are in line, for a test run's message. */
export async function groupBuySize(proposalId: number): Promise<number> {
  return joinedMembers(await getGroupBuy(proposalId)).length;
}

/** The launch is recorded: save and show how each member's buy ended. Never throws: the coin is live either way. */
export async function recordGroupBuyResult(proposalId: number, result: LaunchResult): Promise<void> {
  try {
    if (result.groupBuy) {
      await finishGroupBuy(proposalId, result.groupBuy.members.map(({ id, outcome }) => ({ id, status: outcome, error: outcomeNote(outcome) })));
    }
  } catch (error) {
    logError("group_buy_result_not_recorded", error, { proposalId });
    settleGroupBuysSoon();
  }
  await refreshGroupBuy(proposalId);
}

/** The launch didn't work, or nobody knows: shows who was left out, and looks into what went out. Never throws. */
export async function groupBuyLaunchFailed(proposalId: number): Promise<void> {
  const groupBuy = await getGroupBuy(proposalId).catch(() => undefined);
  if (!groupBuy) return;
  await refreshGroupBuy(proposalId);
  if (groupBuy.status === "sent") settleGroupBuysSoon();
}

// ---------- A launch the bot lost track of ----------

/** Looks again in a while. For right after a launch whose outcome couldn't be told. */
export function settleGroupBuysSoon(delayMs = 30_000): void {
  if (settleTimer) return;
  settleTimer = setTimeout(() => {
    settleTimer = undefined;
    void settleGroupBuys();
  }, delayMs);
  settleTimer.unref();
}

/**
 * Finds out what became of launches that went out with a group first buy and were never settled, because the bot was
 * restarted or the network went quiet. Everything needed was saved before sending. Only looks: it never sends anything.
 */
export async function settleGroupBuys(): Promise<void> {
  if (settling) return;
  settling = true;
  try {
    for (const groupBuy of await listUnsettledGroupBuys()) {
      await settle(groupBuy).catch((error) => {
        logError("group_buy_settle_failed", error, { proposalId: groupBuy.proposalId });
        settleGroupBuysSoon(SETTLE_RETRY_MS);
      });
    }
  } catch (error) {
    logError("group_buys_unsettled_failed", error);
    settleGroupBuysSoon(SETTLE_RETRY_MS);
  } finally {
    settling = false;
  }
}

async function settle(groupBuy: GroupBuy): Promise<void> {
  const { proposalId, mint, launchSignature, lastValidBlockHeight, jobId } = groupBuy;
  const proposal = await getProposal(proposalId);
  if (!proposal || !mint || !launchSignature || lastValidBlockHeight === undefined) return;
  const members = groupBuy.members.filter((member) => member.status === "sent" && member.signature);
  const outcome = await watchBundle(`settle:${proposalId}`, {
    mint,
    launchSignature,
    lastValidBlockHeight,
    members: members.map((member) => ({
      signature: member.signature!,
      tokenAccount: tokenAccountOf(new PublicKey(member.walletAddress), new PublicKey(mint)).toBase58()
    }))
  });
  logInfo("group_buy_settled", { proposalId, outcome: outcome.launch });
  if (outcome.launch === "unknown") return settleGroupBuysSoon(SETTLE_RETRY_MS);

  const job = jobId === undefined ? undefined : await getLaunchJob(jobId);
  const chats = [...new Set([proposal.chatId, job?.chatId].filter((chat) => chat !== undefined))];
  const tell = async (text: string, keyboard?: InlineKeyboardButton[][]) => {
    for (const chat of chats) {
      await telegram
        .sendMessage(chat, text, { ...telegramReplyOptions, ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}) })
        .catch((error) => logError("group_buy_settled_notice_failed", error, { proposalId }));
    }
  };

  if (outcome.launch !== "landed") {
    await reopenUnlandedGroupBuy(proposalId, launchSignature);
    if (jobId !== undefined) await recordLostLaunch(jobId);
    await refreshGroupBuy(proposalId);
    await tell(`<b>Checked: $${escapeHtml(proposal.symbol)} (#${proposalId}) did not launch.</b>\nNobody in the group first buy was charged. It's safe to launch it again.`);
    return;
  }

  const wasRecorded = proposal.status === "launched";
  if (!wasRecorded) await recordFoundLaunch(groupBuy);
  if (proposal.customCaPattern) await markCustomCaOrderUsed(proposalId);
  await finishGroupBuy(proposalId, members.map((member, index) => ({ id: member.id, status: outcome.members[index], error: outcomeNote(outcome.members[index]) })));
  await refreshGroupBuy(proposalId);
  if (wasRecorded) return;
  const result: LaunchResult = {
    launchpad: "pumpfun",
    dryRun: false,
    mint,
    signature: launchSignature,
    explorerUrl: `https://solscan.io/tx/${launchSignature}`,
    groupBuy: resultOf(members.map((member, index) => ({ ...member, status: outcome.members[index] })), await openingPrice()),
    message: `Checked: ${proposal.name} ($${proposal.symbol}) did launch.`
  };
  await helpers.updateLaunchCard(proposalId, result);
  const shares = effectiveFeeShares(proposal);
  const note = shares && shares !== NO_FEE_SHARES ? `\n&#9888; Its fee sharing may not be set up. An admin can run <code>/retryfees ${proposalId}</code>.` : "";
  await tell(launchMessage(result, proposalId) + note, launchKeyboard(result));
}

/** What to keep about a buy that didn't clearly go through. */
export function outcomeNote(outcome: "bought" | "failed" | "unknown"): string | undefined {
  if (outcome === "failed") return "Their buy didn't go through.";
  return outcome === "unknown" ? "The bot couldn't confirm their buy." : undefined;
}

function resultOf(members: GroupBuyMember[], opening?: OpeningPrice): NonNullable<LaunchResult["groupBuy"]> {
  return {
    supply: opening?.supply ?? 1_000_000_000_000_000n,
    dropped: [],
    members: members.map((member) => ({
      id: member.id,
      name: member.name,
      tokens: member.tokens ?? 0n,
      outcome: member.status === "bought" || member.status === "failed" ? member.status : "unknown"
    }))
  };
}

// ---------- Small things ----------

function mention(ctx: Context): string {
  return `<a href="tg://user?id=${ctx.from!.id}">${escapeHtml(ctx.from!.first_name || "You")}</a>`;
}

async function quickBalance(address: string): Promise<number | undefined> {
  return Promise.race([
    getSolBalance(address).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(resolve, 4_000, undefined).unref())
  ]);
}

/** To four decimals, upwards, so adding exactly this much is enough. */
function roundUp(lamports: bigint): bigint {
  return ((lamports + 99_999n) / 100_000n) * 100_000n;
}

function formatTokens(tokens: bigint): string {
  const millions = Number(tokens) / 1e12;
  return millions >= 1 ? `${millions.toFixed(2)}M tokens` : `${(millions * 1000).toFixed(1)}K tokens`;
}

function plural(count: number): string {
  return `${count} member${count === 1 ? "" : "s"}`;
}

function utcTime(date: Date): string {
  return `${date.toISOString().slice(11, 16)} UTC`;
}

function pairs<T>(items: T[]): T[][] {
  const rows: T[][] = [];
  for (let index = 0; index < items.length; index += 2) rows.push(items.slice(index, index + 2));
  return rows;
}
