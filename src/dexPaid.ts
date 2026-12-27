// /dexpaid: a group buys DexScreener's Enhanced Token Info for a Solana token, what traders call "Dex paid": the token's
// logo, banner, description and links on its DexScreener page. Bags takes the order and builds the payment, the group's
// launch wallet pays it once the bot has checked it (dexOrders.ts), and the bot follows the order until DexScreener
// approves or rejects it, telling the group. Group admins only, in their group, and only with DEX_ORDERS_ENABLED.
import crypto from "node:crypto";
import bs58 from "bs58";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { Context, Telegraf } from "telegraf";
import type { InlineKeyboardButton } from "telegraf/types";
import { config, requireAdmin } from "./config.js";
import {
  createDexOrderRecord,
  currentGroupChatId,
  findLatestDexOrder,
  findLaunchedIdea,
  findLiveDexOrder,
  listUnsettledDexOrders,
  setDexOrderStatus,
  type DexOrderRecord,
  type DexOrderStatus
} from "./db.js";
import {
  createDexOrder,
  currentBlockHeight,
  dexOrderAvailable,
  dexProfileStatus,
  RpcRefused,
  sendSignedTransaction,
  signatureStatus,
  submitDexPayment,
  usdcBalance,
  type BagsDexOrder
} from "./dexApi.js";
import {
  DESCRIPTION_MAX,
  DESCRIPTION_MIN,
  PaymentRefused,
  checkPaymentTransaction,
  formatSol,
  isHttpsUrl,
  listingImageProblem,
  parseListingLinks,
  type ListingLink,
  type PaymentCheck
} from "./dexOrders.js";
import { uploadListingImage } from "./launchpads/metadata.js";
import { logError, logInfo } from "./logger.js";
import { escapeAttr, escapeHtml, telegramReplyOptions } from "./messages.js";
import type { Proposal } from "./types.js";
import { exportPumpPortalWallet, getSolBalance, getWalletSummary } from "./wallets.js";

/** What the bot's main file lends this one. */
export interface DexPaidHelpers {
  isBotAdmin(ctx: Context): Promise<boolean>;
  inBackground(ctx: Context, label: string, work: () => Promise<unknown>): void;
  safeAnswerCallback(ctx: Context, text: string): Promise<void>;
  audit(ctx: Context, action: string, proposalId?: number, details?: unknown): void;
  formatError(error: unknown): string;
}

type Step = "description" | "icon" | "header" | "links" | "review";
type Input = Exclude<Step, "review">;
const STEPS: Step[] = ["description", "icon", "header", "links", "review"];

interface Draft {
  chatId: string;
  userId: number;
  token: string;
  step: Step;
  description?: string;
  /** An https link, or "telegram:<file id>" for a photo sent in the chat. */
  icon?: string;
  header?: string;
  links?: ListingLink[];
  /** Set when the group launched this coin through the bot; its details fill in the listing. */
  launched?: { name: string; symbol: string };
  promptMessageId?: number;
  /** Set while Bags is being asked for a price, so a second tap doesn't place a second order. */
  quoting?: boolean;
  touchedAt: number;
}

interface Quote {
  id: string;
  chatId: string;
  userId: number;
  token: string;
  order: BagsDexOrder;
  payer: string;
  check: PaymentCheck;
  createdAt: number;
  state: "open" | "paying";
}

const DRAFT_TTL_MS = 30 * 60_000;
// Bags' transaction lives as long as its blockhash, about a minute.
const QUOTE_TTL_MS = 60_000;
const MAX_PRIORITY_FEE_LAMPORTS = 10_000_000n;
const CONFIRM_TIMEOUT_MS = 90_000;
const CONFIRM_POLL_MS = 2_000;
const WATCH_DAYS = 14;
const SUBMIT_TRIES_BEFORE_WARNING = 5;

const drafts = new Map<string, Draft>();
const quotes = new Map<string, Quote>();
/** Tokens whose payment is being sent right now. */
const paying = new Set<string>();
const watched = new Map<number, { order: DexOrderRecord; submitTries: number }>();
let watchTimer: NodeJS.Timeout | undefined;
let telegram: Telegraf["telegram"] | undefined;

/** Payments being sent right now. */
export function dexPaymentsInFlight(): number {
  return paying.size;
}

export function registerDexPaid(bot: Telegraf, helpers: DexPaidHelpers): void {
  telegram = bot.telegram;

  bot.command("dexpaid", (ctx) => startOrder(ctx, ctx.message.text, helpers));
  bot.command("dexstatus", (ctx) => helpers.inBackground(ctx, "dex_status_failed", () => replyStatus(ctx, ctx.message.text)));

  bot.on("text", async (ctx, next) => {
    const draft = draftFor(ctx);
    const text = ctx.message.text;
    if (!draft || draft.step === "review" || text.startsWith("/") || !repliesTo(ctx.message, draft)) return next();
    try {
      applyText(draft, draft.step, text.trim());
      await ask(ctx, draft, nextStep(draft.step));
    } catch (error) {
      await ctx.reply(helpers.formatError(error), telegramReplyOptions);
    }
  });

  bot.on("photo", async (ctx, next) => {
    const draft = draftFor(ctx);
    if (!draft || (draft.step !== "icon" && draft.step !== "header") || !repliesTo(ctx.message, draft)) return next();
    const photo = ctx.message.photo.at(-1);
    if (!photo) return;
    try {
      const problem = listingImageProblem(draft.step, photo.width, photo.height);
      if (problem) return void (await ctx.reply(problem));
      draft[draft.step] = `telegram:${photo.file_id}`;
      await ask(ctx, draft, nextStep(draft.step));
    } catch (error) {
      await ctx.reply(helpers.formatError(error), telegramReplyOptions);
    }
  });

  bot.on("document", async (ctx, next) => {
    const draft = draftFor(ctx);
    if (!draft || (draft.step !== "icon" && draft.step !== "header") || !repliesTo(ctx.message, draft)) return next();
    await ctx.reply("Send the image as a photo rather than a file, or paste an https link to it.");
  });

  bot.action(/^dexpaid:(keep|skip|cancel|quote):(description|icon|header|links|review):(\d+)$/, (ctx) =>
    onButton(ctx, ctx.match[1] as "keep" | "skip" | "cancel" | "quote", ctx.match[2] as Step, Number(ctx.match[3]), helpers)
  );
  bot.action(/^dexpaid:pay:([a-f0-9]{16})$/, (ctx) => onPay(ctx, ctx.match[1], helpers));

  // Orders paid before a restart are followed again. One query at startup; after that only changes touch the database.
  void resumeWatching();
}

async function startOrder(ctx: Context, text: string, helpers: DexPaidHelpers): Promise<void> {
  if (!config.DEX_ORDERS_ENABLED) return void (await ctx.reply("Dex paid orders aren't turned on for this bot."));
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
    return void (await ctx.reply("Use /dexpaid in your group: the group's launch wallet pays for it."));
  }
  if (!(await helpers.isBotAdmin(ctx))) return void (await ctx.reply("Admin command only."));
  const token = text.trim().split(/\s+/)[1] ?? "";
  if (!isSolanaAddress(token)) {
    return void (await ctx.reply("Usage: <code>/dexpaid &lt;token address&gt;</code>, for a Solana token.", telegramReplyOptions));
  }
  const chatId = String(ctx.chat.id);
  const userId = ctx.from?.id;
  if (userId === undefined) return void (await ctx.reply("I could not identify you."));

  helpers.inBackground(ctx, "dex_order_start_failed", async () => {
    const wallet = await getWalletSummary("group_portal", chatId);
    if (!wallet) return void (await ctx.reply("This group has no launch wallet yet. An admin can make one with /groupwallet, then fund it."));
    const blocker = await whyNotOrderable(token);
    if (blocker) return void (await ctx.reply(blocker, telegramReplyOptions));

    const idea = await findLaunchedIdea(token, chatId);
    const draft: Draft = {
      chatId,
      userId,
      token,
      step: "description",
      touchedAt: Date.now(),
      ...(idea ? fromLaunch(idea) : {})
    };
    drafts.set(draftKey(chatId, userId), draft);
    await ask(ctx, draft, "description");
  });
}

/** Why a new order can't be placed for the token, or undefined if it can. Asks this bot's records, DexScreener and Bags. */
async function whyNotOrderable(token: string): Promise<string | undefined> {
  const ours = await findLiveDexOrder(token);
  if (ours) {
    return ours.status === "approved"
      ? "This token is already Dex paid."
      : `There's already a Dex paid order for this token from this bot (${statusLabel(ours.status)}).`;
  }
  const status = await dexProfileStatus(token).catch((error) => {
    logError("dex_profile_status_failed", error, { token });
    return undefined;
  });
  if (status === "approved") return "This token is already Dex paid: it has a DexScreener profile.";
  if (status === "processing" || status === "on-hold") return "DexScreener is already reviewing a profile order for this token.";
  if (!(await dexOrderAvailable(token))) return "Bags can't take a DexScreener order for this token right now. It may already have a profile.";
  return undefined;
}

function fromLaunch(idea: Proposal): Partial<Draft> {
  const links: ListingLink[] = [];
  const launchLinks: Array<[string, string | undefined]> = [
    ["Website", idea.website],
    ["X", idea.twitter],
    ["Telegram", idea.telegram]
  ];
  for (const [label, url] of launchLinks) if (url && isHttpsUrl(url)) links.push({ label, url });
  return {
    description: idea.description.length >= DESCRIPTION_MIN ? idea.description.slice(0, DESCRIPTION_MAX) : undefined,
    icon: idea.image,
    links: links.length > 0 ? links : undefined,
    launched: { name: idea.name, symbol: idea.symbol }
  };
}

function applyText(draft: Draft, step: Input, value: string): void {
  if (step === "description") {
    if (value.length < DESCRIPTION_MIN || value.length > DESCRIPTION_MAX) {
      throw new Error(`The description has to be ${DESCRIPTION_MIN}-${DESCRIPTION_MAX} characters.`);
    }
    draft.description = value;
  } else if (step === "icon" || step === "header") {
    if (!isHttpsUrl(value)) throw new Error("Send the image as a photo, or paste an https link to it.");
    draft[step] = value;
  } else {
    draft.links = parseListingLinks(value);
  }
}

async function ask(ctx: Context, draft: Draft, step: Step): Promise<void> {
  draft.step = step;
  draft.touchedAt = Date.now();
  if (step === "review") return showReview(ctx, draft);

  const prefilled = hasValue(draft, step);
  const button = (text: string, action: string): InlineKeyboardButton => ({ text, callback_data: `dexpaid:${action}:${step}:${draft.userId}` });
  const buttons = [
    ...(prefilled ? [button("Keep", "keep")] : []),
    ...(step === "links" ? [button("No links", "skip")] : []),
    button("Cancel", "cancel")
  ];
  const sent = await ctx.reply(promptText(draft, step), { ...telegramReplyOptions, reply_markup: { inline_keyboard: [buttons] } });
  draft.promptMessageId = sent.message_id;
}

function promptText(draft: Draft, step: Input): string {
  const number = STEPS.indexOf(step) + 1;
  const lines = [`<b>Dex paid · ${number}/4</b> for <code>${escapeHtml(draft.token)}</code>`, ""];
  const fromLaunchNote = (shown: string, plural = false) => ["", `From the launch: ${shown}`, `Tap Keep to use ${plural ? "them" : "it"}.`];
  if (step === "description") {
    lines.push(`Reply to this message with the token's description for DexScreener (${DESCRIPTION_MIN}-${DESCRIPTION_MAX} characters).`);
    if (draft.description) lines.push(...fromLaunchNote(`<i>${escapeHtml(clip(draft.description, 300))}</i>`));
  } else if (step === "icon") {
    lines.push("Reply to this message with the logo: a square image, at least 100×100, as a photo or an https link.");
    if (draft.icon) lines.push(...fromLaunchNote(imageLabel(draft.icon)));
  } else if (step === "header") {
    lines.push("Reply to this message with the banner: a 3:1 image like 1500×500, as a photo or an https link.");
    if (draft.header) lines.push(...fromLaunchNote(imageLabel(draft.header)));
  } else {
    lines.push(
      "Reply to this message with the links, one per line, like:",
      "<code>Website: https://…</code>",
      "<code>X: https://x.com/…</code>",
      "<code>Telegram: https://t.me/…</code>"
    );
    if (draft.links?.length) lines.push(...fromLaunchNote(["", ...draft.links.map(linkLine)].join("\n"), true));
  }
  return lines.join("\n");
}

async function showReview(ctx: Context, draft: Draft): Promise<void> {
  const wallet = await getWalletSummary("group_portal", draft.chatId);
  const links = draft.links ?? [];
  const lines = [
    "<b>Dex paid · review</b>",
    "",
    `Token: <code>${escapeHtml(draft.token)}</code>${
      draft.launched ? ` (${escapeHtml(draft.launched.name)}, $${escapeHtml(draft.launched.symbol)}, launched here)` : ""
    }`,
    `Description: <i>${escapeHtml(clip(draft.description ?? "", 200))}</i>`,
    `Logo: ${imageLabel(draft.icon ?? "")}`,
    `Banner: ${imageLabel(draft.header ?? "")}`,
    `Links: ${links.length === 0 ? "none" : ""}`,
    ...links.map(linkLine),
    "",
    wallet
      ? `Paid in USDC from the group's launch wallet <code>${escapeHtml(wallet.address)}</code>, which needs the price in USDC plus a little SOL for the network fee.`
      : "This group has no launch wallet.",
    "Tap <b>Get price</b>: Bags quotes it, and nothing is paid until you confirm. DexScreener reviews every order and can reject it."
  ];
  const sent = await ctx.reply(lines.join("\n"), { ...telegramReplyOptions, reply_markup: { inline_keyboard: reviewButtons(draft) } });
  draft.promptMessageId = sent.message_id;
}

function reviewButtons(draft: Draft): InlineKeyboardButton[][] {
  return [
    [
      { text: "Get price", callback_data: `dexpaid:quote:review:${draft.userId}` },
      { text: "Cancel", callback_data: `dexpaid:cancel:review:${draft.userId}` }
    ]
  ];
}

async function onButton(
  ctx: Context,
  action: "keep" | "skip" | "cancel" | "quote",
  step: Step,
  ownerId: number,
  helpers: DexPaidHelpers
): Promise<void> {
  if (ctx.from?.id !== ownerId) return helpers.safeAnswerCallback(ctx, "Only the admin who started this order can use these buttons.");
  const draft = drafts.get(draftKey(String(ctx.chat?.id), ownerId));
  if (!draft || expired(draft)) return helpers.safeAnswerCallback(ctx, "This order has ended. Start again with /dexpaid.");
  if (draft.step !== step) return helpers.safeAnswerCallback(ctx, "That step is already done.");

  if (action === "cancel") {
    drop(draft);
    await helpers.safeAnswerCallback(ctx, "Cancelled.");
    await ctx.editMessageReplyMarkup(undefined).catch(() => undefined);
    await ctx.reply("Dex paid order cancelled. Nothing was paid.");
    return;
  }
  if (!(await helpers.isBotAdmin(ctx))) return helpers.safeAnswerCallback(ctx, "Admin command only.");

  if (action === "quote") {
    if (step !== "review") return helpers.safeAnswerCallback(ctx, "Finish the steps first.");
    if (draft.quoting) return helpers.safeAnswerCallback(ctx, "Already asking Bags for a price...");
    draft.quoting = true;
    await helpers.safeAnswerCallback(ctx, "Asking Bags for a price...");
    helpers.inBackground(ctx, "dex_order_quote_failed", () =>
      quote(ctx, draft).finally(() => {
        draft.quoting = false;
      })
    );
    return;
  }
  if (step === "review") return helpers.safeAnswerCallback(ctx, "That step is already done.");
  if (action === "skip") {
    if (step !== "links") return helpers.safeAnswerCallback(ctx, "This step can't be skipped.");
    draft.links = [];
  } else if (!hasValue(draft, step)) {
    return helpers.safeAnswerCallback(ctx, "There's nothing to keep: reply with it instead.");
  }
  await helpers.safeAnswerCallback(ctx, action === "skip" ? "No links." : "Kept.");
  await ask(ctx, draft, nextStep(step));
}

/** Places the order with Bags, checks its payment, and shows the price with a Pay button. Nothing is paid yet. */
async function quote(ctx: Context, draft: Draft): Promise<void> {
  if (config.DRY_RUN) {
    drop(draft);
    await ctx.reply(
      "&#129514; Dry run: the bot would now ask Bags for a price and pay it from the group wallet. Nothing was ordered.",
      telegramReplyOptions
    );
    return;
  }
  const blocker = await whyNotOrderable(draft.token);
  if (blocker) {
    drop(draft);
    await ctx.reply(blocker, telegramReplyOptions);
    return;
  }
  const wallet = await getWalletSummary("group_portal", draft.chatId);
  if (!wallet) throw new Error("This group has no launch wallet.");
  if (wallet.keyError) throw new Error(wallet.keyError);
  if (!draft.description || !draft.icon || !draft.header) throw new Error("The listing is missing its description, logo or banner.");

  const [iconImageUrl, headerImageUrl] = await Promise.all([
    publicImageUrl(draft.icon, `${draft.token}-logo`),
    publicImageUrl(draft.header, `${draft.token}-banner`)
  ]);
  const order = await createDexOrder({
    tokenAddress: draft.token,
    description: draft.description,
    iconImageUrl,
    headerImageUrl,
    payerWallet: wallet.address,
    ...(draft.links?.length ? { links: draft.links } : {}),
    payWithSol: false
  });
  logInfo("dex_order_created", { token: draft.token, orderUuid: order.orderUUID, priceUsdc: order.priceUSDC, recipient: order.recipientWallet });
  const check = checkPayment(order, wallet.address);

  // The price is paid in USDC; the network fee, and opening Bags' USDC account if it needs it, in SOL.
  const solNeeded = check.networkFeeLamports + check.rentLamports;
  const [usdc, sol] = await Promise.all([
    usdcBalance(wallet.address).catch(() => undefined),
    getSolBalance(wallet.address)
      .then((value) => BigInt(Math.floor(value * 1e9)))
      .catch(() => undefined)
  ]);
  if ((usdc !== undefined && usdc < check.usdc) || (sol !== undefined && sol < solNeeded)) {
    await ctx.reply(
      [
        `The group wallet can't pay for this yet: it needs <b>${formatUsdc(check.usdc)} USDC</b> plus about ${formatSol(solNeeded)} SOL ` +
          `for the network fee, and it has ${usdc === undefined ? "an unknown amount of" : formatUsdc(usdc)} USDC and ` +
          `${sol === undefined ? "an unknown amount of" : formatSol(sol)} SOL.`,
        `Send the USDC and a little SOL to <code>${escapeHtml(wallet.address)}</code> (the same address takes both), then tap Get price again.`
      ].join("\n"),
      { ...telegramReplyOptions, reply_markup: { inline_keyboard: reviewButtons(draft) } }
    );
    return;
  }

  const id = crypto.randomBytes(8).toString("hex");
  quotes.set(id, { id, chatId: draft.chatId, userId: draft.userId, token: draft.token, order, payer: wallet.address, check, createdAt: Date.now(), state: "open" });
  const paidIn = check.usdc > 0n ? `${formatUsdc(check.usdc)} USDC` : `${formatSol(check.lamports)} SOL`;
  await ctx.reply(
    [
      "<b>Dex paid · confirm payment</b>",
      "",
      `Token: <code>${escapeHtml(draft.token)}</code>`,
      `Bags' price: <b>$${order.priceUSDC.toFixed(2)}</b>, paid as <b>${paidIn}</b>`,
      `Network fee: about ${formatSol(check.networkFeeLamports + check.rentLamports)} SOL`,
      `From: the group's launch wallet <code>${escapeHtml(wallet.address)}</code>`,
      `To: Bags <code>${escapeHtml(order.recipientWallet)}</code>`,
      `Order: <code>${escapeHtml(order.orderUUID)}</code>`,
      "",
      "This price holds for about a minute. DexScreener reviews every order and can reject it."
    ].join("\n"),
    {
      ...telegramReplyOptions,
      reply_markup: {
        inline_keyboard: [
          [
            { text: `Pay ${paidIn}`, callback_data: `dexpaid:pay:${id}` },
            { text: "Cancel", callback_data: `dexpaid:cancel:review:${draft.userId}` }
          ]
        ]
      }
    }
  );
}

async function onPay(ctx: Context, id: string, helpers: DexPaidHelpers): Promise<void> {
  const found = quotes.get(id);
  if (!found || found.state !== "open") return helpers.safeAnswerCallback(ctx, "This price is no longer valid. Tap Get price again.");
  if (String(ctx.chat?.id) !== found.chatId || ctx.from?.id !== found.userId) {
    return helpers.safeAnswerCallback(ctx, "Only the admin who started this order can pay it.");
  }
  if (!(await helpers.isBotAdmin(ctx))) return helpers.safeAnswerCallback(ctx, "Admin command only.");
  if (Date.now() - found.createdAt > QUOTE_TTL_MS) {
    quotes.delete(id);
    return helpers.safeAnswerCallback(ctx, "This price expired. Tap Get price again.");
  }
  if (paying.has(found.token)) return helpers.safeAnswerCallback(ctx, "A payment for this token is already being sent.");

  found.state = "paying";
  paying.add(found.token);
  await helpers.safeAnswerCallback(ctx, "Paying...");
  await ctx.editMessageReplyMarkup(undefined).catch(() => undefined);
  helpers.inBackground(ctx, "dex_order_payment_failed", () =>
    pay(ctx, found, helpers).finally(() => {
      paying.delete(found.token);
      quotes.delete(id);
    })
  );
}

/**
 * Signs Bags' transaction with the group wallet and sends it, once. The order is recorded before sending, so whatever
 * happens next it's followed until it lands or can't any more. A payment whose fate is unknown is never sent again.
 */
async function pay(ctx: Context, quote: Quote, helpers: DexPaidHelpers): Promise<void> {
  if ((await currentBlockHeight()) >= quote.order.lastValidBlockHeight - 10) {
    throw new Error("This price expired before it was paid, so nothing was paid. Tap Get price again.");
  }
  if (await findLiveDexOrder(quote.token)) throw new Error("There's already a Dex paid order for this token from this bot.");

  const wallet = await exportPumpPortalWallet("group", quote.chatId);
  if (wallet.address !== quote.payer) throw new Error("The group wallet changed since this price was quoted. Tap Get price again.");
  const signer = Keypair.fromSecretKey(bs58.decode(wallet.secretKey));
  if (signer.publicKey.toBase58() !== quote.payer) throw new Error("The group wallet's key doesn't match its address, so nothing was paid.");
  checkPayment(quote.order, quote.payer);

  const transaction = VersionedTransaction.deserialize(bs58.decode(quote.order.transaction));
  transaction.sign([signer]);
  const signature = bs58.encode(transaction.signatures[0]);
  const record = await createDexOrderRecord({
    tokenAddress: quote.token,
    chatId: quote.chatId,
    orderUuid: quote.order.orderUUID,
    payerAddress: quote.payer,
    recipientAddress: quote.order.recipientWallet,
    lamports: quote.check.lamports,
    usdc: quote.check.usdc,
    priceUsdc: quote.order.priceUSDC,
    signature,
    lastValidBlockHeight: quote.order.lastValidBlockHeight,
    createdBy: quote.userId
  });
  helpers.audit(ctx, "dex_order_signed", undefined, {
    token: quote.token,
    orderUuid: quote.order.orderUUID,
    signature,
    lamports: quote.check.lamports.toString(),
    usdc: quote.check.usdc.toString(),
    recipient: quote.order.recipientWallet
  });

  try {
    await sendSignedTransaction(Buffer.from(transaction.serialize()).toString("base64"));
  } catch (error) {
    if (error instanceof RpcRefused) {
      await setDexOrderStatus(record.id, "failed", error.message);
      throw new Error(`Solana refused the payment, so nothing was paid: ${error.message}`);
    }
    const order = (await setDexOrderStatus(record.id, "unconfirmed", errorText(error))) ?? record;
    watch(order);
    await ctx.reply("The bot couldn't tell whether the payment went out. It keeps checking and posts here, so don't pay again meanwhile.");
    return;
  }

  const outcome = await waitForLanding(signature, quote.order.lastValidBlockHeight);
  if (outcome === "unknown") {
    watch((await setDexOrderStatus(record.id, "unconfirmed")) ?? record);
    await ctx.reply(`Sent (${txLink(signature)}). Waiting for Solana to confirm it; the bot posts here when it does.`, telegramReplyOptions);
    return;
  }
  if (outcome !== "landed") {
    await setDexOrderStatus(record.id, "failed", outcome === "expired" ? "never landed" : "failed on-chain");
    throw new Error(
      outcome === "expired"
        ? "The payment never landed, so nothing was paid. Tap Get price to try again."
        : `The payment failed on Solana (${txLink(signature)}), so Bags wasn't paid. Only the network fee was spent.`
    );
  }

  drops(quote.chatId, quote.userId);
  await afterPayment((await setDexOrderStatus(record.id, "paid")) ?? record);
}

async function waitForLanding(signature: string, lastValidBlockHeight: number): Promise<"landed" | "failed" | "expired" | "unknown"> {
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const status = await signatureStatus(signature).catch(() => undefined);
    if (status?.err) return "failed";
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return "landed";
    const height = await currentBlockHeight().catch(() => undefined);
    if (status === null && height !== undefined && height > lastValidBlockHeight) return "expired";
    await new Promise((resolve) => setTimeout(resolve, CONFIRM_POLL_MS));
  }
  return "unknown";
}

/** The payment landed: tell Bags, then the group, and follow the order until DexScreener decides. */
async function afterPayment(order: DexOrderRecord): Promise<void> {
  try {
    const submitted = await submitPayment(order);
    await notify(submitted, paidMessage(submitted, true));
    watch(submitted);
  } catch (error) {
    logError("dex_order_submit_failed", error, { orderId: order.id, orderUuid: order.orderUuid });
    await notify(order, paidMessage(order, false));
    watch(order);
  }
}

async function submitPayment(order: DexOrderRecord): Promise<DexOrderRecord> {
  await submitDexPayment(order.orderUuid, order.signature);
  return (await setDexOrderStatus(order.id, "submitted")) ?? { ...order, status: "submitted" };
}

function watch(order: DexOrderRecord): void {
  watched.set(order.id, { order, submitTries: watched.get(order.id)?.submitTries ?? 0 });
  scheduleWatch();
}

function scheduleWatch(): void {
  if (watchTimer || watched.size === 0) return;
  watchTimer = setTimeout(() => {
    watchTimer = undefined;
    void checkWatched().finally(scheduleWatch);
  }, config.DEX_ORDER_POLL_MS);
  watchTimer.unref();
}

async function checkWatched(): Promise<void> {
  for (const entry of [...watched.values()]) {
    try {
      await checkOrder(entry);
    } catch (error) {
      logError("dex_order_check_failed", error, { orderId: entry.order.id });
    }
  }
}

async function checkOrder(entry: { order: DexOrderRecord; submitTries: number }): Promise<void> {
  let { order } = entry;
  if (Date.now() - Date.parse(order.createdAt) > WATCH_DAYS * 24 * 60 * 60_000) {
    watched.delete(order.id);
    logInfo("dex_order_unwatched", { orderId: order.id, status: order.status });
    return;
  }

  if (order.status === "sending" || order.status === "unconfirmed") {
    const status = await signatureStatus(order.signature);
    if (status?.err) {
      await finish(order, "failed", "failed on-chain");
      await notify(order, `&#9888; The Dex paid payment for <code>${escapeHtml(order.tokenAddress)}</code> failed on Solana (${txLink(order.signature)}), so Bags wasn't paid.`);
      return;
    }
    if (status?.confirmationStatus !== "confirmed" && status?.confirmationStatus !== "finalized") {
      if (status === null && (await currentBlockHeight()) > order.lastValidBlockHeight) {
        await finish(order, "failed", "never landed");
        await notify(order, `The Dex paid payment for <code>${escapeHtml(order.tokenAddress)}</code> never landed, so nothing was paid. Start again with /dexpaid.`);
      }
      return;
    }
    order = entry.order = (await setDexOrderStatus(order.id, "paid")) ?? { ...order, status: "paid" };
    await afterPayment(order);
    return;
  }

  if (order.status === "paid") {
    try {
      order = entry.order = await submitPayment(order);
      await notify(order, paidMessage(order, true));
    } catch (error) {
      entry.submitTries += 1;
      logError("dex_order_submit_failed", error, { orderId: order.id, tries: entry.submitTries });
      if (entry.submitTries === SUBMIT_TRIES_BEFORE_WARNING) {
        await notify(
          order,
          `&#9888; Bags still hasn't taken the payment for Dex paid order <code>${escapeHtml(order.orderUuid)}</code> (${txLink(order.signature)}). ` +
            "The bot keeps trying; Bags' support can help with that order id and transaction."
        );
      }
    }
    return;
  }

  if (order.status === "submitted") {
    // A few minutes early, because DexScreener's clock isn't this one.
    const status = await dexProfileStatus(order.tokenAddress, new Date(Date.parse(order.createdAt) - 5 * 60_000));
    if (status === "approved") {
      await finish(order, "approved");
      await notify(
        order,
        `&#127881; <b>Dex paid!</b> <code>${escapeHtml(order.tokenAddress)}</code> now has its DexScreener profile: ` +
          `<a href="https://dexscreener.com/solana/${escapeAttr(order.tokenAddress)}">see it on DexScreener</a>.`
      );
    } else if (status === "rejected" || status === "cancelled") {
      await finish(order, "rejected", status);
      await notify(
        order,
        `&#10060; DexScreener ${status} the Dex paid order for <code>${escapeHtml(order.tokenAddress)}</code>. ` +
          `Ask Bags' support about it with order <code>${escapeHtml(order.orderUuid)}</code>.`
      );
    }
  }
}

async function finish(order: DexOrderRecord, status: DexOrderStatus, error?: string): Promise<void> {
  await setDexOrderStatus(order.id, status, error);
  watched.delete(order.id);
}

async function resumeWatching(attempt = 1): Promise<void> {
  try {
    for (const order of await listUnsettledDexOrders()) watch(order);
  } catch (error) {
    logError("dex_orders_load_failed", error, { attempt });
    if (attempt < 5) setTimeout(() => void resumeWatching(attempt + 1), 60_000).unref();
  }
}

/** Posts in the order's group, following it if it has since become a supergroup. */
async function notify(order: DexOrderRecord, text: string): Promise<void> {
  if (!telegram) return;
  const chatId = await currentGroupChatId(order.chatId).catch(() => order.chatId);
  await telegram
    .sendMessage(chatId, text, telegramReplyOptions)
    .catch((error) => logError("dex_order_notice_failed", error, { orderId: order.id }));
}

function paidMessage(order: DexOrderRecord, bagsHasIt: boolean): string {
  const amount = order.usdc > 0n ? `${formatUsdc(order.usdc)} USDC` : `${formatSol(order.lamports)} SOL`;
  return [
    `&#9989; <b>Paid for Dex paid</b> on <code>${escapeHtml(order.tokenAddress)}</code>: ${amount} (${txLink(order.signature)}).`,
    bagsHasIt
      ? "Bags has the order. DexScreener reviews it, and the bot posts here when it's approved or rejected."
      : "Bags hasn't confirmed the order yet. The bot keeps trying and posts here.",
    `Order: <code>${escapeHtml(order.orderUuid)}</code>`
  ].join("\n");
}

async function replyStatus(ctx: Context, text: string): Promise<void> {
  const token = text.trim().split(/\s+/)[1] ?? "";
  if (!isSolanaAddress(token)) {
    await ctx.reply("Usage: <code>/dexstatus &lt;token address&gt;</code>", telegramReplyOptions);
    return;
  }
  const [status, ours] = await Promise.all([dexProfileStatus(token).catch(() => "unreachable"), findLatestDexOrder(token)]);
  const lines = [`<b>DexScreener profile for</b> <code>${escapeHtml(token)}</code>`, profileLine(status)];
  // An order's details are its group's business and the bot operators'.
  const ownGroup = ours && (requireAdmin(ctx.from?.id) || (await currentGroupChatId(ours.chatId)) === String(ctx.chat?.id));
  if (ours && ownGroup) {
    lines.push("", `This bot's order: <b>${statusLabel(ours.status)}</b> on ${ours.createdAt.slice(0, 10)}, ${txLink(ours.signature)}`);
  }
  await ctx.reply(lines.join("\n"), telegramReplyOptions);
}

function profileLine(status: string | undefined): string {
  if (status === "approved") return "&#9989; Dex paid: DexScreener approved its profile.";
  if (status === "processing" || status === "on-hold") return "&#9203; DexScreener is reviewing a profile order.";
  if (status === "rejected" || status === "cancelled") return `&#10060; Its last profile order was ${status}.`;
  if (status === "unreachable") return "DexScreener couldn't be reached right now.";
  return "No DexScreener profile order yet.";
}

function statusLabel(status: DexOrderStatus): string {
  return {
    sending: "payment being sent",
    unconfirmed: "payment not confirmed yet",
    paid: "paid, waiting on Bags",
    submitted: "paid, waiting on DexScreener",
    approved: "approved",
    rejected: "rejected",
    failed: "payment failed"
  }[status];
}

/** Bags' price has to be within the bot's limit, and its transaction has to pay exactly that, in USDC, to Bags. */
function checkPayment(order: BagsDexOrder, payer: string): PaymentCheck {
  if (!(order.priceUSDC > 0) || order.priceUSDC > config.DEX_ORDER_MAX_USDC) {
    throw new PaymentRefused(
      `Bags quotes $${order.priceUSDC.toFixed(2)}, which is over this bot's limit of $${config.DEX_ORDER_MAX_USDC.toFixed(2)} ` +
        "(DEX_ORDER_MAX_USDC), so nothing was signed."
    );
  }
  return checkPaymentTransaction({
    transaction: order.transaction,
    payer,
    recipient: order.recipientWallet,
    maxLamports: 0n,
    maxPriorityFeeLamports: MAX_PRIORITY_FEE_LAMPORTS,
    maxUsdc: BigInt(Math.round(order.priceUSDC * 1e6))
  });
}

/** Bags and DexScreener fetch the images themselves: https links go as they are, anything else goes to IPFS first. */
async function publicImageUrl(image: string, name: string): Promise<string> {
  return image.startsWith("https://") ? image : uploadListingImage(image, name);
}

function draftKey(chatId: string, userId: number): string {
  return `${chatId}:${userId}`;
}

function draftFor(ctx: Context): Draft | undefined {
  if (ctx.chat?.id === undefined || ctx.from?.id === undefined) return undefined;
  const draft = drafts.get(draftKey(String(ctx.chat.id), ctx.from.id));
  if (draft && expired(draft)) {
    drop(draft);
    return undefined;
  }
  return draft;
}

function expired(draft: Draft): boolean {
  return Date.now() - draft.touchedAt > DRAFT_TTL_MS;
}

function drop(draft: Draft): void {
  drops(draft.chatId, draft.userId);
}

function drops(chatId: string, userId: number): void {
  drafts.delete(draftKey(chatId, userId));
  for (const [id, quote] of quotes) if (quote.chatId === chatId && quote.userId === userId && quote.state === "open") quotes.delete(id);
}

/** In a group, wizard answers have to be replies to the bot's question, so ordinary chat isn't taken as one. */
function repliesTo(message: { reply_to_message?: { message_id?: number } }, draft: Draft): boolean {
  return Boolean(draft.promptMessageId && message.reply_to_message?.message_id === draft.promptMessageId);
}

function nextStep(step: Step): Step {
  return STEPS[Math.min(STEPS.indexOf(step) + 1, STEPS.length - 1)];
}

function hasValue(draft: Draft, step: Step): boolean {
  if (step === "description") return Boolean(draft.description);
  if (step === "icon") return Boolean(draft.icon);
  if (step === "header") return Boolean(draft.header);
  if (step === "links") return Boolean(draft.links?.length);
  return false;
}

function isSolanaAddress(text: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return false;
  try {
    return new PublicKey(text).toBase58() === text;
  } catch {
    return false;
  }
}

function imageLabel(image: string): string {
  if (!image) return "none";
  return image.startsWith("telegram:") ? "the photo sent here" : `<a href="${escapeAttr(image)}">${escapeHtml(clip(image, 60))}</a>`;
}

function linkLine(link: ListingLink): string {
  return `• ${link.label ? `${escapeHtml(link.label)}: ` : ""}${escapeHtml(link.url)}`;
}

function txLink(signature: string): string {
  return `<a href="https://solscan.io/tx/${escapeAttr(signature)}">transaction</a>`;
}

function formatUsdc(amount: bigint): string {
  return (Number(amount) / 1e6).toFixed(2);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
