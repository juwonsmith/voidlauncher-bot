import { Context, Telegraf } from "telegraf";
import type { InlineKeyboardButton } from "telegraf/types";
import { PublicKey } from "@solana/web3.js";
import http from "node:http";
import { ZodError } from "zod";
import { config, requireAdmin } from "./config.js";
import {
  approveProposal,
  createAuditLog,
  createLaunchAttempt,
  countAvailableVanityMints,
  countSuccessfulLaunchesSince,
  claimNextLaunchJob,
  nextLaunchJobRunAt,
  completeLaunchJob,
  cancelCustomCaOrder,
  createCustomCaOrder,
  fulfillCustomCaOrder,
  getCustomCaOrder,
  listPendingCustomCaOrders,
  type CustomCaOrder,
  createProposal,
  enqueueLaunchJob,
  failLaunchJob,
  finishLaunchAttempt,
  getProposal,
  listPendingProposals,
  countOpenCustomCaOrdersByCreator,
  countPendingProposalsByCreator,
  failStaleLaunchJobs,
  moveProposalsToChat,
  recentLaunchAttempts,
  recentLaunchJobs,
  markLaunched,
  quarantineInexactVanityMints,
  rejectProposal,
  listWallets,
  updateProposalCashback,
  updateProposalFeeShares,
  assertDatabaseReady,
  closeDatabase,
  moveGroupToChat,
  currentGroupChatId,
  listEarlierGroupWallets,
  listGroupWalletChatIds,
  listGroupWalletsByChat,
  type GroupMove
} from "./db.js";
import {
  checkCreatorFees,
  claimCreatorFees,
  feeClaimResultMessage,
  feeStatusMessage,
  type FeeClaimScope
} from "./feeClaims/index.js";
import { launchOnEvm, launchProposal, readRobinhoodLaunchFeeEth, robinhoodLaunchpadName } from "./launchpads/index.js";
import { elysiumEnabled, elysiumLaunchProblems, elysiumMinimumHype, getHypeBalance, planElysiumLaunch } from "./launchpads/elysium.js";
import { launchWithBags } from "./launchpads/bags.js";
import {
  launchWithPumpFunSdk,
  launchWithPumpPortalApiKey,
  sendPlatformFeeIfEnabled,
  type PlatformFeeResult,
  inspectLaunchOnchain,
  probePumpPortalLocalCreate,
  testLaunchImageFetch
} from "./launchpads/pumpportal.js";
import {
  errorMessage,
  escapeAttr,
  escapeHtml,
  helpKeyboard,
  helpMessage,
  commandHelpMessage,
  copyButton,
  launchKeyboard,
  launchMessage,
  proposalKeyboard,
  proposalMessage,
  telegramReplyOptions,
  wizardPreviewKeyboard,
  wizardPreviewMessage,
  wizardQuestionMessage
} from "./messages.js";
import { parseIdea, validateIdea } from "./parser.js";
import { registerDexPaid } from "./dexPaid.js";
import { WIZARD_BUTTON_BUSY, WIZARD_BUTTON_STALE, wizardButtonFitsStep, type DraftStep } from "./wizardSteps.js";
import { evmNativeSymbol, isEvmLaunchpad, type CoinIdeaInput, type Launchpad, type LaunchResult, type Proposal } from "./types.js";
import {
  exportWalletSecretBase58,
  exportPumpPortalWallet,
  getOrCreateWallet,
  getOrCreatePumpPortalWallet,
  getOrCreateRobinhoodWallet,
  getEthBalance,
  getPumpPortalApiKey,
  getRobinhoodWalletSecret,
  getSolBalance,
  getWalletSecretBase58,
  getWalletSummary,
  getWalletView,
  assertWalletEncryptionKeyReady,
  encryptMintSecret,
  type WalletView
} from "./wallets.js";
import { logError, logInfo } from "./logger.js";
import { createLaunchJobWorker } from "./launchJobWorker.js";
import {
  ADMIN_ONLY,
  API_LAUNCH_REFUSED,
  CONFIGURED_ADMIN_ONLY,
  IDEA_PRIVATE,
  PERSONAL_NEEDS_ACCOUNT,
  canCancelConfirmation,
  canEditIdeaSettings,
  canManageIdea,
  canViewIdea,
  ideaRefusal,
  launchJobRefusal,
  launchRefusal,
  launchStateRefusal,
  type Actor,
  type LaunchMode
} from "./launchPolicy.js";
import {
  customCaFeeSol,
  customCaKeypairProblem,
  describeCustomCa,
  describeLengths,
  expectedAttempts,
  FAST_FIRST_CHARACTERS_LABEL,
  formatSearchTime,
  normalizeCustomCaPattern,
  parseCustomCaFees,
  quoteCustomCa,
  typicalSearchTime,
  type CustomCaPosition,
  type CustomCaPricing,
  type CustomCaRequest
} from "./customCa.js";
import {
  grinderApiEnabled,
  handleGrinderRequest,
  type GrinderApi,
  type GrinderOrder,
  type GrinderSubmitResult
} from "./grinderApi.js";
import { groupMoveNotice, groupMoveSummary, isBasicGroupChatId, upgradedChatIdFrom, walletChainLabel } from "./groupMigration.js";
import { withTelegramRetry } from "./telegramRetry.js";

const bot = new Telegraf(config.TELEGRAM_BOT_TOKEN);
// Telegraf makes a new client for every update (ctx.telegram, which ctx.reply uses) besides bot.telegram, which the
// launch worker uses. Both wait out Telegram's rate limits instead of dropping the message. A handler waits less, since
// Telegraf gives each update 90 seconds; the worker can wait longer for a launch's result to get through.
retryRateLimits(bot.telegram, { attempts: 5, maxWaitSeconds: 60 });
bot.use((ctx, next) => {
  retryRateLimits(ctx.telegram, { attempts: 3, maxWaitSeconds: 30 });
  return next();
});

function retryRateLimits(telegram: Telegraf["telegram"], limits: { attempts: number; maxWaitSeconds: number }): void {
  const callApi = telegram.callApi.bind(telegram) as (...args: unknown[]) => Promise<unknown>;
  telegram.callApi = ((method: string, payload: unknown, options?: unknown) =>
    withTelegramRetry(() => callApi(method, payload, options), {
      ...limits,
      onRetry: (waitSeconds, attempt) => logInfo("telegram_rate_limited", { method, waitSeconds, attempt })
    })) as typeof telegram.callApi;
}
const drafts = new Map<string, Draft>();
const rejectionDrafts = new Map<string, RejectionDraft>();
const activeLaunches = new Set<string>();
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
const startedAt = new Date();
let databaseHealthy = false;
let shuttingDown = false;
const launchJobWorker = createLaunchJobWorker({
  claimNext: async () => {
    await reportInterruptedLaunchJobs();
    return shuttingDown ? undefined : claimNextLaunchJob(config.LAUNCH_JOB_MAX_ATTEMPTS);
  },
  execute: executeLaunchJob,
  nextRunAt: () => nextLaunchJobRunAt(config.LAUNCH_JOB_MAX_ATTEMPTS),
  onError: (error) => logError("launch_job_worker_failed", error)
});
const customCaPricing: CustomCaPricing = {
  feesByLength: parseCustomCaFees(config.CUSTOM_CA_FEES_SOL),
  keysPerSecond: config.CUSTOM_CA_KEYS_PER_SECOND,
  maxWaitMinutes: config.CUSTOM_CA_MAX_WAIT_MINUTES
};
const customCaEnabled = customCaPricing.feesByLength.size > 0 && grinderApiEnabled(config.GRINDER_API_TOKEN);
// Orders waiting for the grinder. Kept in memory so grinder polls never wake the database.
const pendingCustomCaOrders = new Map<number, GrinderOrder>();
const grinderApi: GrinderApi = {
  token: config.GRINDER_API_TOKEN,
  pendingOrders: () => [...pendingCustomCaOrders.values()],
  submitResult: storeCustomCaResult
};
const activeFeeClaims = new Set<string>();
const SETTINGS_REFUSED = "Only the idea's creator (until it's approved, from a DM or its group) and its group's admins can edit this.";
const CANCEL_REFUSED = "Only the idea's creator and its group's admins can cancel this.";
const BUTTON_NOT_ON_MESSAGE = "That button isn't on this message.";
const DM_IDEA_NOTE = "Ideas sent here are reviewed by the bot's operators. For your group's admins to review it, submit it in the group.";
const MAX_PENDING_IDEAS_PER_CREATOR = 5;
const MAX_OPEN_CUSTOM_CA_ORDERS_PER_CREATOR = 2;

interface Draft {
  step: DraftStep;
  data: Partial<CoinIdeaInput>;
  promptMessageId?: number;
  customFeeWallet?: string;
  customCaPosition?: CustomCaPosition;
  forcedStep?: DraftStep;
  /** Every message the wizard sent for this draft. Its buttons only work on these. */
  messageIds: Set<number>;
  /** Started in a group rather than a DM. */
  inGroup?: boolean;
  /** A button press is being handled; the step only changes partway through, so a second press has to wait. */
  handlingPress?: boolean;
}

interface RejectionDraft {
  proposalId: number;
  promptMessageId?: number;
}

bot.use(async (ctx, next) => {
  const chatId = ctx.chat?.id ?? "unknown-chat";
  const fromId = ctx.from?.id ?? "unknown-user";
  const text = "message" in ctx.update && "text" in ctx.update.message ? ctx.update.message.text : ctx.updateType;
  const isGroupMigration =
    "message" in ctx.update && ("migrate_to_chat_id" in ctx.update.message || "migrate_from_chat_id" in ctx.update.message);
  if (!isGroupMigration && isRateLimited(String(chatId), String(fromId))) return;
  logInfo("telegram_update", { chatId, fromId, updateType: ctx.updateType, text });
  return next();
});

bot.start((ctx) => {
  return ctx.reply(helpMessage(), {
    ...telegramReplyOptions,
    reply_markup: { inline_keyboard: helpKeyboard() }
  });
});

bot.help((ctx) =>
  ctx.reply(helpMessage(), {
    ...telegramReplyOptions,
    reply_markup: { inline_keyboard: helpKeyboard() }
  })
);

bot.command("ping", (ctx) => {
  return ctx.reply("pong");
});

bot.command("commands", (ctx) => {
  return ctx.reply(commandHelpMessage(), telegramReplyOptions);
});

bot.command("customca", (ctx) => {
  if (!customCaEnabled) return ctx.reply("Custom CAs are not available right now.");
  return ctx.reply(
    [
      "<b>Custom CA</b>",
      "",
      customCaInfoMessage(),
      "",
      "Order one in <code>/idea</code> for a Pump.fun or Bonk launch. It's offered after the dev buy step."
    ].join("\n"),
    telegramReplyOptions
  );
});

bot.command("deletecheck", async (ctx) => {
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
    return ctx.reply("Use /deletecheck inside the Telegram group.");
  }
  if (!(await isBotAdmin(ctx))) return ctx.reply("Admin command only.");

  const me = await ctx.telegram.getMe();
  const member = await ctx.telegram.getChatMember(ctx.chat.id, me.id);
  const canDelete =
    member.status === "creator" ||
    (member.status === "administrator" && Boolean((member as { can_delete_messages?: boolean }).can_delete_messages));

  const testMessage = await ctx.reply("Delete check: testing bot delete permission...");
  const botMessageDeleted = await safeDeleteMessage(ctx, testMessage.message_id, "deletecheck bot message");
  const commandMessageDeleted = await safeDeleteMessage(ctx, ctx.message.message_id, "deletecheck command message");

  return ctx.reply(
    [
      "<b>Delete Check</b>",
      "",
      `Bot admin status: <b>${escapeHtml(member.status)}</b>`,
      `Delete permission: <b>${canDelete ? "yes" : "no"}</b>`,
      `Deleted bot test message: <b>${botMessageDeleted ? "yes" : "no"}</b>`,
      `Deleted command message: <b>${commandMessageDeleted ? "yes" : "no"}</b>`,
      "",
      canDelete
        ? "If command deletion says no, check the bot logs for Telegram's exact error."
        : "Enable admin permission: Delete messages."
    ].join("\n"),
    telegramReplyOptions
  );
});

bot.command("groupwallet", async (ctx) => {
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
    return ctx.reply("Use this command inside a Telegram group.");
  }
  if (!(await isBotAdmin(ctx))) return ctx.reply("Admin command only.");

  const chatId = String(ctx.chat.id);
  // One chain's wallet failing (PumpPortal down, say) shouldn't hide the others. The address is what people need to fund
  // a wallet, so a failed balance lookup still shows it.
  const [solana, evm] = await Promise.allSettled([
    getOrCreatePumpPortalWallet("group", chatId).then((wallet) => withBalance(wallet).catch((error) => withBalanceError(wallet, error))),
    getOrCreateRobinhoodWallet("group", chatId)
  ]);
  if (solana.status === "rejected" && evm.status === "rejected") return ctx.reply(formatError(solana.reason), telegramReplyOptions);

  const [robinhood, elysium] =
    evm.status === "fulfilled"
      ? await Promise.all([
          withEthBalance(evm.value).catch((error) => withBalanceError(evm.value, error)),
          elysiumEnabled() ? withHypeBalance(evm.value).catch((error) => withBalanceError(evm.value, error)) : undefined
        ])
      : [undefined, undefined];

  const sections = [
    walletSection("Solana", "Pump.fun, Bonk, Bags", solana, solana.status === "fulfilled" ? solana.value : undefined, "SOL"),
    walletSection("Robinhood Chain", undefined, evm, robinhood, "ETH"),
    // Already said under Robinhood Chain, if this run made it.
    elysiumEnabled() ? walletSection("Elysium", "same address as Robinhood Chain", evm, elysium && { ...elysium, created: false }, "HYPE") : undefined
  ].filter(Boolean);
  const copyButtons = [
    solana.status === "fulfilled" && !solana.value.keyError ? copyButton("Copy SOL address", solana.value.address) : undefined,
    evm.status === "fulfilled" && !evm.value.keyError
      ? copyButton(elysiumEnabled() ? "Copy Robinhood / Elysium address" : "Copy Robinhood address", evm.value.address)
      : undefined
  ].filter((button): button is InlineKeyboardButton => button !== undefined);

  const text = [
    "<b>Group Launch Wallets</b>",
    "",
    sections.join("\n\n"),
    "",
    `Tap an address to copy it. Send each chain its own coin: SOL on Solana, ETH on Robinhood Chain${elysiumEnabled() ? ", HYPE on Elysium" : ""}. ` +
      "Private keys are encrypted and never shown in Telegram.",
    `One chain at a time: /groupbalance, /rhgroupbalance${elysiumEnabled() ? ", /elygroupwallet" : ""}`
  ].join("\n");
  await ctx.reply(text, { ...telegramReplyOptions, reply_markup: { inline_keyboard: copyButtons.map((button) => [button]) } });
});

/** One chain in /groupwallet's list. `wallet` is the wallet, `shown` the same wallet with that chain's balance. */
function walletSection(
  chain: string,
  note: string | undefined,
  wallet: PromiseSettledResult<WalletView>,
  shown: WalletView | undefined,
  unit: "SOL" | "ETH" | "HYPE"
): string {
  const heading = `<b>${chain}</b>${note ? ` · ${note}` : ""}`;
  if (wallet.status === "rejected" || !shown) {
    return [heading, `Couldn't set up this wallet: ${escapeHtml(wallet.status === "rejected" ? userErrorText(wallet.reason) : "unknown error")}`].join("\n");
  }
  const amount = unit === "SOL" ? shown.balanceSol : unit === "ETH" ? shown.balanceEth : shown.balanceHype;
  return [
    heading,
    shown.created ? "Created a new wallet." : undefined,
    `Address: <code>${escapeHtml(shown.address)}</code>`,
    amount !== undefined
      ? `Balance: <b>${amount.toFixed(6)} ${unit}</b>`
      : `Balance: unavailable right now${shown.balanceError ? ` (${escapeHtml(shown.balanceError)})` : ""}`,
    shown.keyError ? `&#9888; <b>Don't deposit here yet.</b> ${escapeHtml(shown.keyError)}` : undefined
  ]
    .filter(Boolean)
    .join("\n");
}

bot.command("groupbalance", async (ctx) => {
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
    return ctx.reply("Use this command inside a Telegram group.");
  }

  const wallet = await getWalletSummary("group_portal", String(ctx.chat.id));
  if (!wallet) return ctx.reply("No group wallet yet. An admin can create one with /groupwallet.");

  try {
    await replyWallet(ctx, "Group Launch Wallet", await withBalance(wallet));
  } catch (error) {
    await replyWallet(ctx, "Group Launch Wallet", withBalanceError(wallet, error));
  }
});

bot.command("rhgroupwallet", async (ctx) => {
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
    return ctx.reply("Use this command inside a Telegram group.");
  }
  if (!(await isBotAdmin(ctx))) return ctx.reply("Admin command only.");

  try {
    const wallet = await getOrCreateRobinhoodWallet("group", String(ctx.chat.id));
    await replyWallet(ctx, "Robinhood Group Wallet", await withEthBalance(wallet).catch((error) => withBalanceError(wallet, error)));
  } catch (error) {
    return ctx.reply(formatError(error), telegramReplyOptions);
  }
});

bot.command("rhgroupbalance", async (ctx) => {
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
    return ctx.reply("Use this command inside a Telegram group.");
  }

  const wallet = await getWalletSummary("group_evm", String(ctx.chat.id));
  if (!wallet) return ctx.reply("No Robinhood group wallet yet. An admin can create one with /rhgroupwallet.");

  try {
    await replyWallet(ctx, "Robinhood Group Wallet", await withEthBalance(wallet));
  } catch (error) {
    await replyWallet(ctx, "Robinhood Group Wallet", withBalanceError(wallet, error));
  }
});

bot.command("mywallet", async (ctx) => {
  if (!ctx.from) return ctx.reply("I could not identify you.");
  if (senderChatOf(ctx)) return ctx.reply(PERSONAL_NEEDS_ACCOUNT);

  try {
    const wallet = await getOrCreateWallet("user", String(ctx.from.id));
    await replyWallet(ctx, "Personal Launch Wallet", await withBalance(wallet).catch((error) => withBalanceError(wallet, error)));
  } catch (error) {
    return ctx.reply(formatError(error), telegramReplyOptions);
  }
});

bot.command("mybalance", async (ctx) => {
  if (!ctx.from) return ctx.reply("I could not identify you.");
  if (senderChatOf(ctx)) return ctx.reply(PERSONAL_NEEDS_ACCOUNT);

  const wallet = await getWalletSummary("user", String(ctx.from.id));
  if (!wallet) return ctx.reply("No personal wallet yet. Create one with /mywallet.");

  try {
    await replyWallet(ctx, "Personal Launch Wallet", await withBalance(wallet));
  } catch (error) {
    await replyWallet(ctx, "Personal Launch Wallet", withBalanceError(wallet, error));
  }
});

bot.command("rhmywallet", async (ctx) => {
  if (!ctx.from) return ctx.reply("I could not identify you.");
  if (senderChatOf(ctx)) return ctx.reply(PERSONAL_NEEDS_ACCOUNT);

  try {
    const wallet = await getOrCreateRobinhoodWallet("user", String(ctx.from.id));
    await replyWallet(ctx, "Robinhood Personal Wallet", await withEthBalance(wallet).catch((error) => withBalanceError(wallet, error)));
  } catch (error) {
    return ctx.reply(formatError(error), telegramReplyOptions);
  }
});

bot.command("rhmybalance", async (ctx) => {
  if (!ctx.from) return ctx.reply("I could not identify you.");
  if (senderChatOf(ctx)) return ctx.reply(PERSONAL_NEEDS_ACCOUNT);

  const wallet = await getWalletSummary("user_evm", String(ctx.from.id));
  if (!wallet) return ctx.reply("No Robinhood personal wallet yet. Create one with /rhmywallet.");

  try {
    await replyWallet(ctx, "Robinhood Personal Wallet", await withEthBalance(wallet));
  } catch (error) {
    await replyWallet(ctx, "Robinhood Personal Wallet", withBalanceError(wallet, error));
  }
});

// Elysium uses the same EVM key as Robinhood Chain, so these show that wallet with its HYPE balance on Elysium.
bot.command("elygroupwallet", async (ctx) => {
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
    return ctx.reply("Use this command inside a Telegram group.");
  }
  if (!(await isBotAdmin(ctx))) return ctx.reply("Admin command only.");

  try {
    const wallet = await getOrCreateRobinhoodWallet("group", String(ctx.chat.id));
    await replyWallet(ctx, "Elysium Group Wallet", await withHypeBalance(wallet).catch((error) => withBalanceError(wallet, error)));
  } catch (error) {
    return ctx.reply(formatError(error), telegramReplyOptions);
  }
});

bot.command("elymywallet", async (ctx) => {
  if (!ctx.from) return ctx.reply("I could not identify you.");
  if (senderChatOf(ctx)) return ctx.reply(PERSONAL_NEEDS_ACCOUNT);

  try {
    const wallet = await getOrCreateRobinhoodWallet("user", String(ctx.from.id));
    await replyWallet(ctx, "Elysium Personal Wallet", await withHypeBalance(wallet).catch((error) => withBalanceError(wallet, error)));
  } catch (error) {
    return ctx.reply(formatError(error), telegramReplyOptions);
  }
});

// Key exports only ever happen in a DM. Members export their own personal wallets; only a group's owner exports the
// group's wallets, so neither group admins nor configured admins can export a group they don't own.
bot.command("exportmywallet", async (ctx) => {
  if (ctx.chat?.type !== "private") return ctx.reply("Wallet export is only available in DM with the bot.");
  if (!ctx.from) return ctx.reply("I could not identify you.");

  try {
    const exported = await exportWallets("user", String(ctx.from.id), requireAdmin(ctx.from.id));
    if (!exported.solana && !exported.robinhood) {
      return ctx.reply("You don't have a personal wallet yet. Create one with /mywallet or /rhmywallet.");
    }
    audit(ctx, "wallet_export_user", undefined, exportAuditDetails(exported));
    return ctx.reply(walletExportMessage("Your personal wallets", exported), telegramReplyOptions);
  } catch (error) {
    return ctx.reply(formatError(error), telegramReplyOptions);
  }
});

bot.command("exportgroupwallet", async (ctx) => {
  if (ctx.chat?.type !== "private") return ctx.reply("Wallet export is only available in DM with the bot.");
  if (!ctx.from) return ctx.reply("I could not identify you.");

  const [, groupId] = ctx.message.text.split(/\s+/, 2);
  if (groupId) return sendGroupWalletExport(ctx, ctx.from.id, groupId);

  const groups = await exportableGroups(ctx.from.id);
  if (groups.length === 0) {
    return ctx.reply(
      "There's no group wallet you can export. A group's owner can export its wallets here, as long as the bot is still in the group."
    );
  }
  return ctx.reply("Select a group wallet to export:", {
    ...telegramReplyOptions,
    reply_markup: {
      inline_keyboard: groups.map((group) => [{ text: group.label, callback_data: `export_group:${group.id}` }])
    }
  });
});

bot.action(/^export_group:(-?\d+)$/, async (ctx) => {
  if (ctx.chat?.type !== "private") {
    await safeAnswerCallback(ctx, "DM only.");
    return;
  }
  await safeAnswerCallback(ctx, "Exporting...");
  await sendGroupWalletExport(ctx, ctx.from.id, ctx.match[1]);
});

// Creator fees build up for the launch wallets. /claimfees (admins) and /claimmyfees claim them into those wallets;
// moving them on means exporting the wallet's key in a DM with the bot.
bot.command("claimfees", async (ctx) => {
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
    return ctx.reply("Use /claimfees inside the group. For your personal wallets, use /claimmyfees.");
  }
  if (!(await isBotAdmin(ctx))) return ctx.reply("Admin command only.");
  await sendCreatorFeeStatus(ctx, { kind: "group", id: String(ctx.chat.id) });
});

bot.command("claimmyfees", async (ctx) => {
  if (!ctx.from) return ctx.reply("I could not identify you.");
  if (senderChatOf(ctx)) return ctx.reply(PERSONAL_NEEDS_ACCOUNT);
  await sendCreatorFeeStatus(ctx, { kind: "user", id: String(ctx.from.id) });
});

bot.action(/^claim_fees:(group|user):(-?\d+)$/, async (ctx) => {
  if (!pressedButtonIsOnMessage(ctx)) return safeAnswerCallback(ctx, BUTTON_NOT_ON_MESSAGE);
  const scope: FeeClaimScope = { kind: ctx.match[1] as FeeClaimScope["kind"], id: ctx.match[2] };
  if (!(await canClaimFees(ctx, scope))) {
    await safeAnswerCallback(ctx, scope.kind === "group" ? "Admin command only." : "Only the wallet's owner can claim these fees.");
    return;
  }
  if (config.DRY_RUN) {
    await safeAnswerCallback(ctx, "Dry run: nothing claimed.");
    await ctx.reply("&#129514; Dry run is on, so no fees were claimed.", telegramReplyOptions);
    return;
  }

  // Claimed fees stay in the launch wallet, so any admin may start a claim, but only one runs at a time.
  const lockKey = `${scope.kind}:${scope.id}`;
  if (activeFeeClaims.has(lockKey)) {
    await safeAnswerCallback(ctx, "Already claiming. Hang on.");
    return;
  }
  activeFeeClaims.add(lockKey);
  await safeAnswerCallback(ctx, "Claiming...");
  await safeEditMessageText(ctx, "&#9203; <b>Claiming creator fees...</b>\nThis can take a minute.", []);
  inBackground(ctx, "creator_fee_claim_failed", () => runFeeClaim(ctx, scope).finally(() => activeFeeClaims.delete(lockKey)));
});

bot.action(/^claim_fees_cancel:(group|user):(-?\d+)$/, async (ctx) => {
  if (!pressedButtonIsOnMessage(ctx)) return safeAnswerCallback(ctx, BUTTON_NOT_ON_MESSAGE);
  const scope: FeeClaimScope = { kind: ctx.match[1] as FeeClaimScope["kind"], id: ctx.match[2] };
  if (!(await canClaimFees(ctx, scope))) {
    await safeAnswerCallback(ctx, "Only whoever can claim these fees can cancel.");
    return;
  }
  await safeAnswerCallback(ctx, "Cancelled.");
  await safeEditMessageText(ctx, "Fee claim cancelled.", []);
});

bot.command("idea", async (ctx) => {
  try {
    const from = ctx.from;
    if (!from) return ctx.reply("I could not identify the sender.");

    if (shouldStartWizard(ctx.message.text)) {
      await startWizard(ctx, parseIdeaCommandShortcut(ctx.message.text));
      return;
    }

    const idea = parseIdea(ctx.message.text);
    assertLaunchpadOn(idea.launchpad);
    if (idea.pumpfunFeeShares !== undefined) {
      if (idea.launchpad !== "pumpfun") throw new Error("FeeShares only applies to Pump.fun ideas.");
      idea.pumpfunFeeShares = normalizeFeeShareSetting(idea.pumpfunFeeShares);
    }
    if (!senderChatOf(ctx)) await assertCanSubmitIdea(from.id);
    const proposal = await createProposal(idea, from.id, from.username, String(ctx.chat.id));

    await replyProposalCard(ctx, proposal, "Proposal Submitted");
    if (ctx.chat.type === "private" && !requireAdmin(from.id)) await ctx.reply(DM_IDEA_NOTE);
  } catch (error) {
    await ctx.reply(formatError(error, true), telegramReplyOptions);
  }
});

bot.command("skip", async (ctx) => {
  const key = draftKey(ctx);
  const draft = key ? drafts.get(key) : undefined;
  if (!draft) return ctx.reply("No active draft. Start with /idea.");
  if (!canSkipStep(draft.step)) return ctx.reply("This step is required.");

  return advanceWizard(ctx, draft);
});

bot.command("cancel", async (ctx) => {
  const key = draftKey(ctx);
  const cancelledDraft = key ? drafts.delete(key) : false;
  const cancelledRejection = key ? rejectionDrafts.delete(key) : false;
  if (!cancelledDraft && !cancelledRejection) return ctx.reply("No active draft to cancel.");
  if (!cancelledDraft) return ctx.reply("Rejection cancelled.");
  return ctx.reply("Draft cancelled.");
});

bot.on("text", async (ctx, next) => {
  const key = draftKey(ctx);
  const rejectionDraft = key ? rejectionDrafts.get(key) : undefined;
  if (key && rejectionDraft && !ctx.message.text.startsWith("/") && isRejectionReply(ctx, rejectionDraft)) {
    try {
      await applyRejectionText(ctx, key, rejectionDraft, ctx.message.text.trim());
      await safeDeleteWizardInput(ctx, ctx.message.message_id);
    } catch (error) {
      await ctx.reply(formatError(error), telegramReplyOptions);
    }
    return;
  }

  const draft = key ? drafts.get(key) : undefined;
  if (!key || !draft || ctx.message.text.startsWith("/") || !isWizardReply(ctx, draft)) {
    return next();
  }

  try {
    await applyWizardText(ctx, draft, ctx.message.text.trim());
    await safeDeleteWizardInput(ctx, ctx.message.message_id);
  } catch (error) {
    await ctx.reply(formatError(error), telegramReplyOptions);
  }
});

bot.on("photo", async (ctx, next) => {
  const key = draftKey(ctx);
  const draft = key ? drafts.get(key) : undefined;
  if (!key || !draft || draft.step !== "image" || !isWizardReply(ctx, draft)) {
    return next();
  }

  const photo = ctx.message.photo.at(-1);
  if (!photo) return;

  const imageProblem = validateTelegramPhotoMeta(photo);
  if (imageProblem) {
    await ctx.reply(
      [
        "&#9888; <b>Image rejected</b>",
        "",
        escapeHtml(imageProblem),
        "",
        "Upload a new image that matches the launch requirements."
      ].join("\n"),
      telegramReplyOptions
    );
    return;
  }

  draft.data.image = `telegram:${photo.file_id}`;
  await advanceWizard(ctx, draft);
  await safeDeleteWizardInput(ctx, ctx.message.message_id);
});

// A group that upgrades to a supergroup gets a new chat id; its ideas move with it. Only Telegram can send these.
bot.on("migrate_to_chat_id", (ctx) => followGroupMigration(String(ctx.chat.id), String(ctx.message.migrate_to_chat_id)));

bot.on("migrate_from_chat_id", (ctx) => followGroupMigration(String(ctx.message.migrate_from_chat_id), String(ctx.chat.id)));

bot.command("review", async (ctx) => {
  if (!(await isBotAdmin(ctx))) return ctx.reply(ADMIN_ONLY);

  // In a group, that group's ideas. In a DM, where only configured admins get this far, everyone's.
  // One more than shown, to know whether to say there are more.
  const proposals = await listPendingProposals(11, isGroupChat(ctx) ? String(ctx.chat.id) : undefined);
  if (proposals.length === 0) return ctx.reply("No pending proposals.");

  for (const proposal of proposals.slice(0, 10)) {
    await replyProposalCard(ctx, proposal, "Pending Review");
  }
  if (proposals.length > 10) await ctx.reply("These are the 10 oldest. Approve or reject them to see more.");
});

bot.command("proposal", async (ctx) => {
  const id = parseIdArg(ctx.message.text);
  if (!id) return ctx.reply("Usage: /proposal <proposal_id>");

  const proposal = await getProposal(id);
  if (!proposal) return ctx.reply(`Proposal #${id} not found.`);
  if (!canViewIdea(await actorFrom(ctx), proposal)) return ctx.reply(IDEA_PRIVATE);

  const imageStatus = proposal.image
    ? proposal.image.startsWith("telegram:")
      ? "Telegram upload"
      : proposal.image.includes("api.telegram.org/file/bot")
        ? "Old Telegram file URL"
        : "Public URL"
    : "Missing";

  return ctx.reply(
    [
      proposalMessage(proposal, "Proposal Details"),
      "",
      `<b>Image storage:</b> ${imageStatus}`
    ].join("\n"),
    telegramReplyOptions
  );
});

bot.command("imagetest", async (ctx) => {
  if (!(await isBotAdmin(ctx))) return ctx.reply("Admin command only.");

  const id = parseIdArg(ctx.message.text);
  if (!id) return ctx.reply("Usage: /imagetest <proposal_id>");

  const proposal = await getProposal(id);
  if (!proposal) return ctx.reply(`Proposal #${id} not found.`);
  if (!canManageIdea(await actorFrom(ctx), proposal)) return ctx.reply(ideaRefusal(proposal));

  // Fetching a creator's image can take a while, and updates are handled in batches: don't hold up other chats.
  inBackground(ctx, "imagetest_failed", async () => {
    const result = await testLaunchImageFetch(proposal);
    await ctx.reply(`Image fetch OK: ${escapeHtml(result)}`, telegramReplyOptions);
  });
});

bot.command("txcheck", async (ctx) => {
  if (!(await isBotAdmin(ctx))) return ctx.reply("Admin command only.");

  const [, signature, mint] = ctx.message.text.trim().split(/\s+/, 3);
  if (!signature) return ctx.reply("Usage: /txcheck <signature> [mint_or_ca]");

  try {
    const result = await inspectLaunchOnchain(signature, mint);
    return ctx.reply(
      [
        "<b>Transaction Check</b>",
        "",
        `Signature: <code>${escapeHtml(signature)}</code>`,
        `Status: <b>${escapeHtml(result.signatureStatus)}</b>`,
        result.signatureError ? `Error: <code>${escapeHtml(result.signatureError)}</code>` : undefined,
        mint ? `CA: <code>${escapeHtml(mint)}</code>` : undefined,
        result.mintExists !== undefined ? `CA exists: <b>${result.mintExists ? "yes" : "no"}</b>` : undefined,
        `Solscan: <a href="https://solscan.io/tx/${escapeAttr(signature)}">open</a>`
      ]
        .filter(Boolean)
        .join("\n"),
      telegramReplyOptions
    );
  } catch (error) {
    return ctx.reply(formatError(error), telegramReplyOptions);
  }
});

bot.command("localprobe", async (ctx) => {
  // Uploads to the operator's Pinata account before it probes.
  if (!requireAdmin(ctx.from.id)) return ctx.reply(CONFIGURED_ADMIN_ONLY);

  const [, idText, walletMode = "group", amountText] = ctx.message.text.split(/\s+/);
  const id = Number(idText);
  if (!Number.isInteger(id) || id <= 0) return ctx.reply("Usage: /localprobe <proposal_id> [group|me] [amount_sol]");
  const amountOverride = amountText ? Number(amountText) : undefined;
  if (amountOverride !== undefined && (!Number.isFinite(amountOverride) || amountOverride <= 0)) {
    return ctx.reply("Amount must be a positive SOL number, like 0.0001.");
  }

  const proposal = await getProposal(id);
  if (!proposal) return ctx.reply(`Proposal #${id} not found.`);

  try {
    const signer = await (
      walletMode.toLowerCase() === "me"
        ? getWalletSecretBase58("user", String(ctx.from?.id))
        : getWalletSecretBase58("group_portal", String(ctx.chat?.id))
    );
    const result = await probePumpPortalLocalCreate(proposal, signer.address, amountOverride);
    return ctx.reply(
      [
        result.ok ? "Local probe passed." : "Local probe failed.",
        `Status: ${result.status}`,
        `Wallet: <code>${escapeHtml(signer.address)}</code>`,
        `Amount: <b>${amountOverride ?? proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL} SOL</b>`,
        `Test mint: <code>${escapeHtml(result.mint)}</code>`,
        `Detail: <code>${escapeHtml(result.detail.slice(0, 600))}</code>`,
        "",
        "No transaction was signed or sent."
      ].join("\n"),
      telegramReplyOptions
    );
  } catch (error) {
    return ctx.reply(formatError(error), telegramReplyOptions);
  }
});

bot.command("approve", async (ctx) => {
  if (!(await isBotAdmin(ctx))) return ctx.reply("Admin command only.");

  const id = parseIdArg(ctx.message.text);
  if (!id) return ctx.reply("Usage: /approve <proposal_id>");

  const pendingProposal = await getProposal(id);
  if (!pendingProposal) return ctx.reply(`Proposal #${id} not found.`);
  if (!canManageIdea(await actorFrom(ctx), pendingProposal)) return ctx.reply(ideaRefusal(pendingProposal));
  if (pendingProposal.status !== "pending") return ctx.reply(alreadyDecided(pendingProposal));
  if (!pendingProposal.image) {
    return ctx.reply(`Proposal #${id} has no image. Reject it or ask for a new proposal with an image.`);
  }

  // Fetching a creator's image can take a while, and updates are handled in batches: don't hold up other chats.
  inBackground(ctx, "approve_failed", async () => {
    await assertApprovalImageValid(pendingProposal);
    const { proposal, approved } = await approveProposal(id, ctx.from.id);
    if (!proposal) return void (await ctx.reply(`Proposal #${id} not found.`));
    if (!approved) return void (await ctx.reply(alreadyDecided(proposal)));
    audit(ctx, "proposal_approved", id, { launchpad: proposal.launchpad, devBuySol: proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL });

    const nextStep =
      ctx.chat.type === "private" && requireAdmin(ctx.from.id)
        ? `Use <code>/launch ${id}</code> when ready.`
        : `Use <code>/launchgroup ${id}</code> in the group when ready.`;
    await ctx.reply([`✅ <b>Approved proposal #${id}</b>`, ...ideaSettingsLines(proposal), nextStep].join("\n"), telegramReplyOptions);
  });
});

bot.command("reject", async (ctx) => {
  if (!(await isBotAdmin(ctx))) return ctx.reply("Admin command only.");

  const [, idText, ...reasonParts] = ctx.message.text.split(/\s+/);
  const id = Number(idText);
  const reason = reasonParts.join(" ").trim();
  if (!Number.isInteger(id) || id <= 0 || !reason) {
    return ctx.reply("Usage: /reject <proposal_id> <reason>");
  }

  const existing = await getProposal(id);
  if (!existing) return ctx.reply(`Proposal #${id} not found.`);
  if (!canManageIdea(await actorFrom(ctx), existing)) return ctx.reply(ideaRefusal(existing));
  if (existing.status === "rejected") return ctx.reply(`Proposal #${id} is already rejected.`);

  const proposal = await rejectProposal(id, reason);
  if (!proposal) return ctx.reply(`Proposal #${id} not found.`);
  if (proposal.status !== "rejected") return ctx.reply(notRejectedMessage(proposal));
  await cancelCustomCaIfRejected(proposal);
  audit(ctx, "proposal_rejected", id, { reason });

  return ctx.reply(`❌ <b>Rejected proposal #${id}</b>\n${escapeHtml(reason)}`, telegramReplyOptions);
});

bot.command("launch", async (ctx) => {
  if (!requireAdmin(ctx.from.id)) return ctx.reply(API_LAUNCH_REFUSED);

  const id = parseIdArg(ctx.message.text);
  if (!id) return ctx.reply("Usage: /launch <proposal_id>");

  await confirmFromCommand(ctx, "api", id);
});

bot.command("launchgroup", async (ctx) => {
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
    return ctx.reply("Use /launchgroup inside the Telegram group.");
  }
  if (!(await isBotAdmin(ctx))) return ctx.reply("Admin command only.");

  const id = parseIdArg(ctx.message.text);
  if (!id) return ctx.reply("Usage: /launchgroup <proposal_id>");

  await confirmFromCommand(ctx, "group", id);
});

bot.command("launchme", async (ctx) => {
  if (!ctx.from) return ctx.reply("I could not identify you.");

  const id = parseIdArg(ctx.message.text);
  if (!id) return ctx.reply("Usage: /launchme <proposal_id>");

  await confirmFromCommand(ctx, "personal", id);
});

bot.command("feesettings", async (ctx) => {
  const id = parseIdArg(ctx.message.text);
  if (!id) return ctx.reply("Usage: /feesettings <proposal_id>");
  const proposal = await getProposal(id);
  if (!proposal) return ctx.reply(`Proposal #${id} not found.`);
  if (!canViewIdea(await actorFrom(ctx), proposal)) return ctx.reply(IDEA_PRIVATE);
  return ctx.reply(feeSettingsMessage(proposal), telegramReplyOptions);
});

bot.command("cashback", async (ctx) => {
  const [, idText, value] = ctx.message.text.split(/\s+/, 3);
  const id = Number(idText);
  if (!Number.isInteger(id) || id <= 0 || !value) return ctx.reply("Usage: /cashback <proposal_id> on|off");
  const proposal = await getProposal(id);
  if (!proposal) return ctx.reply(`Proposal #${id} not found.`);
  if (!(await canEditProposalSettings(ctx, proposal))) return ctx.reply(SETTINGS_REFUSED);
  if (proposal.launchpad !== "pumpfun") return ctx.reply("Cashback only applies to Pump.fun proposals.");
  if (settingsLocked(proposal)) return ctx.reply(settingsLocked(proposal)!);
  let enabled: boolean;
  try {
    enabled = parseOnOff(value);
  } catch (error) {
    return ctx.reply(formatError(error), telegramReplyOptions);
  }
  const updated = await updateProposalCashback(id, enabled);
  audit(ctx, "cashback_updated", id, { enabled });
  await announceSettingsChange(ctx, updated ?? proposal);
  return ctx.reply(feeSettingsMessage(updated ?? proposal), telegramReplyOptions);
});

bot.command("setfees", async (ctx) => {
  const [, idText, ...valueParts] = ctx.message.text.split(/\s+/);
  const id = Number(idText);
  const value = valueParts.join("").trim();
  if (!Number.isInteger(id) || id <= 0 || !value) {
    return ctx.reply("Usage: /setfees <proposal_id> none|creator|wallet:bps,wallet:bps");
  }
  const proposal = await getProposal(id);
  if (!proposal) return ctx.reply(`Proposal #${id} not found.`);
  if (!(await canEditProposalSettings(ctx, proposal))) return ctx.reply(SETTINGS_REFUSED);
  if (proposal.launchpad !== "pumpfun") return ctx.reply("Fee sharing only applies to Pump.fun proposals.");
  if (settingsLocked(proposal)) return ctx.reply(settingsLocked(proposal)!);
  let feeShares: string | undefined;
  try {
    feeShares = normalizeFeeShareSetting(value);
  } catch (error) {
    return ctx.reply(formatError(error), telegramReplyOptions);
  }
  const updated = await updateProposalFeeShares(id, feeShares);
  audit(ctx, "fee_shares_updated", id, { feeShares });
  await announceSettingsChange(ctx, updated ?? proposal);
  return ctx.reply(feeSettingsMessage(updated ?? proposal), telegramReplyOptions);
});

bot.command("launchcheck", async (ctx) => {
  if (!(await isBotAdmin(ctx))) return ctx.reply(ADMIN_ONLY);
  // Which credentials the bot holds is for the people who run it, not for every group's admins.
  const operatorLine = (line: string): string | undefined => (requireAdmin(ctx.from.id) ? line : undefined);
  const groupWallet =
    ctx.chat?.type === "group" || ctx.chat?.type === "supergroup"
      ? await getWalletView("group_portal", String(ctx.chat.id))
      : undefined;
  const robinhoodGroupWallet =
    ctx.chat?.type === "group" || ctx.chat?.type === "supergroup"
      ? await getWalletSummary("group_evm", String(ctx.chat.id))
      : undefined;

  const lines = [
    "<b>Launch Readiness</b>",
    "",
    `Mode: <b>${config.DRY_RUN ? "DRY RUN" : "LIVE"}</b>`,
    operatorLine(`Pump.fun SDK signer: <b>${config.PUMPFUN_SIGNER_PRIVATE_KEY ? "SET" : "MISSING"}</b>`),
    operatorLine(`PumpPortal API key (Bonk): <b>${config.PUMPPORTAL_API_KEY ? "SET" : "MISSING"}</b>`),
    operatorLine(`Bags API key: <b>${config.BAGS_API_KEY ? "SET" : "MISSING"}</b>`),
    operatorLine(`Pinata JWT: <b>${config.PINATA_JWT ? "SET" : "MISSING"}</b>`),
    operatorLine(`Robinhood RPC: <b>${config.ROBINHOOD_RPC_URL ? "SET" : "MISSING"}</b>`),
    `Default dev buy: <b>${config.DEFAULT_DEV_BUY_SOL} SOL</b>`,
    `Default Robinhood initial buy: <b>${config.DEFAULT_DEV_BUY_ETH} ETH</b>`,
    `Elysium launchpad: <b>${elysiumEnabled() ? "on" : "off (ELYSIUM_FACTORY / ELYSIUM_ROUTER not set)"}</b>`,
    elysiumEnabled()
      ? `Elysium defaults: <b>${config.DEFAULT_DEV_BUY_HYPE} HYPE</b> initial buy, <b>$${config.ELYSIUM_START_FDV_USD.toLocaleString("en-US")}</b> start market cap, <b>${config.ELYSIUM_HOLDER_REWARD_BPS / 100}%</b> holder rewards, <b>${config.ELYSIUM_CREATOR_FEE_BPS / 100}%</b> creator fee`
      : undefined,
    `Slippage: <b>${config.DEFAULT_SLIPPAGE_PERCENT}%</b>`,
    `Priority fee: <b>${config.DEFAULT_PRIORITY_FEE_SOL} SOL</b>`,
    `Platform fee: <b>${config.PLATFORM_FEE_SOL} SOL</b>`,
    operatorLine(`Treasury wallet: <b>${
      config.PLATFORM_FEE_SOL > 0 || customCaEnabled ? (config.PLATFORM_TREASURY_WALLET ? "SET" : "MISSING") : "off"
    }</b>`),
    `Custom CA: <b>${
      customCaEnabled
        ? [...customCaPricing.feesByLength.entries()]
            .sort(([a], [b]) => a - b)
            .map(([length, fee]) => `${length} chars ${fee} SOL`)
            .join(", ")
        : customCaPricing.feesByLength.size > 0 && requireAdmin(ctx.from.id)
          ? "off (GRINDER_API_TOKEN missing or under 24 characters)"
          : "off"
    }</b>`,
    operatorLine(`Custom CA orders waiting for grinder: <b>${pendingCustomCaOrders.size}</b>`),
    `Robinhood platform fee: <b>${config.ROBINHOOD_PLATFORM_FEE_ETH} ETH</b>`,
    operatorLine(`Robinhood treasury wallet: <b>${
      config.ROBINHOOD_PLATFORM_FEE_ETH > 0 ? (config.ROBINHOOD_PLATFORM_TREASURY_WALLET ? "SET" : "MISSING") : "off"
    }</b>`),
    `Max dev buy: <b>${config.MAX_DEV_BUY_SOL > 0 ? `${config.MAX_DEV_BUY_SOL} SOL` : "unlimited"}</b>`,
    `Group daily launch limit: <b>${config.GROUP_DAILY_LAUNCH_LIMIT > 0 ? config.GROUP_DAILY_LAUNCH_LIMIT : "unlimited"}</b>`,
    `User daily launch limit: <b>${config.USER_DAILY_LAUNCH_LIMIT > 0 ? config.USER_DAILY_LAUNCH_LIMIT : "unlimited"}</b>`,
    operatorLine(`Rate limit: <b>${config.RATE_LIMIT_MAX_UPDATES} updates / ${Math.round(config.RATE_LIMIT_WINDOW_MS / 1000)}s</b>`),
    `Max image size: <b>${config.MAX_IMAGE_BYTES.toLocaleString()} bytes</b>`,
    `Image dimensions: <b>${config.MIN_IMAGE_DIMENSION}-${config.MAX_IMAGE_DIMENSION}px</b>`,
    `Square image required: <b>${config.REQUIRE_SQUARE_IMAGE ? "yes" : "no"}</b>`,
    operatorLine(`Launch attempts: <b>${config.LAUNCH_MAX_ATTEMPTS}</b>`),
    operatorLine(`Require confirmation: <b>${config.REQUIRE_LAUNCH_CONFIRMATION ? "yes" : "no"}</b>`),
    operatorLine(`Confirmation wait: <b>${config.LAUNCH_CONFIRM_ATTEMPTS} x ${config.LAUNCH_CONFIRM_DELAY_MS}ms</b>`),
    operatorLine(`Pump.fun mint suffix: <b>${config.PUMP_MINT_SUFFIX || "none"}</b>`),
    operatorLine(`Bonk mint suffix: <b>${config.BONK_MINT_SUFFIX || "none"}</b>`),
    operatorLine(`Pump.fun mint pool target: <b>${config.PUMP_MINT_POOL_SIZE.toLocaleString()}</b>`),
    operatorLine(`Pump.fun mint workers: <b>${config.PUMP_MINT_WORKERS.toLocaleString()}</b>`),
    config.PUMP_MINT_SUFFIX && requireAdmin(ctx.from.id)
      ? `Pump.fun vanity mints ready: <b>${(await countAvailableVanityMints(config.PUMP_MINT_SUFFIX)).toLocaleString()}</b>`
      : undefined,
    config.BONK_MINT_SUFFIX && requireAdmin(ctx.from.id)
      ? `Bonk vanity mints ready: <b>${(await countAvailableVanityMints(config.BONK_MINT_SUFFIX)).toLocaleString()}</b>`
      : undefined,
    operatorLine(`Bags mint suffix: <b>${config.BAGS_MINT_SUFFIX || "none"}</b>`),
    ctx.chat?.type === "group" || ctx.chat?.type === "supergroup" ? "" : undefined,
    ctx.chat?.type === "group" || ctx.chat?.type === "supergroup"
      ? `<b>Group Wallet</b>: ${groupWallet ? `<code>${escapeHtml(groupWallet.address)}</code>` : "MISSING"}`
      : undefined,
    groupWallet?.balanceSol === undefined
      ? groupWallet
        ? `Group wallet balance: <b>unavailable</b>`
        : undefined
      : `Group wallet balance: <b>${groupWallet.balanceSol.toFixed(6)} SOL</b>`,
    ctx.chat?.type === "group" || ctx.chat?.type === "supergroup"
      ? `<b>EVM Group Wallet (Robinhood + Elysium)</b>: ${
          robinhoodGroupWallet ? `<code>${escapeHtml(robinhoodGroupWallet.address)}</code>` : "MISSING"
        }`
      : undefined,
    "",
    config.DRY_RUN
      ? "Set <code>DRY_RUN=false</code> only after your API key/wallet is funded and tested."
      : "Live launches are enabled. Approved proposals can spend funds."
  ].filter(Boolean);

  return ctx.reply(lines.join("\n"), telegramReplyOptions);
});

// /dexpaid and /dexstatus: a group pays DexScreener for a token's profile through Bags. Registered after the idea
// wizard, so the wizard gets first look at text and photo replies.
registerDexPaid(bot, { isBotAdmin, inBackground, safeAnswerCallback, audit, formatError });

bot.command("status", async (ctx) => {
  // Lists launches and their errors across every group.
  if (!requireAdmin(ctx.from.id)) return ctx.reply(CONFIGURED_ADMIN_ONLY);
  const attempts = await recentLaunchAttempts(6);
  const jobs = await recentLaunchJobs(6);
  const uptimeSeconds = Math.floor((Date.now() - startedAt.getTime()) / 1000);
  const nextQueueWake = launchJobWorker.nextWakeAt();
  const lines = [
    "<b>Bot Status</b>",
    "",
    `Mode: <b>${config.DRY_RUN ? "DRY RUN" : "LIVE"}</b>`,
    `Uptime: <b>${Math.floor(uptimeSeconds / 60)}m ${uptimeSeconds % 60}s</b>`,
    `Active launches: <b>${activeLaunches.size}</b>`,
    `Queue worker: <b>${launchJobWorker.isBusy() ? "busy" : "idle"}</b>`,
    `Next queue check: <b>${
      nextQueueWake ? `in ${Math.max(0, Math.ceil((nextQueueWake.getTime() - Date.now()) / 1000))}s` : "when a launch is queued"
    }</b>`,
    `Rate buckets: <b>${rateBuckets.size}</b>`,
    `Health port: <b>${config.HEALTHCHECK_PORT || "off"}</b>`,
    "",
    "<b>Recent Launch Jobs</b>",
    jobs.length === 0
      ? "None yet."
      : jobs
          .map((job) => {
            const link = job.signature ? ` | <a href="https://solscan.io/tx/${escapeAttr(job.signature)}">tx</a>` : "";
            const error = job.lastError ? ` | ${escapeHtml(job.lastError.slice(0, 90))}` : "";
            return `Job ${job.id} #${job.proposalId} ${escapeHtml(job.mode)}: <b>${escapeHtml(job.status)}</b> (${job.attempts})${link}${error}`;
          })
          .join("\n"),
    "",
    "<b>Recent Launch Attempts</b>",
    attempts.length === 0
      ? "None yet."
      : attempts
          .map((attempt) => {
            const suffix = attempt.signature ? ` | <a href="https://solscan.io/tx/${escapeAttr(attempt.signature)}">tx</a>` : "";
            const error = attempt.error ? ` | ${escapeHtml(attempt.error.slice(0, 100))}` : "";
            return `#${attempt.proposalId} ${escapeHtml(attempt.mode)} ${escapeHtml(attempt.launchpad)}: <b>${escapeHtml(
              attempt.status
            )}</b>${suffix}${error}`;
          })
          .join("\n")
  ];

  return ctx.reply(lines.join("\n"), telegramReplyOptions);
});

bot.command("vanityclean", async (ctx) => {
  // Changes the mint pool every group shares.
  if (!requireAdmin(ctx.from.id)) return ctx.reply(CONFIGURED_ADMIN_ONLY);
  if (!config.PUMP_MINT_SUFFIX) return ctx.reply("No PUMP_MINT_SUFFIX configured.");

  const count = await quarantineInexactVanityMints(config.PUMP_MINT_SUFFIX);
  return ctx.reply(
    `Quarantined ${count.toLocaleString()} pooled mints that do not exactly end with <code>${escapeHtml(
      config.PUMP_MINT_SUFFIX
    )}</code>.`,
    telegramReplyOptions
  );
});

// For groups that became supergroups before the bot followed upgrades: their wallets are still under the old chat id,
// where no command reaches them. Moves happen only once Telegram confirms the upgrade, so a wallet can only ever go to
// the group it belongs to, whatever ids are typed.
bot.command("migrategroup", async (ctx) => {
  if (!requireAdmin(ctx.from.id) || senderChatOf(ctx)) return ctx.reply(CONFIGURED_ADMIN_ONLY);
  // The answer lists other groups' ids and wallets.
  if (ctx.chat.type !== "private") return ctx.reply("Use /migrategroup in a DM with the bot.");

  const [, fromChatId, toChatId, ...rest] = ctx.message.text.trim().split(/\s+/);
  if (!fromChatId) return inBackground(ctx, "migrate_group_scan_failed", () => replyMissedUpgrades(ctx));
  if (!/^-\d+$/.test(fromChatId) || !/^-\d+$/.test(toChatId ?? "") || rest.length > 0) {
    return ctx.reply(
      "Usage: <code>/migrategroup &lt;old_group_id&gt; &lt;new_group_id&gt;</code>, or <code>/migrategroup</code> alone to find groups to move.",
      telegramReplyOptions
    );
  }
  inBackground(ctx, "migrate_group_failed", () => migrateGroupByHand(ctx, fromChatId, toChatId!));
});

// The rest of following a group to its supergroup: followGroupMigration runs it when Telegram reports an upgrade.

/** Logs every move and audits the ones that did something. `actor`: the configured admin who moved the group by hand. */
function recordGroupMove(fromChatId: string, toChatId: string, move: GroupMove, actor?: Context["from"]): void {
  const details = {
    from: fromChatId,
    to: toChatId,
    by: actor ? "operator" : "telegram",
    firstSeen: move.firstSeen,
    proposals: move.proposals,
    launchJobs: move.launchJobs,
    launchAttempts: move.launchAttempts,
    customCaOrders: move.customCaOrders,
    movedWallets: move.movedWallets.map((wallet) => ({ scope: wallet.scope, address: wallet.address })),
    keptWallets: move.keptWallets.map((wallet) => ({ scope: wallet.scope, address: wallet.address }))
  };
  logInfo("group_migrated", details);
  const changed = move.proposals + move.launchJobs + move.launchAttempts + move.customCaOrders + move.movedWallets.length > 0;
  if (!move.firstSeen && !changed) return;
  void createAuditLog({ action: "group_migrated", actorId: actor?.id, actorUsername: actor?.username, chatId: toChatId, details }).catch(
    (error) => logError("audit_persist_failed", error, { action: "group_migrated" })
  );
}

/** Posts in the group's new chat. The old chat id is dead after an upgrade, so nothing ever goes there. */
async function tellGroupAboutMove(chatId: string, notice: string | undefined): Promise<void> {
  if (!notice) return;
  await bot.telegram
    .sendMessage(chatId, notice, telegramReplyOptions)
    .catch((error) => logError("group_migration_notice_failed", error, { chatId }));
}

/**
 * Where Telegram says a group went when it became a supergroup, asked by sending the old chat a "typing" action: only
 * calls that write to a chat get that answer, and a chat action is the quietest of them. In a group that hasn't been
 * upgraded the bot shows as typing for a moment.
 */
async function upgradedGroupTarget(
  chatId: string
): Promise<{ to: string } | { to?: undefined; stillGroup: boolean; problem: string }> {
  try {
    await bot.telegram.sendChatAction(chatId, "typing");
    return { stillGroup: true, problem: "Telegram says it's still a normal group" };
  } catch (error) {
    const to = upgradedChatIdFrom(error);
    return to ? { to } : { stillGroup: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

/** /migrategroup <old> <new>: an upgrade the bot missed, moved by hand once Telegram confirms it. */
async function migrateGroupByHand(ctx: Context, fromChatId: string, toChatId: string): Promise<void> {
  const upgrade = await upgradedGroupTarget(fromChatId);
  if (upgrade.to === undefined) {
    await ctx.reply(
      `Telegram didn't confirm that <code>${escapeHtml(fromChatId)}</code> became a supergroup ` +
        `(${escapeHtml(upgrade.problem)}), so nothing was moved.`,
      telegramReplyOptions
    );
    return;
  }
  if (upgrade.to !== toChatId) {
    await ctx.reply(
      `Telegram says <code>${escapeHtml(fromChatId)}</code> became <code>${escapeHtml(upgrade.to)}</code>, ` +
        `not <code>${escapeHtml(toChatId)}</code>, so nothing was moved.`,
      telegramReplyOptions
    );
    return;
  }

  const move = await moveGroupToChat(fromChatId, toChatId);
  recordGroupMove(fromChatId, toChatId, move, ctx.from);
  await ctx.reply(groupMoveSummary(fromChatId, toChatId, move), telegramReplyOptions);
  // The group has been without these wallets since it upgraded, so it hears when they're back.
  await tellGroupAboutMove(toChatId, groupMoveNotice(move.movedWallets, move.firstSeen ? move.keptWallets : []));
}

const MAX_UPGRADE_CHECKS = 200;
const MAX_UPGRADES_LISTED = 20;

/** /migrategroup alone: basic groups that hold wallets and that Telegram says have become supergroups. */
async function replyMissedUpgrades(ctx: Context): Promise<void> {
  // Only a basic group can be upgraded, so the wallets of supergroups are left out without asking Telegram.
  const candidates = [...(await listGroupWalletsByChat())].filter(([chatId]) => isBasicGroupChatId(chatId));
  if (candidates.length === 0) {
    await ctx.reply("No basic group holds a wallet, so there's no upgrade to look for.");
    return;
  }

  const upgraded: string[] = [];
  const unclear: string[] = [];
  let stillGroups = 0;
  for (const [chatId, wallets] of candidates.slice(0, MAX_UPGRADE_CHECKS)) {
    const upgrade = await upgradedGroupTarget(chatId);
    if (upgrade.to !== undefined) {
      upgraded.push(
        [
          `<code>/migrategroup ${escapeHtml(chatId)} ${escapeHtml(upgrade.to)}</code>`,
          ...wallets.map((wallet) => `${walletChainLabel(wallet.scope)}: <code>${escapeHtml(wallet.address)}</code>`)
        ].join("\n")
      );
    } else if (upgrade.stillGroup) {
      stillGroups += 1;
    } else {
      unclear.push(`<code>${escapeHtml(chatId)}</code>: ${escapeHtml(upgrade.problem.slice(0, 80))}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const lines = [`<b>Checked ${Math.min(candidates.length, MAX_UPGRADE_CHECKS)} basic groups that hold wallets</b>`];
  if (upgraded.length > 0) {
    lines.push("", "These became supergroups and their wallets are still under the old id. Send each command to move them:");
    for (const entry of upgraded.slice(0, MAX_UPGRADES_LISTED)) lines.push("", entry);
    if (upgraded.length > MAX_UPGRADES_LISTED) lines.push("", `And ${upgraded.length - MAX_UPGRADES_LISTED} more: run /migrategroup again after these.`);
  } else {
    lines.push("", "None of them has become a supergroup.");
  }
  if (stillGroups > 0) lines.push("", `Still normal groups: ${stillGroups}.`);
  if (unclear.length > 0) lines.push("", "Telegram couldn't say for:", ...unclear.slice(0, 10));
  if (candidates.length > MAX_UPGRADE_CHECKS) lines.push("", `${candidates.length - MAX_UPGRADE_CHECKS} more weren't checked.`);
  await ctx.reply(lines.join("\n"), telegramReplyOptions);
}

bot.action(/^approve:(\d+)$/, async (ctx) => {
  if (!(await isBotAdmin(ctx))) {
    await ctx.answerCbQuery("Admin command only.");
    return;
  }

  const id = Number(ctx.match[1]);
  const pendingProposal = await getProposal(id);
  if (!pendingProposal) {
    await ctx.answerCbQuery("Proposal not found.");
    return;
  }
  if (!canManageIdea(await actorFrom(ctx), pendingProposal)) {
    await safeAnswerCallback(ctx, ideaRefusal(pendingProposal));
    return;
  }
  if (pendingProposal.status !== "pending") {
    await safeAnswerCallback(ctx, alreadyDecided(pendingProposal));
    return;
  }

  await safeAnswerCallback(ctx, "Approving...");
  inBackground(ctx, "approve_failed", () => validateAndApproveFromButton(ctx, id, ctx.from.id));
});

bot.action(/^launch:(\d+)$/, (ctx) => confirmFromButton(ctx, "api", Number(ctx.match[1])));

bot.action(/^launch_group:(\d+)$/, (ctx) => confirmFromButton(ctx, "group", Number(ctx.match[1])));

bot.action(/^launch_me:(\d+)$/, (ctx) => confirmFromButton(ctx, "personal", Number(ctx.match[1])));

bot.action(/^confirm_launch:(api|group|personal):(\d+)$/, async (ctx) => {
  const mode = ctx.match[1] as LaunchMode;
  const id = Number(ctx.match[2]);
  // Only from the spend card itself, so nobody confirms a spend they were never shown.
  if (!pressedButtonIsOnMessage(ctx)) {
    await safeAnswerCallback(ctx, BUTTON_NOT_ON_MESSAGE);
    return;
  }

  // Checked again here: this button can be pressed by anyone who can see it, and its data can be sent without it.
  const proposal = await getProposal(id);
  if (!proposal) {
    await safeAnswerCallback(ctx, "Proposal not found.");
    return;
  }
  const refusal = launchRefusal(mode, await actorFrom(ctx), proposal, isGroupChat(ctx));
  if (refusal) {
    await safeAnswerCallback(ctx, refusal);
    return;
  }
  if (!ctx.chat?.id) {
    await safeAnswerCallback(ctx, "Chat missing.");
    return;
  }
  if (proposal.status !== "approved") {
    await safeAnswerCallback(ctx, proposal.status === "pending" ? `Proposal #${id} must be approved first.` : `Proposal #${id} is ${proposal.status}.`);
    return;
  }

  const job = await enqueueLaunchJob({
    proposalId: proposal.id,
    launchpad: proposal.launchpad,
    mode,
    chatId: String(ctx.chat.id),
    actorId: ctx.from?.id,
    actorUsername: ctx.from?.username
  });
  audit(ctx, "launch_job_queued", id, { jobId: job.id, mode });
  await safeAnswerCallback(ctx, `Queued job #${job.id}.`);
  // The card has done its job: Cancel can't stop this any more, so it shouldn't look like it can.
  await ctx.editMessageReplyMarkup(undefined).catch(() => undefined);
  await ctx.reply(
    `🧾 <b>Launch queued</b>\nJob: <code>${job.id}</code>\nProposal: <code>${id}</code>\nMode: <b>${escapeHtml(mode)}</b>`,
    telegramReplyOptions
  );
  void launchJobWorker.run();
});

bot.action(/^cancel_launch:(\d+)$/, async (ctx) => {
  if (!pressedButtonIsOnMessage(ctx)) return safeAnswerCallback(ctx, BUTTON_NOT_ON_MESSAGE);
  const proposal = await getProposal(Number(ctx.match[1]));
  if (!proposal) return safeAnswerCallback(ctx, "Proposal not found.");
  if (!canCancelConfirmation(await actorFrom(ctx), proposal)) return safeAnswerCallback(ctx, CANCEL_REFUSED);
  await safeAnswerCallback(ctx, "Cancelled.");
  await ctx.editMessageReplyMarkup(undefined).catch(() => undefined);
  await ctx.reply(`Launch #${proposal.id} cancelled.`);
});

bot.action(/^cashback_toggle:(\d+)$/, async (ctx) => {
  const proposal = await getProposal(Number(ctx.match[1]));
  if (!proposal) return safeAnswerCallback(ctx, "Proposal not found.");
  if (!(await canEditProposalSettings(ctx, proposal))) return safeAnswerCallback(ctx, SETTINGS_REFUSED);
  if (settingsLocked(proposal)) return safeAnswerCallback(ctx, settingsLocked(proposal)!);
  const updated = await updateProposalCashback(proposal.id, !proposal.pumpfunCashback);
  audit(ctx, "cashback_updated", proposal.id, { enabled: updated?.pumpfunCashback ?? !proposal.pumpfunCashback });
  await announceSettingsChange(ctx, updated ?? proposal);
  await safeAnswerCallback(ctx, updated?.pumpfunCashback ? "Cashback enabled." : "Cashback disabled.");
  await ctx.reply(feeSettingsMessage(updated ?? proposal), telegramReplyOptions);
});

bot.action(/^fees_menu:(\d+)$/, async (ctx) => {
  const proposal = await getProposal(Number(ctx.match[1]));
  if (!proposal) return safeAnswerCallback(ctx, "Proposal not found.");
  if (!(await canEditProposalSettings(ctx, proposal))) return safeAnswerCallback(ctx, SETTINGS_REFUSED);
  if (settingsLocked(proposal)) return safeAnswerCallback(ctx, settingsLocked(proposal)!);
  await safeAnswerCallback(ctx, "Fee settings.");
  await ctx.reply(feeSettingsMessage(proposal, true), {
    ...telegramReplyOptions,
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: proposal.pumpfunCashback ? "Cashback: On" : "Cashback: Off",
            callback_data: `cashback_toggle:${proposal.id}`
          }
        ],
        [
          { text: "No Fee Sharing", callback_data: `fees_set:${proposal.id}:none` },
          { text: "Creator 100%", callback_data: `fees_set:${proposal.id}:creator` }
        ],
        [{ text: "Custom Split", callback_data: `fees_custom_prompt:${proposal.id}` }]
      ]
    }
  });
});

bot.action(/^fees_custom_prompt:(\d+)$/, async (ctx) => {
  const proposal = await getProposal(Number(ctx.match[1]));
  if (!proposal) return safeAnswerCallback(ctx, "Proposal not found.");
  if (!(await canEditProposalSettings(ctx, proposal))) return safeAnswerCallback(ctx, SETTINGS_REFUSED);
  if (settingsLocked(proposal)) return safeAnswerCallback(ctx, settingsLocked(proposal)!);

  await safeAnswerCallback(ctx, "Send custom split.");
  await ctx.reply(
    [
      `<b>Custom Fee Split #${proposal.id}</b>`,
      "",
      "Send the split as wallets and percentages totaling 100%.",
      "",
      "Example:",
      `<code>/setfees ${proposal.id} WALLET1:50,WALLET2:50</code>`,
      "",
      "You can also use bps:",
      `<code>/setfees ${proposal.id} WALLET1:5000,creator:5000</code>`
    ].join("\n"),
    telegramReplyOptions
  );
});

bot.action(/^fees_set:(\d+):(.+)$/, async (ctx) => {
  const proposal = await getProposal(Number(ctx.match[1]));
  if (!proposal) return safeAnswerCallback(ctx, "Proposal not found.");
  if (!(await canEditProposalSettings(ctx, proposal))) return safeAnswerCallback(ctx, SETTINGS_REFUSED);
  if (settingsLocked(proposal)) return safeAnswerCallback(ctx, settingsLocked(proposal)!);
  let feeShares: string | undefined;
  try {
    feeShares = normalizeFeeShareSetting(ctx.match[2]);
  } catch (error) {
    return safeAnswerCallback(ctx, error instanceof Error ? error.message.slice(0, 190) : "That fee split isn't valid.");
  }
  const updated = await updateProposalFeeShares(proposal.id, feeShares);
  audit(ctx, "fee_shares_updated", proposal.id, { feeShares: updated?.pumpfunFeeShares });
  await announceSettingsChange(ctx, updated ?? proposal);
  await safeAnswerCallback(ctx, "Fee settings updated.");
  await ctx.reply(feeSettingsMessage(updated ?? proposal), telegramReplyOptions);
});

bot.action(/^reject_prompt:(\d+)$/, async (ctx) => {
  if (!(await isBotAdmin(ctx))) {
    await safeAnswerCallback(ctx, "Admin command only.");
    return;
  }

  const proposalId = Number(ctx.match[1]);
  const proposal = await getProposal(proposalId);
  if (!proposal) {
    await safeAnswerCallback(ctx, "Proposal not found.");
    return;
  }
  if (!canManageIdea(await actorFrom(ctx), proposal)) {
    await safeAnswerCallback(ctx, ideaRefusal(proposal));
    return;
  }
  if (proposal.status !== "pending" && proposal.status !== "approved") {
    await safeAnswerCallback(ctx, `Proposal is ${proposal.status}.`);
    return;
  }

  const key = draftKey(ctx);
  if (!key) {
    await safeAnswerCallback(ctx, "Could not identify admin.");
    return;
  }

  await safeAnswerCallback(ctx, "Send rejection reason.");
  const prompt = await ctx.reply(
    [`<b>Reject #${proposalId}</b>`, "", "Reply with the reason for rejection."].join("\n"),
    {
      ...telegramReplyOptions,
      reply_markup: { force_reply: true, selective: true }
    }
  );
  rejectionDrafts.set(key, { proposalId, promptMessageId: prompt.message_id });
});

bot.action(/^wizard:(.+)$/, async (ctx) => {
  const action = ctx.match[1];
  const key = draftKey(ctx);
  const draft = key ? drafts.get(key) : undefined;

  if (!key || !draft) {
    await ctx.answerCbQuery("Start with /idea.");
    return;
  }

  // These handlers edit and delete whichever message the press came from, and callback data can be sent on any message.
  const pressedMessageId = (ctx.callbackQuery.message as { message_id?: number } | undefined)?.message_id;
  if (pressedMessageId === undefined || !draft.messageIds.has(pressedMessageId)) {
    await ctx.answerCbQuery("That button isn't part of your current draft. Send /cancel to start over.");
    return;
  }

  if (action === "cancel") {
    drafts.delete(key);
    await ctx.answerCbQuery("Cancelled.");
    await ctx.editMessageText("❌ <b>Draft cancelled.</b>", telegramReplyOptions);
    return;
  }

  if (draft.handlingPress) {
    await ctx.answerCbQuery(WIZARD_BUTTON_BUSY);
    return;
  }
  if (!wizardButtonFitsStep(action, draft.step)) {
    await ctx.answerCbQuery(WIZARD_BUTTON_STALE);
    return;
  }

  draft.handlingPress = true;
  try {
    if (action.startsWith("launchpad:")) {
      const launchpad = action.split(":")[1];
      if (launchpad !== "pumpfun" && launchpad !== "bonk" && launchpad !== "bags" && launchpad !== "robinhood" && launchpad !== "elysium") {
        throw new Error("Invalid launchpad.");
      }
      draft.data.launchpad = launchpad;
      await ctx.answerCbQuery(`Selected ${launchpad}.`);
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action.startsWith("devbuy:")) {
      let amount: number;
      try {
        amount = parseInitialBuy(action.split(":")[1], draft.data.launchpad);
      } catch (error) {
        await ctx.answerCbQuery(error instanceof Error ? error.message : "Invalid amount.");
        return;
      }
      if (isEvmLaunchpad(draft.data.launchpad)) draft.data.devBuyEth = amount;
      else draft.data.devBuySol = amount;
      await ctx.answerCbQuery("Dev buy set.");
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action === "devbuy_custom") {
      await ctx.answerCbQuery("Send custom amount.");
      const prompt = await ctx.reply(
        isEvmLaunchpad(draft.data.launchpad)
          ? `Send the ${evmNativeSymbol(draft.data.launchpad)} amount for the initial buy, or 0 for none. Example: <code>0.2</code>`
          : "Send any positive SOL amount for initial buy. Example: <code>0.2</code>",
        telegramReplyOptions
      );
      draft.promptMessageId = prompt.message_id;
      draft.messageIds.add(prompt.message_id);
      return;
    }

    if (action.startsWith("pair:")) {
      const pair = action.split(":")[1];
      if (pair !== "HYPE" && pair !== "USDC") throw new Error("Invalid pair.");
      draft.data.pairAsset = pair;
      await ctx.answerCbQuery(`Paired with ${pair}.`);
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action === "pair_custom") {
      await ctx.answerCbQuery("Send the token address.");
      const prompt = await ctx.reply("Reply with the token address on Elysium. Example: <code>0x1234...abcd</code>", telegramReplyOptions);
      draft.promptMessageId = prompt.message_id;
      draft.messageIds.add(prompt.message_id);
      return;
    }

    if (action.startsWith("rewards:")) {
      const bps = Number(action.split(":")[1]);
      if (bps !== 0 && bps !== 100 && bps !== 300) throw new Error("Invalid holder reward.");
      draft.data.holderRewardBps = bps;
      await ctx.answerCbQuery(`Holder rewards ${bps / 100}%.`);
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action.startsWith("cashback:")) {
      draft.data.pumpfunCashback = action.endsWith(":on");
      await ctx.answerCbQuery(draft.data.pumpfunCashback ? "Cashback enabled." : "Cashback disabled.");
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action.startsWith("fees:")) {
      draft.data.pumpfunFeeShares = normalizeFeeShareSetting(action.split(":")[1]);
      await ctx.answerCbQuery("Fee setting saved.");
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action === "fees_custom") {
      draft.forcedStep = "feeShareWallet";
      await ctx.answerCbQuery("Custom split.");
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action.startsWith("fees_percent:")) {
      const percent = Number(action.split(":")[1]);
      draft.data.pumpfunFeeShares = feeSplitFromPercent(draft.customFeeWallet, percent);
      await ctx.answerCbQuery(`Recipient gets ${percent}%.`);
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action === "fees_percent_custom") {
      await ctx.answerCbQuery("Reply with percent.");
      const prompt = await ctx.reply("Reply with a custom percent from 1 to 99. Example: <code>35</code>", telegramReplyOptions);
      draft.promptMessageId = prompt.message_id;
      draft.messageIds.add(prompt.message_id);
      return;
    }

    if (action === "customca:start" || action === "customca:end") {
      draft.customCaPosition = action === "customca:start" ? "start" : "end";
      draft.forcedStep = "customCaText";
      await ctx.answerCbQuery(`CA will ${draft.customCaPosition} with your text.`);
      await advanceWizard(ctx, draft);
      return;
    }

    if (action === "customca:none") {
      await ctx.answerCbQuery("Normal CA.");
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action === "group_tg") {
      if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
        await ctx.answerCbQuery("Reply with your community link instead.");
        return;
      }
      const username = "username" in ctx.chat ? ctx.chat.username : undefined;
      if (!username) {
        await ctx.answerCbQuery("This group has no public @username.");
        return;
      }
      draft.data.telegram = `https://t.me/${username}`;
      await ctx.answerCbQuery("Group link added.");
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action.startsWith("skip:")) {
      await ctx.answerCbQuery("Skipped.");
      await advanceWizard(ctx, draft, true);
      return;
    }

    if (action === "submit") {
      const idea = validateIdea(draft.data);
      if (!ctx.from) throw new Error("I could not identify the sender.");
      await assertCanSubmitIdea(ctx.from.id);
      if (idea.customCaPattern && !requireAdmin(ctx.from.id)) {
        const open = await countOpenCustomCaOrdersByCreator(ctx.from.id);
        if (open >= MAX_OPEN_CUSTOM_CA_ORDERS_PER_CREATOR) {
          throw new Error(`You already have ${open} custom CAs being generated. Wait for those to finish before ordering another.`);
        }
      }
      const proposal = await createProposal(idea, ctx.from.id, ctx.from.username, String(ctx.chat?.id ?? ctx.from.id));
      drafts.delete(key);
      const customCa = customCaRequest(proposal);
      if (customCa) {
        await createCustomCaOrder(proposal.id, String(ctx.chat?.id ?? ctx.from.id));
        pendingCustomCaOrders.set(proposal.id, { proposalId: proposal.id, ...customCa });
        audit(ctx, "custom_ca_ordered", proposal.id, { ...customCa, feeSol: proposal.customCaFeeSol });
      }
      await ctx.answerCbQuery("Submitted.");
      await ctx.editMessageText(proposalMessage(proposal, "Proposal Submitted"), {
        ...telegramReplyOptions,
        reply_markup: { inline_keyboard: proposalKeyboard(proposal, { apiLaunch: requireAdmin(ctx.from.id) }) }
      });
      if (ctx.chat?.type === "private" && !requireAdmin(ctx.from.id)) await ctx.reply(DM_IDEA_NOTE);
      if (customCa) {
        await ctx.reply(
          `&#9203; <b>Generating custom CA for #${proposal.id}</b>\nIt will ${escapeHtml(describeCustomCa(customCa))}. ` +
            `Usually takes about ${formatSearchTime(expectedAttempts(customCa) / customCaPricing.keysPerSecond)}. ` +
            "I'll post here when it's ready.",
          telegramReplyOptions
        );
      }
      return;
    }

    await ctx.answerCbQuery("Unknown action.");
  } catch (error) {
    // The branch that failed has usually answered the press already, and Telegram refuses a second answer.
    await safeAnswerCallback(ctx, "Check the message.");
    await ctx.reply(formatError(error), telegramReplyOptions);
  } finally {
    draft.handlingPress = false;
  }
});

bot.catch((error, ctx) => {
  logError("bot_error", error, { chatId: ctx.chat?.id, fromId: ctx.from?.id, updateType: ctx.updateType });
  void ctx.reply("Something went wrong. Check the bot logs.").catch((replyError) => logError("bot_error_reply_failed", replyError, { chatId: ctx.chat?.id }));
});

async function runApiLaunch(ctx: Context, id: number): Promise<void> {
  const proposal = await getProposal(id);
  if (!proposal) return void (await ctx.reply(`Proposal #${id} not found.`));
  if (proposal.status !== "approved") {
    return void (await ctx.reply(`Proposal #${id} must be approved before API launch. Current status: ${proposal.status}.`));
  }

  await withLaunchLock(ctx, `proposal:${id}`, async () => {
    if (!config.DRY_RUN) {
      await assertApiLaunchReady(proposal);
    }

    const progressMessage = await ctx.reply(
      config.DRY_RUN
        ? `&#129514; <b>Running dry launch for #${id}...</b>`
        : `&#9203; <b>Starting API launch for #${id}...</b>\nThis can take a moment while metadata uploads.`,
      telegramReplyOptions
    );

    const attemptId = await createLaunchAttempt({
      proposalId: proposal.id,
      launchpad: proposal.launchpad,
      mode: "api",
      chatId: ctx.chat?.id === undefined ? undefined : String(ctx.chat.id),
      actorId: ctx.from?.id
    });
    let result: LaunchResult;
    try {
      result = await launchProposal(proposal);
      await finishLaunchAttempt(attemptId, {
        status: result.dryRun ? "success" : "success",
        signature: result.signature,
        mint: result.mint
      });
    } catch (error) {
      await finishLaunchAttempt(attemptId, { status: "failed", error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    if (!result.dryRun) await markLaunched(id, result.signature);
    audit(ctx, "launch_api", id, { signature: result.signature, mint: result.mint });
    await safeDeleteMessage(ctx, progressMessage.message_id, "API launch progress");
    await replyLaunchResult(ctx, result);
  });
}

/** Work a handler shouldn't wait for. Whatever goes wrong is logged and told to the chat, never left to kill the process. */
function inBackground(ctx: Context, label: string, work: () => Promise<unknown>): void {
  void work().catch(async (error) => {
    logError(label, error, { chatId: ctx.chat?.id, fromId: ctx.from?.id });
    await ctx.reply(formatError(error), telegramReplyOptions).catch((replyError) => logError(`${label}_reply`, replyError));
  });
}

async function assertCanSubmitIdea(creatorId: number): Promise<void> {
  if (requireAdmin(creatorId)) return;
  const pending = await countPendingProposalsByCreator(creatorId);
  if (pending >= MAX_PENDING_IDEAS_PER_CREATOR) {
    throw new Error(`You already have ${pending} ideas waiting for review. Wait for those, or ask an admin to reject some.`);
  }
}

async function replyProposalCard(ctx: Context, proposal: Proposal, title: string): Promise<void> {
  const keyboard = proposalKeyboard(proposal, { apiLaunch: requireAdmin(ctx.from?.id) });
  try {
    await ctx.reply(proposalMessage(proposal, title), { ...telegramReplyOptions, reply_markup: { inline_keyboard: keyboard } });
  } catch (error) {
    // Telegram refuses a whole message over one link button it doesn't accept. Don't let that hide the idea or stop /review.
    logError("proposal_card_failed", error, { proposalId: proposal.id });
    const withoutLinks = keyboard.map((row) => row.filter((button) => "callback_data" in button)).filter((row) => row.length > 0);
    await ctx.reply(proposalMessage(proposal, title), { ...telegramReplyOptions, reply_markup: { inline_keyboard: withoutLinks } });
  }
}

async function followGroupMigration(fromChatId: string, toChatId: string): Promise<void> {
  try {
    const move = await moveGroupToChat(fromChatId, toChatId);
    recordGroupMove(fromChatId, toChatId, move);
    // A clean move needs no word: the group has the same wallets as before. Two wallets on one chain does, once.
    if (move.firstSeen) await tellGroupAboutMove(toChatId, groupMoveNotice([], move.keptWallets));
  } catch (error) {
    logError("group_migration_failed", error, { from: fromChatId, to: toChatId });
  }
}

/** A stale job is never retried: it may have sent its transaction, and running it again would launch and spend twice. */
async function reportInterruptedLaunchJobs(): Promise<void> {
  for (const job of await failStaleLaunchJobs()) {
    logError("launch_job_interrupted", new Error("Running job went stale"), { jobId: job.id, proposalId: job.proposalId, mode: job.mode });
    await bot.telegram
      .sendMessage(
        job.chatId,
        [
          `&#9888; <b>Launch job #${job.id} for #${job.proposalId} was interrupted by a restart.</b>`,
          "It may or may not have gone through, so the bot won't retry it on its own.",
          "Check the wallet on Solscan first, and only launch again if nothing went out."
        ].join("\n"),
        telegramReplyOptions
      )
      .catch((error) => logError("launch_job_interrupted_notice_failed", error, { jobId: job.id }));
  }
}

function feeShareLabel(proposal: Proposal): string {
  if (!proposal.pumpfunFeeShares) return "None";
  return proposal.pumpfunFeeShares === "creator:10000" ? "Creator 100%" : proposal.pumpfunFeeShares;
}

function ideaSettingsLines(proposal: Proposal): string[] {
  if (proposal.launchpad !== "pumpfun") return [];
  return [`Cashback: <b>${proposal.pumpfunCashback ? "On" : "Off"}</b>`, `Fee sharing: <b>${escapeHtml(feeShareLabel(proposal))}</b>`];
}

/** An edit made from somewhere else, such as the creator's DM, still shows up where the admins are looking. */
async function announceSettingsChange(ctx: Context, proposal: Proposal): Promise<void> {
  if (!proposal.chatId || proposal.chatId === String(ctx.chat?.id)) return;
  await bot.telegram
    .sendMessage(proposal.chatId, [`<b>Settings changed on #${proposal.id}</b> (${escapeHtml(proposal.name)})`, ...ideaSettingsLines(proposal)].join("\n"), telegramReplyOptions)
    .catch((error) => logError("settings_notice_failed", error, { proposalId: proposal.id }));
}

function notRejectedMessage(proposal: Proposal): string {
  return proposal.status === "approved"
    ? `A launch for #${proposal.id} is running, so it can't be rejected.`
    : `Proposal #${proposal.id} is ${proposal.status}, so it can't be rejected.`;
}

/**
 * A modified client can send any button's data on any of the bot's messages. Handlers that spend, or that edit the
 * pressed message, first check that the message really carries the button.
 */
function pressedButtonIsOnMessage(ctx: Context): boolean {
  const query = ctx.callbackQuery as
    | { data?: string; message?: { reply_markup?: { inline_keyboard?: { callback_data?: string }[][] } } }
    | undefined;
  const rows = query?.message?.reply_markup?.inline_keyboard ?? [];
  return query?.data !== undefined && rows.some((row) => row.some((button) => button.callback_data === query.data));
}

async function confirmFromCommand(ctx: Context, mode: LaunchMode, id: number): Promise<void> {
  const proposal = await getProposal(id);
  if (!proposal) return void (await ctx.reply(`Proposal #${id} not found.`));
  const refusal = launchRefusal(mode, await actorFrom(ctx), proposal, isGroupChat(ctx)) ?? spendCardRefusal(mode, proposal);
  if (refusal) return void (await ctx.reply(refusal));
  await sendLaunchConfirmation(ctx, mode, id);
}

async function confirmFromButton(ctx: Context, mode: LaunchMode, id: number): Promise<void> {
  const proposal = await getProposal(id);
  if (!proposal) return void (await safeAnswerCallback(ctx, "Proposal not found."));
  const refusal = launchRefusal(mode, await actorFrom(ctx), proposal, isGroupChat(ctx)) ?? spendCardRefusal(mode, proposal);
  if (refusal) return void (await safeAnswerCallback(ctx, refusal));
  await safeAnswerCallback(ctx, "Confirm spend first.");
  await sendLaunchConfirmation(ctx, mode, id);
}

/** Only offer a spend card for a launch that could go ahead: the confirm step and the live preflights refuse the rest. */
function spendCardRefusal(mode: LaunchMode, proposal: Proposal): string | undefined {
  const refusal = launchStateRefusal(mode, proposal);
  if (refusal) return refusal;
  if (proposal.launchpad === "elysium" && !elysiumEnabled()) return "Elysium launches are off on this bot right now.";
  return undefined;
}

async function sendLaunchConfirmation(ctx: Context, mode: LaunchMode, id: number): Promise<void> {
  const proposal = await getProposal(id);
  if (!proposal) return void (await ctx.reply(`Proposal #${id} not found.`));
  if (proposal.launchpad === "elysium") {
    const planned = await planElysiumLaunch(proposal).then(
      (plan) => ({ plan, error: undefined }),
      (error: unknown) => ({ plan: undefined, error: userErrorText(error).split("\n")[0] })
    );
    const plan = planned.plan;
    const devBuy = proposal.devBuyEth ?? config.DEFAULT_DEV_BUY_HYPE;
    await ctx.reply(
      [
        `<b>Confirm Launch Spend #${proposal.id}</b>`,
        "",
        `<b>${escapeHtml(proposal.name)}</b> | <code>$${escapeHtml(proposal.symbol)}</code>`,
        `Mode: <b>${mode === "api" ? "API" : mode === "group" ? "Group Wallet" : "Personal Wallet"}</b>`,
        "Launchpad: <b>Elysium / Elysium Pairs</b>",
        `Paired with: <b>${escapeHtml(plan?.quote.symbol ?? proposal.pairAsset ?? "HYPE")}</b>`,
        `Holder rewards: <b>${(plan?.holderRewardBps ?? proposal.holderRewardBps ?? config.ELYSIUM_HOLDER_REWARD_BPS) / 100}%</b> of every trade`,
        `Creator fee: <b>${config.ELYSIUM_CREATOR_FEE_BPS / 100}%</b> of every trade, to the launch wallet`,
        `Start market cap: <b>$${config.ELYSIUM_START_FDV_USD.toLocaleString("en-US")}</b>`,
        "",
        `Initial buy: <b>${devBuy} HYPE</b>${plan && plan.quote.symbol !== "HYPE" && devBuy > 0 ? ` (swapped to ${escapeHtml(plan.quote.symbol)} first)` : ""}`,
        plan
          ? `Suggested wallet minimum: <b>${elysiumMinimumHype(plan).toFixed(4)} HYPE</b> (includes gas)`
          : `&#9888; Couldn't check the launch yet: ${escapeHtml(planned.error ?? "unknown error")}`,
        "",
        "Only continue if the metadata, image, wallet, and spend are correct."
      ].join("\n"),
      {
        ...telegramReplyOptions,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "Confirm Launch", callback_data: `confirm_launch:${mode}:${id}` },
              { text: "Cancel", callback_data: `cancel_launch:${id}` }
            ]
          ]
        }
      }
    );
    return;
  }

  if (isEvmLaunchpad(proposal.launchpad)) {
    const cost = await robinhoodLaunchCost(proposal);

    await ctx.reply(
      [
        `<b>Confirm Launch Spend #${proposal.id}</b>`,
        "",
        `<b>${escapeHtml(proposal.name)}</b> | <code>$${escapeHtml(proposal.symbol)}</code>`,
        `Mode: <b>${mode === "api" ? "API" : mode === "group" ? "Group Wallet" : "Personal Wallet"}</b>`,
        `Launchpad: <b>Robinhood Chain / ${robinhoodLaunchpadName()}</b>`,
        "",
        `Initial buy: <b>${cost.devBuyEth} ETH</b>`,
        `${robinhoodLaunchpadName()} launch fee: <b>${cost.launchFeeEth === undefined ? "couldn't be read right now" : `${cost.launchFeeEth} ETH`}</b>`,
        cost.platformFeeEth > 0 ? `Platform fee: <b>${cost.platformFeeEth} ETH</b>` : `Platform fee: <b>off</b>`,
        `Suggested wallet minimum: <b>${cost.minimumEth.toFixed(6)} ETH</b> (includes gas)`,
        "",
        "Only continue if the metadata, image, wallet, and spend are correct."
      ].join("\n"),
      {
        ...telegramReplyOptions,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "Confirm Launch", callback_data: `confirm_launch:${mode}:${id}` },
              { text: "Cancel", callback_data: `cancel_launch:${id}` }
            ]
          ]
        }
      }
    );
    return;
  }

  const devBuySol = proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL;
  const priorityFeeSol = priorityFeeForLaunchpad(proposal.launchpad);
  const platformFeeSol = config.PLATFORM_FEE_SOL > 0 ? config.PLATFORM_FEE_SOL : 0;
  const customFeeSol = customCaFeeSol(proposal);
  const minimumTotal = devBuySol + priorityFeeSol + platformFeeSol + customFeeSol + config.LOCAL_LAUNCH_MIN_SOL_BUFFER;
  const customCa = customCaRequest(proposal);
  const customCaOrder = customCa ? await getCustomCaOrder(proposal.id) : undefined;

  await ctx.reply(
    [
      `<b>Confirm Launch Spend #${proposal.id}</b>`,
      "",
      `<b>${escapeHtml(proposal.name)}</b> | <code>$${escapeHtml(proposal.symbol)}</code>`,
      `Mode: <b>${mode === "api" ? "API" : mode === "group" ? "Group Wallet" : "Personal Wallet"}</b>`,
      `Launchpad: <b>${escapeHtml(proposal.launchpad)}</b>`,
      ...ideaSettingsLines(proposal),
      customCa
        ? `Custom CA: <b>${escapeHtml(describeCustomCa(customCa))}</b> (${customCaStatusLabel(customCaOrder)})`
        : undefined,
      "",
      `Dev buy: <b>${devBuySol} SOL</b>`,
      `Priority fee: <b>${priorityFeeSol} SOL</b>`,
      platformFeeSol > 0 ? `Platform fee: <b>${platformFeeSol} SOL</b>` : `Platform fee: <b>off</b>`,
      customCa ? `Custom CA fee: <b>${customFeeSol} SOL</b>` : undefined,
      `Required wallet minimum: <b>${minimumTotal.toFixed(6)} SOL</b>`,
      "",
      "Only continue if the metadata, image, wallet, and spend are correct."
    ]
      .filter((line) => line !== undefined)
      .join("\n"),
    {
      ...telegramReplyOptions,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Confirm Launch", callback_data: `confirm_launch:${mode}:${id}` },
            { text: "Cancel", callback_data: `cancel_launch:${id}` }
          ]
        ]
      }
    }
  );
}

async function runGroupLaunch(ctx: Context, id: number): Promise<void> {
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") {
    await ctx.reply("Use group-wallet launch inside the Telegram group.");
    return;
  }
  const chatId = ctx.chat.id;

  const proposal = await getProposal(id);
  if (!proposal) return void (await ctx.reply(`Proposal #${id} not found.`));
  if (proposal.status !== "approved") {
    return void (await ctx.reply(`Proposal #${id} must be approved before group wallet launch. Current status: ${proposal.status}.`));
  }

  await withLaunchLock(ctx, `proposal:${id}`, async () => {
    const robinhoodWallet =
      isEvmLaunchpad(proposal.launchpad) ? await getOrCreateRobinhoodWallet("group", String(chatId)) : undefined;
    const wallet = isEvmLaunchpad(proposal.launchpad) ? undefined : await getPumpPortalApiKey("group", String(chatId));
    const exportedWallet =
      proposal.launchpad === "pumpfun" || proposal.launchpad === "bonk" || proposal.launchpad === "bags"
        ? await exportPumpPortalWallet("group", String(chatId))
        : undefined;
    if (!config.DRY_RUN) {
      await assertGroupLaunchReady(proposal, String(chatId), robinhoodWallet?.address ?? wallet!.address);
    }

    const progressMessage = await ctx.reply(
      config.DRY_RUN
        ? `&#129514; <b>Running dry group launch for #${id}...</b>`
        : `&#9203; <b>Starting group-wallet launch for #${id}...</b>\nThis can take a moment while metadata uploads.`,
      telegramReplyOptions
    );

    const attemptId = await createLaunchAttempt({
      proposalId: proposal.id,
      launchpad: proposal.launchpad,
      mode: "group",
      payerAddress: robinhoodWallet?.address ?? wallet?.address,
      chatId: String(chatId),
      actorId: ctx.from?.id
    });
    let result: LaunchResult;
    try {
      result = config.DRY_RUN
        ? {
            launchpad: proposal.launchpad,
            dryRun: true,
            message: `Dry run only. Would launch ${proposal.name} ($${proposal.symbol}) from group wallet ${
              robinhoodWallet?.address ?? wallet?.address
            }.`
          }
        : isEvmLaunchpad(proposal.launchpad)
          ? await launchOnEvm(
              proposal,
              (await getRobinhoodWalletSecret("group", String(chatId))).privateKey,
              robinhoodWallet?.address
            )
        : proposal.launchpad === "bags"
          ? await launchWithBags(proposal, exportedWallet?.secretKey ?? "")
          : proposal.launchpad === "bonk"
            ? await launchWithPumpPortalApiKey(proposal, wallet!.apiKey)
            : await launchWithPumpFunSdk(proposal, exportedWallet?.secretKey ?? "", wallet!.address);
    } catch (error) {
      await finishLaunchAttempt(attemptId, { status: "failed", error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    if (!result.dryRun && proposal.launchpad === "bonk" && exportedWallet) {
      const platformFee: PlatformFeeResult = await sendPlatformFeeIfEnabled(exportedWallet.secretKey, wallet!.address, customCaFeeSol(proposal)).catch(
        (error): PlatformFeeResult => ({
          error: error instanceof Error ? error.message : String(error)
        })
      );
      result = {
        ...result,
        platformFeeSignature: platformFee.signature,
        platformFeeUrl: platformFee.url,
        platformFeeError: platformFee.error
      };
    }
    if (!result.dryRun) await markLaunched(id, result.signature);
    await finishLaunchAttempt(attemptId, { status: "success", signature: result.signature, mint: result.mint });
    audit(ctx, "launch_group", id, { signature: result.signature, mint: result.mint, payerAddress: robinhoodWallet?.address ?? wallet?.address });
    await safeDeleteMessage(ctx, progressMessage.message_id, "group launch progress");
    await replyLaunchResult(ctx, result);
  });
}

async function runPersonalLaunch(ctx: Context, id: number): Promise<void> {
  if (!ctx.from) {
    await ctx.reply("I could not identify you.");
    return;
  }

  const proposal = await getProposal(id);
  if (!proposal) return void (await ctx.reply(`Proposal #${id} not found.`));
  if (proposal.status === "launched" || proposal.status === "rejected") {
    return void (await ctx.reply(`Proposal #${id} is ${proposal.status}.`));
  }
  if (proposal.createdBy !== ctx.from.id && !(await isBotAdmin(ctx))) {
    return void (await ctx.reply("You can only personal-launch your own proposal."));
  }
  if (proposal.launchpad !== "pumpfun" && !isEvmLaunchpad(proposal.launchpad)) {
    return void (await ctx.reply("Personal launch currently supports Pump.fun, Robinhood Chain and Elysium only. Use group/API launch for Bonk."));
  }

  await withLaunchLock(ctx, `personal:${ctx.from.id}:${id}`, async () => {
    const wallet =
      isEvmLaunchpad(proposal.launchpad)
        ? await getOrCreateRobinhoodWallet("user", String(ctx.from!.id))
        : await getOrCreateWallet("user", String(ctx.from!.id));
    if (!config.DRY_RUN) {
      await assertPersonalLaunchReady(proposal, wallet.address);
    }

    const progressMessage = await ctx.reply(
      config.DRY_RUN
        ? `&#129514; <b>Running dry personal launch for #${id}...</b>`
        : `&#9203; <b>Starting personal-wallet launch for #${id}...</b>\nThis can take a moment while metadata uploads.`,
      telegramReplyOptions
    );

    const attemptId = await createLaunchAttempt({
      proposalId: proposal.id,
      launchpad: proposal.launchpad,
      mode: "personal",
      payerAddress: wallet.address,
      chatId: ctx.chat?.id === undefined ? undefined : String(ctx.chat.id),
      actorId: ctx.from!.id
    });
    let result: LaunchResult;
    try {
      result = config.DRY_RUN
        ? {
            launchpad: proposal.launchpad,
            dryRun: true,
            message: `Dry run only. Would launch ${proposal.name} ($${proposal.symbol}) from personal wallet ${wallet.address}.`
          }
        : isEvmLaunchpad(proposal.launchpad)
          ? await launchOnEvm(
              proposal,
              (await getRobinhoodWalletSecret("user", String(ctx.from!.id))).privateKey,
              wallet.address
            )
          : await launchWithPumpFunSdk(
              proposal,
              (await exportWalletSecretBase58("user", String(ctx.from!.id))).secretKey,
              wallet.address
            );
      await finishLaunchAttempt(attemptId, { status: "success", signature: result.signature, mint: result.mint });
    } catch (error) {
      await finishLaunchAttempt(attemptId, { status: "failed", error: error instanceof Error ? error.message : String(error) });
      throw error;
    }

    if (!result.dryRun) await markLaunched(id, result.signature);
    audit(ctx, "launch_personal", id, { signature: result.signature, mint: result.mint, payerAddress: wallet.address });
    await safeDeleteMessage(ctx, progressMessage.message_id, "personal launch progress");
    await replyLaunchResult(ctx, result);
  });
}

async function executeLaunchJob(job: {
  id: number;
  proposalId: number;
  launchpad: string;
  mode: LaunchMode;
  chatId: string;
  actorId?: number;
}): Promise<void> {
  const lockKey = job.mode === "personal" ? `personal:${job.actorId}:${job.proposalId}` : `proposal:${job.proposalId}`;
  if (activeLaunches.has(lockKey)) {
    await failLaunchJob(job.id, "Launch is already active; retrying shortly.", config.LAUNCH_RETRY_DELAY_MS, config.LAUNCH_JOB_MAX_ATTEMPTS);
    return;
  }

  activeLaunches.add(lockKey);
  let launched = false;
  try {
    const proposal = await getProposal(job.proposalId);
    if (!proposal) throw new Error(`Proposal #${job.proposalId} not found.`);
    if (proposal.status !== "approved") throw new Error(`Proposal #${job.proposalId} is ${proposal.status}; expected approved.`);
    const refusal = launchJobRefusal(job, proposal, requireAdmin(job.actorId));
    if (refusal) throw new Error(refusal);

    let payerAddress: string | undefined;
    if (job.mode === "group") {
      const wallet =
        isEvmLaunchpad(proposal.launchpad)
          ? await getOrCreateRobinhoodWallet("group", job.chatId)
          : await getPumpPortalApiKey("group", job.chatId);
      payerAddress = wallet.address;
      if (!config.DRY_RUN) await assertGroupLaunchReady(proposal, job.chatId, wallet.address);
    } else if (job.mode === "personal") {
      if (!job.actorId) throw new Error("Personal launch job is missing actor id.");
      const wallet =
        isEvmLaunchpad(proposal.launchpad)
          ? await getOrCreateRobinhoodWallet("user", String(job.actorId))
          : await getOrCreateWallet("user", String(job.actorId));
      payerAddress = wallet.address;
      if (!config.DRY_RUN) await assertPersonalLaunchReady(proposal, wallet.address);
    } else if (!config.DRY_RUN) {
      await assertApiLaunchReady(proposal);
    }

    // Only a courtesy: a launch shouldn't wait on, or fail over, a message Telegram won't take right now.
    const progressMessage = await bot.telegram
      .sendMessage(
        job.chatId,
        config.DRY_RUN
          ? `🧪 <b>Running queued dry launch job #${job.id} for #${job.proposalId}...</b>`
          : `&#9203; <b>Running queued launch job #${job.id} for #${job.proposalId}...</b>\nThis can take a moment while metadata uploads.`,
        telegramReplyOptions
      )
      .catch((error) => void logError("launch_progress_message_failed", error, { jobId: job.id }));

    const attemptId = await createLaunchAttempt({
      proposalId: proposal.id,
      launchpad: proposal.launchpad,
      mode: job.mode,
      payerAddress,
      chatId: job.chatId,
      actorId: job.actorId
    });

    let result: LaunchResult;
    try {
      result = await runQueuedLaunch(proposal, job.mode, job.chatId, job.actorId);
    } catch (error) {
      await finishLaunchAttempt(attemptId, { status: "failed", error: error instanceof Error ? error.message : String(error) });
      throw error;
    }

    // The coin is launched and the wallet has paid. Nothing from here on may send the job back to the queue: a retry
    // would launch a second coin and spend again. So these steps are tried on their own, and a failure is logged.
    launched = true;
    await recordLaunch(job, proposal, result, attemptId, payerAddress);
    if (progressMessage) await bot.telegram.deleteMessage(job.chatId, progressMessage.message_id).catch(() => undefined);
    await bot.telegram
      .sendMessage(job.chatId, launchMessage(result), {
        ...telegramReplyOptions,
        ...(launchKeyboard(result) ? { reply_markup: { inline_keyboard: launchKeyboard(result)! } } : {})
      })
      .catch((error) => logError("launch_result_message_failed", error, { jobId: job.id, proposalId: job.proposalId, mint: result.mint }));
  } catch (error) {
    if (launched) {
      logError("launch_after_success_failed", error, { jobId: job.id, proposalId: job.proposalId });
      return;
    }
    const message = userErrorText(error);
    const retryable = isRetryableLaunchJobError(error);
    await failLaunchJob(job.id, message, config.LAUNCH_RETRY_DELAY_MS, retryable ? config.LAUNCH_JOB_MAX_ATTEMPTS : 0);
    logError("launch_job_failed", error, { jobId: job.id, proposalId: job.proposalId, mode: job.mode, retryable });
    await bot.telegram
      .sendMessage(
        job.chatId,
        formatError(
          retryable
            ? `Launch job #${job.id} failed and will retry if attempts remain:\n${message}`
            : `Launch job #${job.id} failed and will not retry automatically:\n${message}`
        ),
        telegramReplyOptions
      )
      .catch((sendError) => logError("launch_failure_message_failed", sendError, { jobId: job.id }));
  } finally {
    activeLaunches.delete(lockKey);
  }
}

/**
 * Records a launch that went through. The database can be briefly unreachable when the bot is busy, so each write is
 * tried a few times. If one still fails, the job stays "running" until failStaleLaunchJobs marks it interrupted: never
 * queued again, so the coin isn't launched twice.
 */
async function recordLaunch(
  job: { id: number; proposalId: number; mode: LaunchMode; chatId: string; actorId?: number },
  proposal: Proposal,
  result: LaunchResult,
  attemptId: number,
  payerAddress: string | undefined
): Promise<void> {
  const steps: [string, () => Promise<unknown>][] = [
    ["attempt", () => finishLaunchAttempt(attemptId, { status: "success", signature: result.signature, mint: result.mint })],
    ["proposal", () => (result.dryRun ? Promise.resolve() : markLaunched(proposal.id, result.signature))],
    ["job", () => completeLaunchJob(job.id, result.signature, result.mint)],
    [
      "audit",
      () =>
        createAuditLog({
          action: `launch_job_${job.mode}_success`,
          actorId: job.actorId,
          chatId: job.chatId,
          proposalId: job.proposalId,
          details: { jobId: job.id, signature: result.signature, mint: result.mint, payerAddress }
        })
    ]
  ];
  for (const [step, write] of steps) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await write();
        break;
      } catch (error) {
        if (attempt >= 4) {
          logError("launch_record_failed", error, { step, jobId: job.id, proposalId: job.proposalId, signature: result.signature, mint: result.mint });
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
  }
}

async function runQueuedLaunch(
  proposal: Proposal,
  mode: LaunchMode,
  chatId: string,
  actorId?: number
): Promise<LaunchResult> {
  if (config.DRY_RUN) {
    return {
      launchpad: proposal.launchpad,
      dryRun: true,
      message: `Dry run only. Would launch ${proposal.name} ($${proposal.symbol}) with ${mode} mode.${await customCaDryRunNote(
        proposal
      )}`
    };
  }

  if (mode === "api") return launchProposal(proposal);

  if (mode === "group") {
    const robinhoodWallet = isEvmLaunchpad(proposal.launchpad) ? await getOrCreateRobinhoodWallet("group", chatId) : undefined;
    const wallet = isEvmLaunchpad(proposal.launchpad) ? undefined : await getPumpPortalApiKey("group", chatId);
    const exportedWallet =
      proposal.launchpad === "pumpfun" || proposal.launchpad === "bonk" || proposal.launchpad === "bags"
        ? await exportPumpPortalWallet("group", chatId)
        : undefined;
    let result =
      isEvmLaunchpad(proposal.launchpad)
        ? await launchOnEvm(
            proposal,
            (await getRobinhoodWalletSecret("group", chatId)).privateKey,
            robinhoodWallet?.address
          )
        : proposal.launchpad === "bags"
        ? await launchWithBags(proposal, exportedWallet?.secretKey ?? "")
        : proposal.launchpad === "bonk"
        ? await launchWithPumpPortalApiKey(proposal, wallet!.apiKey)
        : await launchWithPumpFunSdk(proposal, exportedWallet?.secretKey ?? "", wallet!.address);
    if (!result.dryRun && proposal.launchpad === "bonk" && exportedWallet) {
      const platformFee: PlatformFeeResult = await sendPlatformFeeIfEnabled(exportedWallet.secretKey, wallet!.address, customCaFeeSol(proposal)).catch(
        (error): PlatformFeeResult => ({
          error: error instanceof Error ? error.message : String(error)
        })
      );
      result = {
        ...result,
        platformFeeSignature: platformFee.signature,
        platformFeeUrl: platformFee.url,
        platformFeeError: platformFee.error
      };
    }
    return result;
  }

  if (!actorId) throw new Error("Personal launch job is missing actor id.");
  if (isEvmLaunchpad(proposal.launchpad)) {
    const wallet = await getOrCreateRobinhoodWallet("user", String(actorId));
    return launchOnEvm(
      proposal,
      (await getRobinhoodWalletSecret("user", String(actorId))).privateKey,
      wallet.address
    );
  }
  const wallet = await getOrCreateWallet("user", String(actorId));
  return launchWithPumpFunSdk(
    proposal,
    (await exportWalletSecretBase58("user", String(actorId))).secretKey,
    wallet.address
  );
}

function isRetryableLaunchJobError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/submitted|signature|solscan|not confirmed|confirmed later|on-chain|already landed/i.test(message)) return false;
  if (/insufficient|needs more SOL|daily launch limit|MAX_DEV_BUY|missing|invalid|rejected|not found|expected approved/i.test(message)) {
    return false;
  }
  return isTransientNetworkError(error) || /fetch failed|timeout|ECONNRESET|429|500|502|503|504/i.test(message);
}

async function assertGroupLaunchReady(proposal: Proposal, groupId: string, walletAddress: string): Promise<void> {
  const problems: string[] = [];
  if (isEvmLaunchpad(proposal.launchpad)) {
    await assertEvmLaunchReady(proposal, walletAddress, "group");
    return;
  }

  const devBuySol = proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL;
  const priorityFeeSol = priorityFeeForLaunchpad(proposal.launchpad);
  const platformFeeSol = platformFeeForProposal(proposal);
  const requiredSol = devBuySol + priorityFeeSol + platformFeeSol + config.LOCAL_LAUNCH_MIN_SOL_BUFFER;

  if (config.MAX_DEV_BUY_SOL > 0 && devBuySol > config.MAX_DEV_BUY_SOL) {
    problems.push(`dev buy ${devBuySol} SOL exceeds MAX_DEV_BUY_SOL ${config.MAX_DEV_BUY_SOL} SOL`);
  }
  const groupLaunchesToday = config.GROUP_DAILY_LAUNCH_LIMIT > 0 ? await countSuccessfulLaunchesSince("chat", groupId, dayAgoIso()) : 0;
  if (config.GROUP_DAILY_LAUNCH_LIMIT > 0 && groupLaunchesToday >= config.GROUP_DAILY_LAUNCH_LIMIT) {
    problems.push(`group daily launch limit reached (${groupLaunchesToday}/${config.GROUP_DAILY_LAUNCH_LIMIT})`);
  }
  if (!proposal.image) problems.push("proposal has no image");
  if (platformFeeSol > 0 && !config.PLATFORM_TREASURY_WALLET) problems.push("PLATFORM_TREASURY_WALLET is missing");
  if (platformFeeSol > 0 && config.PLATFORM_TREASURY_WALLET && !isValidSolanaAddress(config.PLATFORM_TREASURY_WALLET)) {
    problems.push("PLATFORM_TREASURY_WALLET is not a valid Solana wallet address");
  }
  if (proposal.launchpad === "bags" && !config.BAGS_API_KEY) problems.push("BAGS_API_KEY is missing");
  if (proposal.launchpad === "bags" && config.BAGS_MINT_SUFFIX.trim()) {
    problems.push("Bags vanity suffix is not supported by the current Bags SDK launch flow; set BAGS_MINT_SUFFIX=");
  }
  if (proposal.launchpad === "pumpfun" && !config.PINATA_JWT) problems.push("PINATA_JWT is missing");
  const mintProblem = await mintReadinessProblem(proposal);
  if (mintProblem) problems.push(mintProblem);

  if (proposal.launchpad === "bonk") {
    try {
      await exportPumpPortalWallet("group", groupId);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : "group wallet export failed");
    }
  }

  try {
    const balance = await getSolBalance(walletAddress);
    if (balance < requiredSol) {
      problems.push(
        `group wallet has ${balance.toFixed(6)} SOL; needs at least ${requiredSol.toFixed(6)} SOL for dev buy, platform fee, fees, and rent`
      );
    }
  } catch (error) {
    console.warn(
      `[preflight:${proposal.id}] could not read group wallet balance from RPC: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  if (proposal.image) {
    try {
      await testLaunchImageFetch(proposal);
    } catch (error) {
      if (isTransientNetworkError(error)) {
        console.warn(
          `[preflight:${proposal.id}] image fetch check skipped due network timeout: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      } else {
        problems.push(`image is not launch-ready: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`Launch preflight failed:\n- ${problems.join("\n- ")}`);
  }
}

async function assertPersonalLaunchReady(proposal: Proposal, walletAddress: string): Promise<void> {
  const problems: string[] = [];
  if (isEvmLaunchpad(proposal.launchpad)) {
    await assertEvmLaunchReady(proposal, walletAddress, "personal");
    return;
  }

  const devBuySol = proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL;
  const priorityFeeSol = priorityFeeForLaunchpad(proposal.launchpad);
  const platformFeeSol = platformFeeForProposal(proposal);
  const requiredSol = devBuySol + priorityFeeSol + platformFeeSol + config.LOCAL_LAUNCH_MIN_SOL_BUFFER;

  if (config.MAX_DEV_BUY_SOL > 0 && devBuySol > config.MAX_DEV_BUY_SOL) {
    problems.push(`dev buy ${devBuySol} SOL exceeds MAX_DEV_BUY_SOL ${config.MAX_DEV_BUY_SOL} SOL`);
  }
  const personalLaunchesToday =
    config.USER_DAILY_LAUNCH_LIMIT > 0 ? await countSuccessfulLaunchesSince("actor", proposal.createdBy, dayAgoIso()) : 0;
  if (config.USER_DAILY_LAUNCH_LIMIT > 0 && personalLaunchesToday >= config.USER_DAILY_LAUNCH_LIMIT) {
    problems.push(`personal daily launch limit reached (${personalLaunchesToday}/${config.USER_DAILY_LAUNCH_LIMIT})`);
  }
  if (proposal.launchpad !== "pumpfun") problems.push("personal launch currently supports Pump.fun only");
  if (!proposal.image) problems.push("proposal has no image");
  if (platformFeeSol > 0 && !config.PLATFORM_TREASURY_WALLET) problems.push("PLATFORM_TREASURY_WALLET is missing");
  if (platformFeeSol > 0 && config.PLATFORM_TREASURY_WALLET && !isValidSolanaAddress(config.PLATFORM_TREASURY_WALLET)) {
    problems.push("PLATFORM_TREASURY_WALLET is not a valid Solana wallet address");
  }
  if (!config.PINATA_JWT) problems.push("PINATA_JWT is missing");
  const mintProblem = await mintReadinessProblem(proposal);
  if (mintProblem) problems.push(mintProblem);

  try {
    const balance = await getSolBalance(walletAddress);
    if (balance < requiredSol) {
      problems.push(
        `personal wallet has ${balance.toFixed(6)} SOL; needs at least ${requiredSol.toFixed(6)} SOL for dev buy, platform fee, fees, and rent`
      );
    }
  } catch (error) {
    console.warn(
      `[preflight:${proposal.id}] could not read personal wallet balance from RPC: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  if (proposal.image) {
    try {
      await testLaunchImageFetch(proposal);
    } catch (error) {
      if (isTransientNetworkError(error)) {
        console.warn(
          `[preflight:${proposal.id}] image fetch check skipped due network timeout: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      } else {
        problems.push(`image is not launch-ready: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`Personal launch preflight failed:\n- ${problems.join("\n- ")}`);
  }
}

// A Robinhood launch uses ~1.7M gas, about 0.00004 ETH at recent prices; this covers spikes and the fee transfer.
const ROBINHOOD_GAS_BUFFER_ETH = 0.001;
// Only used when the live launch fee can't be read: covers Bags' documented 0.02 ETH default plus gas, and far
// more than Pons' 0.0005 ETH.
const ROBINHOOD_FALLBACK_FEE_AND_GAS_ETH = 0.025;

/** What a Robinhood launch needs in the wallet: the launchpad's live fee, the initial buy, the platform fee and gas. */
async function robinhoodLaunchCost(
  proposal: Proposal
): Promise<{ launchFeeEth?: number; devBuyEth: number; platformFeeEth: number; minimumEth: number }> {
  const devBuyEth = proposal.devBuyEth ?? config.DEFAULT_DEV_BUY_ETH;
  const platformFeeEth = config.ROBINHOOD_PLATFORM_FEE_ETH > 0 ? config.ROBINHOOD_PLATFORM_FEE_ETH : 0;
  const launchFeeEth = await readRobinhoodLaunchFeeEth().catch((error: unknown) => {
    console.warn(
      `[preflight:${proposal.id}] could not read the ${robinhoodLaunchpadName()} launch fee: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return undefined;
  });
  const feeAndGasEth = launchFeeEth === undefined ? ROBINHOOD_FALLBACK_FEE_AND_GAS_ETH : launchFeeEth + ROBINHOOD_GAS_BUFFER_ETH;
  return { launchFeeEth, devBuyEth, platformFeeEth, minimumEth: devBuyEth + platformFeeEth + feeAndGasEth };
}

/** Preflight for launches from the EVM wallets: Robinhood Chain (Pons/Bags) or Elysium (Elysium Pairs). */
async function assertEvmLaunchReady(proposal: Proposal, walletAddress: string, mode: "group" | "personal"): Promise<void> {
  if (proposal.launchpad === "elysium") return assertElysiumLaunchReady(proposal, walletAddress, mode);
  return assertRobinhoodLaunchReady(proposal, walletAddress, mode);
}

async function assertElysiumLaunchReady(proposal: Proposal, walletAddress: string, mode: "group" | "personal"): Promise<void> {
  const problems: string[] = [];
  if (!proposal.image) problems.push("proposal has no image");
  if (!config.PINATA_JWT) problems.push("PINATA_JWT is missing");
  for (const problem of await elysiumLaunchProblems(proposal, walletAddress)) problems.push(`${mode} wallet: ${problem}`);
  if (proposal.image) {
    try {
      await testLaunchImageFetch(proposal);
    } catch (error) {
      if (isTransientNetworkError(error)) {
        console.warn(`[preflight:${proposal.id}] image fetch check skipped due network timeout: ${error instanceof Error ? error.message : String(error)}`);
      } else {
        problems.push(`image is not launch-ready: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (problems.length > 0) throw new Error(`Elysium launch preflight failed:\n- ${problems.join("\n- ")}`);
}

async function assertRobinhoodLaunchReady(proposal: Proposal, walletAddress: string, mode: "group" | "personal"): Promise<void> {
  const problems: string[] = [];
  const { platformFeeEth, minimumEth: estimatedMinimum } = await robinhoodLaunchCost(proposal);

  if (!proposal.image) problems.push("proposal has no image");
  if (!config.PINATA_JWT) problems.push("PINATA_JWT is missing");
  if (!isValidEvmAddress(walletAddress)) problems.push(`${mode} Robinhood wallet is not a valid EVM address`);
  if (platformFeeEth > 0 && !config.ROBINHOOD_PLATFORM_TREASURY_WALLET) {
    problems.push("ROBINHOOD_PLATFORM_TREASURY_WALLET is missing");
  }
  if (
    platformFeeEth > 0 &&
    config.ROBINHOOD_PLATFORM_TREASURY_WALLET &&
    !isValidEvmAddress(config.ROBINHOOD_PLATFORM_TREASURY_WALLET)
  ) {
    problems.push("ROBINHOOD_PLATFORM_TREASURY_WALLET is not a valid EVM address");
  }

  try {
    const balance = await getEthBalance(walletAddress);
    if (balance < estimatedMinimum) {
      problems.push(
        `${mode} Robinhood wallet has ${balance.toFixed(6)} ETH; needs roughly ${estimatedMinimum.toFixed(
          6
        )} ETH for creation fee, dev buy, platform fee, and gas`
      );
    }
  } catch (error) {
    console.warn(
      `[preflight:${proposal.id}] could not read Robinhood wallet balance from RPC: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  if (proposal.image) {
    try {
      await testLaunchImageFetch(proposal);
    } catch (error) {
      if (isTransientNetworkError(error)) {
        console.warn(
          `[preflight:${proposal.id}] image fetch check skipped due network timeout: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      } else {
        problems.push(`image is not launch-ready: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`Robinhood launch preflight failed:\n- ${problems.join("\n- ")}`);
  }
}

async function assertApiLaunchReady(proposal: Proposal): Promise<void> {
  const problems: string[] = [];
  const devBuySol = proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL;
  const platformFeeSol = platformFeeForProposal(proposal);

  if (config.MAX_DEV_BUY_SOL > 0 && devBuySol > config.MAX_DEV_BUY_SOL) {
    problems.push(`dev buy ${devBuySol} SOL exceeds MAX_DEV_BUY_SOL ${config.MAX_DEV_BUY_SOL} SOL`);
  }
  if (proposal.launchpad === "bags") {
    problems.push("Bags launches should use Launch Group so the encrypted group wallet signs the launch");
  }
  if (proposal.launchpad === "pumpfun" && !config.PUMPFUN_SIGNER_PRIVATE_KEY) {
    problems.push("PUMPFUN_SIGNER_PRIVATE_KEY is missing");
  }
  if (proposal.launchpad === "bonk" && !config.PUMPPORTAL_API_KEY) problems.push("PUMPPORTAL_API_KEY is missing");
  if (proposal.launchpad === "bonk" && platformFeeSol > 0) {
    problems.push("per-launch platform and custom CA fees require group-wallet launch for Bonk");
  }
  if (platformFeeSol > 0 && !config.PLATFORM_TREASURY_WALLET) problems.push("PLATFORM_TREASURY_WALLET is missing");
  if (platformFeeSol > 0 && config.PLATFORM_TREASURY_WALLET && !isValidSolanaAddress(config.PLATFORM_TREASURY_WALLET)) {
    problems.push("PLATFORM_TREASURY_WALLET is not a valid Solana wallet address");
  }
  if (proposal.launchpad === "pumpfun" && !config.PINATA_JWT) problems.push("PINATA_JWT is missing");
  if (!proposal.image) problems.push("proposal has no image");
  const mintProblem = await mintReadinessProblem(proposal);
  if (mintProblem) problems.push(mintProblem);

  if (proposal.image) {
    try {
      await testLaunchImageFetch(proposal);
    } catch (error) {
      if (isTransientNetworkError(error)) {
        console.warn(
          `[preflight:${proposal.id}] image fetch check skipped due network timeout: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      } else {
        problems.push(`image is not launch-ready: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`Launch preflight failed:\n- ${problems.join("\n- ")}`);
  }
}

function mintSuffixForLaunchpad(launchpad: Launchpad): string {
  if (launchpad === "pumpfun") return config.PUMP_MINT_SUFFIX;
  if (launchpad === "bonk") return config.BONK_MINT_SUFFIX;
  return "";
}

function priorityFeeForLaunchpad(launchpad: Launchpad): number {
  if (launchpad === "bonk") return Math.max(config.DEFAULT_PRIORITY_FEE_SOL, 0.0005);
  return config.DEFAULT_PRIORITY_FEE_SOL;
}

/** Everything sent to the treasury after a successful launch: the platform fee plus any custom CA fee. */
function platformFeeForProposal(proposal: Proposal): number {
  return (config.PLATFORM_FEE_SOL > 0 ? config.PLATFORM_FEE_SOL : 0) + customCaFeeSol(proposal);
}

async function mintReadinessProblem(proposal: Proposal): Promise<string | undefined> {
  const customCa = customCaRequest(proposal);
  if (customCa) {
    const order = await getCustomCaOrder(proposal.id);
    // A reservation left by a crashed launch is reclaimed at launch time, so let the launch decide.
    if (order?.status === "ready" || order?.status === "reserved") return undefined;
    return `custom CA (${describeCustomCa(customCa)}) is ${customCaStatusLabel(order)}`;
  }

  const suffix = mintSuffixForLaunchpad(proposal.launchpad);
  if (suffix && (await countAvailableVanityMints(suffix)) < 1) {
    return `no ${proposal.launchpad} vanity mints available for suffix "${suffix}"`;
  }
  return undefined;
}

function customCaRequest(proposal: Proposal): CustomCaRequest | undefined {
  if (!proposal.customCaPattern) return undefined;
  return { position: proposal.customCaPosition ?? "end", pattern: proposal.customCaPattern };
}

function customCaStatusLabel(order: CustomCaOrder | undefined): string {
  if (!order) return "not ordered";
  if (order.status === "pending") return "still being generated";
  if (order.status === "reserved") return "in use by a launch";
  if (order.status === "used") return "already used";
  return order.status;
}

async function customCaDryRunNote(proposal: Proposal): Promise<string> {
  const customCa = customCaRequest(proposal);
  if (!customCa) return "";
  const order = await getCustomCaOrder(proposal.id);
  return ` Custom CA (${describeCustomCa(customCa)}): ${customCaStatusLabel(order)}.`;
}

async function cancelCustomCaIfRejected(proposal: Proposal): Promise<void> {
  if (proposal.status !== "rejected" || !proposal.customCaPattern) return;
  pendingCustomCaOrders.delete(proposal.id);
  await cancelCustomCaOrder(proposal.id);
}

/** Called by the grinder API with a keypair it found. Verifies it before storing it encrypted. */
async function storeCustomCaResult(proposalId: number, address: string, secretKeyBase58: string): Promise<GrinderSubmitResult> {
  const order = pendingCustomCaOrders.get(proposalId);
  if (!order) return { ok: false, status: 404, error: `no pending custom CA order for #${proposalId}` };

  const problem = customCaKeypairProblem(order, address, secretKeyBase58);
  if (problem) return { ok: false, status: 400, error: problem };

  const stored = await fulfillCustomCaOrder(proposalId, address, encryptMintSecret(secretKeyBase58));
  pendingCustomCaOrders.delete(proposalId);
  if (!stored) return { ok: false, status: 409, error: `custom CA order for #${proposalId} is no longer pending` };

  logInfo("custom_ca_ready", { proposalId, position: order.position, pattern: order.pattern });
  await bot.telegram
    .sendMessage(
      stored.chatId,
      `&#9989; <b>Custom CA ready for #${proposalId}</b>\nIt will ${escapeHtml(describeCustomCa(order))}. ` +
        "The full address stays hidden until launch.",
      telegramReplyOptions
    )
    .catch((error) => logError("custom_ca_ready_notify_failed", error, { proposalId }));
  return { ok: true };
}

/** Adds orders from the database that this process does not know about yet. */
async function loadPendingCustomCaOrders(): Promise<void> {
  for (const order of await listPendingCustomCaOrders()) {
    if (!pendingCustomCaOrders.has(order.proposalId)) pendingCustomCaOrders.set(order.proposalId, order);
  }
}

function dayAgoIso(): string {
  return new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
}

function isValidSolanaAddress(address: string): boolean {
  try {
    new PublicKey(address);
    return true;
  } catch {
    return false;
  }
}

function isValidEvmAddress(address: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(address.trim());
}

function parseOnOff(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (["on", "yes", "true", "1", "enable", "enabled"].includes(normalized)) return true;
  if (["off", "no", "false", "0", "disable", "disabled"].includes(normalized)) return false;
  throw new Error("Use on or off.");
}

function assertSolanaAddress(value: string, label: string): void {
  const normalized = value.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(normalized)) {
    throw new Error(`Send a valid ${label}.`);
  }
}

function feeSplitFromPercent(wallet: string | undefined, percent: number): string {
  if (!wallet) throw new Error("Send the fee recipient wallet first.");
  if (!Number.isFinite(percent) || percent <= 0 || percent >= 100) {
    throw new Error("Fee percent must be greater than 0 and less than 100.");
  }
  const recipientBps = Math.round(percent * 100);
  const creatorBps = 10000 - recipientBps;
  const split = normalizeFeeShareSetting(`${wallet}:${recipientBps},creator:${creatorBps}`);
  if (!split) throw new Error("Custom fee split could not be created.");
  return split;
}

function normalizeFeeShareSetting(value: string): string | undefined {
  const normalized = value.trim();
  const lower = normalized.toLowerCase();
  if (lower === "none" || lower === "off" || lower === "no") return undefined;
  if (lower === "creator" || lower === "creator:10000") return "creator:10000";

  const total = normalized.split(",").reduce((sum, part) => {
    const [wallet, rawShareText] = part.split(":");
    if (wallet.trim().toLowerCase() !== "creator" && !isValidSolanaAddress(wallet.trim())) {
      throw new Error("Custom fees must use real Solana wallet addresses, or creator.");
    }
    const rawShare = Number(rawShareText?.replace("%", ""));
    if (!Number.isFinite(rawShare) || rawShare <= 0) throw new Error("Custom fees must be wallet:percent pairs.");
    const bps = rawShare <= 100 ? Math.round(rawShare * 100) : rawShare;
    if (!Number.isInteger(bps) || bps <= 0) throw new Error("Custom fees must be wallet:percent pairs.");
    return sum + bps;
  }, 0);
  if (total !== 10000) throw new Error(`Fee share bps must total 10000. Current total: ${total}.`);
  return normalized
    .split(",")
    .map((part) => {
      const [wallet, rawShareText] = part.split(":");
      const rawShare = Number(rawShareText?.replace("%", ""));
      const bps = rawShare <= 100 ? Math.round(rawShare * 100) : rawShare;
      return `${wallet.trim()}:${bps}`;
    })
    .join(",");
}

async function canEditProposalSettings(ctx: Context, proposal: Proposal): Promise<boolean> {
  return canEditIdeaSettings(await actorFrom(ctx), proposal);
}

/** The database only changes settings on ideas that haven't launched or been rejected. */
function settingsLocked(proposal: Proposal): string | undefined {
  if (proposal.status === "launched") return `Proposal #${proposal.id} has already launched, so its settings can't change.`;
  if (proposal.status === "rejected") return `Proposal #${proposal.id} was rejected, so its settings can't change.`;
  return undefined;
}

function feeSettingsMessage(proposal: Proposal, withButtons = false): string {
  const fees = feeShareLabel(proposal);

  return [
    `<b>Fee Settings #${proposal.id}</b>`,
    "",
    `<b>${escapeHtml(proposal.name)}</b> | <code>$${escapeHtml(proposal.symbol)}</code>`,
    `Launchpad: <b>${proposal.launchpad === "pumpfun" ? "Pump.fun" : proposal.launchpad}</b>`,
    `&#127873; Cashback: <b>${proposal.pumpfunCashback ? "On" : "Off"}</b>`,
    `&#129309; Fee Share: <b>${escapeHtml(fees)}</b>`,
    "",
    withButtons
      ? "Use the buttons below to change launch fee settings."
      : `Change them with <code>/cashback ${proposal.id} on|off</code>, <code>/setfees ${proposal.id}</code> or the Fees button on the idea's card.`,
    "Fee sharing can lock Pump.fun reward distribution once configured."
  ].join("\n");
}

function isTransientNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|aborted|ECONNRESET|ENOTFOUND|fetch failed|Connect Timeout/i.test(message);
}

async function withLaunchLock(ctx: Context, key: string, run: () => Promise<void>): Promise<void> {
  if (activeLaunches.has(key)) {
    await ctx.reply("A launch for this proposal is already running. Please wait.");
    return;
  }

  activeLaunches.add(key);
  try {
    await run();
  } catch (error) {
    await ctx.reply(formatError(error), telegramReplyOptions);
  } finally {
    activeLaunches.delete(key);
  }
}

function runLaunchInBackground(ctx: Context, run: () => Promise<void>): void {
  void run().catch((error) => {
    logError("background_launch_failed", error, { chatId: ctx.chat?.id, fromId: ctx.from?.id });
    void ctx.reply(formatError(error), telegramReplyOptions);
  });
}

async function assertApprovalImageValid(proposal: Proposal): Promise<void> {
  if (!proposal.image) {
    throw new Error("Proposal image is required before approval.");
  }

  const result = await testLaunchImageFetch(proposal);
  console.log(`[approval:${proposal.id}] image validation OK: ${result}`);
}

function validateTelegramPhotoMeta(photo: { width: number; height: number; file_size?: number }): string | undefined {
  if (photo.file_size && photo.file_size > config.MAX_IMAGE_BYTES) {
    return `Image is too large. Max ${config.MAX_IMAGE_BYTES.toLocaleString()} bytes.`;
  }

  const minDimension = Math.min(photo.width, photo.height);
  const maxDimension = Math.max(photo.width, photo.height);
  if (minDimension < config.MIN_IMAGE_DIMENSION) {
    return `Image is too small. Minimum dimension is ${config.MIN_IMAGE_DIMENSION}px.`;
  }
  if (maxDimension > config.MAX_IMAGE_DIMENSION) {
    return `Image is too large. Maximum dimension is ${config.MAX_IMAGE_DIMENSION}px.`;
  }
  if (config.REQUIRE_SQUARE_IMAGE && photo.width !== photo.height) {
    return `Image must be square. Got ${photo.width}x${photo.height}.`;
  }

  return undefined;
}

async function validateAndApproveFromButton(ctx: Context, id: number, adminId: number): Promise<void> {
  const pendingProposal = await getProposal(id);
  if (!pendingProposal) {
    await ctx.reply(`Proposal #${id} not found.`);
    return;
  }

  if (!pendingProposal.image) {
    await ctx.reply(
      `&#9888; <b>Cannot approve proposal #${id}</b>\n\nProposal image is required before approval.`,
      telegramReplyOptions
    );
    return;
  }

  await assertApprovalImageValid(pendingProposal);
  const { proposal, approved } = await approveProposal(id, adminId);
  if (!proposal) {
    await ctx.reply(`Proposal #${id} not found.`);
    return;
  }
  if (!approved) {
    await ctx.reply(alreadyDecided(proposal));
    return;
  }
  audit(ctx, "proposal_approved", id, { launchpad: proposal.launchpad, devBuySol: proposal.devBuySol ?? config.DEFAULT_DEV_BUY_SOL });

  await replyProposalCard(ctx, proposal, "Approved");
}

/** For an approval that found the idea no longer pending. */
function alreadyDecided(proposal: Proposal): string {
  if (proposal.status === "approved") return `Proposal #${proposal.id} is already approved.`;
  if (proposal.status === "launched") return `Proposal #${proposal.id} has already launched.`;
  return `Proposal #${proposal.id} was rejected, so it can't be approved. Submit it again with /idea.`;
}

function parseIdArg(text: string): number | undefined {
  const [, idText] = text.split(/\s+/, 2);
  const id = Number(idText);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

function shouldStartWizard(text: string): boolean {
  if (text.includes("\n")) return false;
  const parts = text.trim().split(/\s+/);
  return parts[0].startsWith("/idea");
}

function assertLaunchpadOn(launchpad: Launchpad | undefined): void {
  if (launchpad === "elysium" && !elysiumEnabled()) throw new Error("Elysium launches are off on this bot right now.");
}

function parseIdeaCommandShortcut(text: string): Partial<CoinIdeaInput> {
  const [, rawLaunchpad, ...rest] = text.trim().split(/\s+/);
  const data: Partial<CoinIdeaInput> = {};

  const launchpad = rawLaunchpad?.toLowerCase();
  if (launchpad === "pumpfun" || launchpad === "bonk" || launchpad === "bags" || launchpad === "robinhood" || launchpad === "elysium") {
    data.launchpad = launchpad;
  }
  assertLaunchpadOn(data.launchpad);

  // The same checks as the wizard's own name and ticker steps: a draft can't change them later.
  if (rest.length >= 2) {
    const symbol = rest.at(-1)!.replace(/^\$/, "").toUpperCase();
    const name = rest.slice(0, -1).join(" ");
    if (name.length < 2 || name.length > 32) throw new Error("Name must be 2-32 characters.");
    if (!/^[A-Z0-9]{2,10}$/.test(symbol)) throw new Error("Ticker must be 2-10 letters or numbers.");
    data.symbol = symbol;
    data.name = name;
  }

  return data;
}

async function startWizard(ctx: Context, data: Partial<CoinIdeaInput> = {}): Promise<void> {
  const key = draftKey(ctx);
  if (!key) {
    await ctx.reply("I could not identify this chat/user.");
    return;
  }

  const draft: Draft = {
    data,
    step: "launchpad",
    messageIds: new Set(),
    inGroup: ctx.chat?.type === "group" || ctx.chat?.type === "supergroup"
  };
  drafts.set(key, draft);
  await advanceWizard(ctx, draft);
}

async function applyWizardText(ctx: Context, draft: Draft, value: string): Promise<void> {
  if (draft.step === "name") {
    if (value.length < 2 || value.length > 32) throw new Error("Name must be 2-32 characters.");
    draft.data.name = value;
  } else if (draft.step === "symbol") {
    const symbol = value.replace(/^\$/, "").toUpperCase();
    if (!/^[A-Z0-9]{2,10}$/.test(symbol)) {
      throw new Error("Ticker must be 2-10 letters or numbers.");
    }
    draft.data.symbol = symbol;
  } else if (draft.step === "description") {
    if (value.length < 10 || value.length > 500) {
      throw new Error("Description must be 10-500 characters.");
    }
    draft.data.description = value;
  } else if (draft.step === "website") {
    assertUrl(value, "website");
    draft.data.website = value;
  } else if (draft.step === "telegram") {
    assertUrl(value, "Telegram link");
    draft.data.telegram = value;
  } else if (draft.step === "twitter") {
    assertUrl(value, "Twitter/X link");
    draft.data.twitter = value;
  } else if (draft.step === "image") {
    assertUrl(value, "image link");
    draft.data.image = value;
  } else if (draft.step === "devBuy") {
    const amount = parseInitialBuy(value, draft.data.launchpad);
    if (isEvmLaunchpad(draft.data.launchpad)) draft.data.devBuyEth = amount;
    else draft.data.devBuySol = amount;
  } else if (draft.step === "pair") {
    const pair = value.trim();
    if (!/^(w?hype|usdc|0x[0-9a-fA-F]{40})$/i.test(pair)) throw new Error("Send HYPE, USDC or a token address (0x...).");
    draft.data.pairAsset = /^0x/i.test(pair) ? pair : pair.toUpperCase();
  } else if (draft.step === "rewards") {
    const percent = Number(value.replace("%", "").trim());
    if (![0, 1, 3].includes(percent)) throw new Error("Holder rewards must be 0%, 1% or 3%.");
    draft.data.holderRewardBps = percent * 100;
  } else if (draft.step === "feeShares") {
    draft.data.pumpfunFeeShares = normalizeFeeShareSetting(value);
  } else if (draft.step === "feeShareWallet") {
    assertSolanaAddress(value, "fee recipient wallet");
    draft.customFeeWallet = value.trim();
  } else if (draft.step === "feeSharePercent") {
    const percent = Number(value.replace("%", ""));
    draft.data.pumpfunFeeShares = feeSplitFromPercent(draft.customFeeWallet, percent);
  } else if (draft.step === "customCaText") {
    const position = draft.customCaPosition ?? "end";
    let quote: ReturnType<typeof quoteCustomCa>;
    try {
      quote = quoteCustomCa({ position, pattern: normalizeCustomCaPattern(position, value) }, customCaPricing);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}\n\nReply to my question above with different text, or send /skip for a normal CA.`);
    }
    draft.data.customCaPosition = quote.position;
    draft.data.customCaPattern = quote.pattern;
    draft.data.customCaFeeSol = quote.feeSol;
  }

  await advanceWizard(ctx, draft);
}

/** A wizard initial-buy amount. EVM launches may skip the buy with 0; Solana launches need a positive amount. */
function parseInitialBuy(value: string, launchpad: Launchpad | undefined): number {
  const amount = Number(value.trim());
  if (isEvmLaunchpad(launchpad)) {
    if (value.trim() === "" || !Number.isFinite(amount) || amount < 0 || amount > 50) {
      throw new Error(`Send a valid ${evmNativeSymbol(launchpad)} amount, like 0.01, or 0 for no initial buy.`);
    }
    return amount;
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > 5) throw new Error("Send a valid SOL amount, like 0.01.");
  return amount;
}

function assertUrl(value: string, label: string): void {
  let protocol = "";
  try {
    protocol = new URL(value).protocol;
  } catch {
    // Handled below.
  }
  if (protocol !== "https:" && protocol !== "http:") {
    throw new Error(`Send a valid ${label}, including https://, or tap Skip.`);
  }
}

async function advanceWizard(ctx: Context, draft: Draft, edit = false): Promise<void> {
  const previousPromptMessageId = draft.promptMessageId;
  const previousStep = draft.step;
  draft.step = nextDraftStep(draft);

  try {
    const question =
      draft.step === "preview"
        ? { text: wizardPreviewMessage(validateIdea(draft.data)), keyboard: wizardPreviewKeyboard(), forceReply: false }
        : wizardQuestion(draft.step, draft);
    // A question without buttons is sent as a new message, so the answered one goes instead of keeping live buttons.
    const editInPlace = edit && question.keyboard !== undefined;
    if (!editInPlace) await safeDeleteMessage(ctx, previousPromptMessageId, "previous wizard prompt");
    draft.promptMessageId = await sendWizardMessage(ctx, question.text, question.keyboard, question.forceReply, editInPlace);
    if (draft.promptMessageId !== undefined) draft.messageIds.add(draft.promptMessageId);
  } catch (error) {
    // The next question never arrived, so the last one's buttons have to keep working.
    draft.step = previousStep;
    throw error;
  }
}

function nextDraftStep(draft: Draft): DraftStep {
  if (draft.forcedStep) {
    const step = draft.forcedStep;
    draft.forcedStep = undefined;
    return step;
  }

  if (!draft.data.launchpad) return "launchpad";
  if (!draft.data.name) return "name";
  if (!draft.data.symbol) return "symbol";
  if (!draft.data.description) return "description";
  if (draft.step === "description") return "website";
  if (draft.step === "website") return "telegram";
  if (draft.step === "telegram") return "twitter";
  if (draft.step === "twitter") return "image";
  if (draft.step === "image") return "devBuy";
  if (draft.step === "devBuy") {
    if (draft.data.launchpad === "elysium") return "pair";
    return draft.data.launchpad === "pumpfun" ? "cashback" : customCaStepOrPreview(draft);
  }
  if (draft.step === "pair") return "rewards";
  if (draft.step === "rewards") return "preview";
  if (draft.step === "cashback") return "feeShares";
  if (draft.step === "feeShares") return customCaStepOrPreview(draft);
  if (draft.step === "feeShareWallet") return "feeSharePercent";
  if (draft.step === "feeSharePercent") return customCaStepOrPreview(draft);
  if (draft.step === "customCa" || draft.step === "customCaText") return "preview";
  return draft.step;
}

/** Prices, waits and rules, shown by /customca and at the top of the wizard's Custom CA step. */
function customCaInfoMessage(): string {
  const prices = [...customCaPricing.feesByLength.entries()]
    .sort(([a], [b]) => a - b)
    .map(
      ([length, fee]) =>
        `• ${length} characters: <b>${fee} SOL</b>, usually ready in ${typicalSearchTime(length, customCaPricing.keysPerSecond)}`
    );

  return [
    "Make your token's CA start or end with your own text, like <code>…pepe</code> or <code>…doge</code>.",
    "",
    ...prices,
    "",
    "<b>Good to know</b>",
    "• <b>Ends with…</b> works for any text.",
    `• <b>Starts with…</b> is only fast when your text begins with <b>${FAST_FIRST_CHARACTERS_LABEL}</b>.`,
    ...customCaTextRules(),
    "• The fee is paid from the launch wallet only after a successful launch. A normal CA is free.",
    "• The full CA stays hidden until launch."
  ].join("\n");
}

function customCaTextRules(): string[] {
  return [
    `• ${describeLengths(customCaPricing.feesByLength)} letters or numbers.`,
    "• CAs never contain 0, O, I or l, so <code>MOON</code> won't work but <code>moon</code> will.",
    "• Upper and lower case must match exactly: <code>pepe</code> and <code>PEPE</code> are different."
  ];
}

function customCaStepOrPreview(draft: Draft): DraftStep {
  const supported = draft.data.launchpad === "pumpfun" || draft.data.launchpad === "bonk";
  return customCaEnabled && supported ? "customCa" : "preview";
}

function wizardQuestion(step: DraftStep, draft?: Draft): {
  text: string;
  keyboard?: InlineKeyboardButton[][];
  forceReply?: boolean;
} {
  if (step === "launchpad") {
    return {
      text: wizardQuestionMessage("Step 1/8: Choose Launchpad", "Where should this idea launch?"),
      keyboard: [
        [
          { text: "⚪ Pump.fun", callback_data: "wizard:launchpad:pumpfun" },
          { text: "🟠 Bonk", callback_data: "wizard:launchpad:bonk" }
        ],
        [
          { text: "🎒 Bags", callback_data: "wizard:launchpad:bags" },
          { text: "🟢 Robinhood", callback_data: "wizard:launchpad:robinhood" }
        ],
        ...(elysiumEnabled() ? [[{ text: "🟣 Elysium", callback_data: "wizard:launchpad:elysium" }]] : []),
        [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]
      ]
    };
  }

  if (step === "preview") {
    throw new Error("Preview does not have a question.");
  }

  const questions: Record<Exclude<DraftStep, "launchpad" | "preview">, string> = {
    name: "Reply with the coin name.\nExample: <code>Example Cat</code>",
    symbol: "Reply with the ticker without $.\nExample: <code>ECAT</code>",
    description: "Reply with a short description for the proposal.",
    website: "Reply to this message with the website link, tap Skip, or send <code>/skip</code>.",
    telegram:
      "Reply to this message with the Telegram/community link, use this group, tap Skip, or send <code>/skip</code>.",
    twitter: "Reply to this message with the Twitter/X link, tap Skip, or send <code>/skip</code>.",
    image: "Reply with an image URL or upload the image as a reply. Image is required for launch metadata.",
    devBuy: "Choose the initial buy amount, or tap Custom and send your own.",
    pair:
      "What should this coin be paired with? Holders earn their rewards in it.\nTap HYPE or USDC, or tap Other token and reply " +
      "with any token address on Elysium (it needs a HYPE pool on Uniswap v4).",
    rewards: "What share of every buy and sell goes to holders? It is paid in the paired token and can never change.",
    cashback: "Pump.fun cashback uses the V2 create flow. Enable it only if you want cashback on this launch.",
    feeShares:
      "Choose Pump.fun creator-fee sharing. This can lock reward distribution once configured.",
    feeShareWallet: "Send the wallet that should receive part of the creator fees.",
    feeSharePercent: "Choose what percent this wallet should receive. The remaining percent goes to the creator/dev wallet.",
    customCa: [customCaInfoMessage(), "", "Pick an option below."].join("\n"),
    customCaText:
      draft?.customCaPosition === "start"
        ? [
            "Reply with the text your CA should <b>start</b> with.",
            "Example: <code>Bonk</code> gives <code>Bonk…</code>",
            "",
            `• Begin with <b>${FAST_FIRST_CHARACTERS_LABEL}</b> for a fast result. Text like <code>moon</code> or <code>PEPE</code> may be refused as too slow; use Ends with… for those.`,
            ...customCaTextRules(),
            "",
            "Send <code>/skip</code> to keep a normal CA instead."
          ].join("\n")
        : [
            "Reply with the text your CA should <b>end</b> with.",
            "Example: <code>pepe</code> gives <code>…pepe</code>",
            "",
            ...customCaTextRules(),
            "",
            "Send <code>/skip</code> to keep a normal CA instead."
          ].join("\n")
  };

  const skipButton = (field: string): InlineKeyboardButton => ({
    text: "Skip",
    callback_data: `wizard:skip:${field}`
  });

  const keyboards: Partial<Record<DraftStep, InlineKeyboardButton[][]>> = {
    website: [[skipButton("website")], [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]],
    telegram: [
      [...(draft?.inGroup ? [{ text: "Use this group", callback_data: "wizard:group_tg" }] : []), skipButton("telegram")],
      [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]
    ],
    twitter: [[skipButton("twitter")], [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]],
    image: [[{ text: "❌ Cancel", callback_data: "wizard:cancel" }]],
    devBuy: [
      draft?.data.launchpad === "elysium"
        ? [
            { text: "0.1 HYPE", callback_data: "wizard:devbuy:0.1" },
            { text: "0.5 HYPE", callback_data: "wizard:devbuy:0.5" },
            { text: "None", callback_data: "wizard:devbuy:0" },
            { text: "Custom", callback_data: "wizard:devbuy_custom" }
          ]
        : [
            { text: "0.01", callback_data: "wizard:devbuy:0.01" },
            { text: "0.05", callback_data: "wizard:devbuy:0.05" },
            ...(draft?.data.launchpad === "robinhood" ? [{ text: "None", callback_data: "wizard:devbuy:0" }] : []),
            { text: "Custom", callback_data: "wizard:devbuy_custom" }
          ],
      [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]
    ],
    pair: [
      [
        { text: "HYPE", callback_data: "wizard:pair:HYPE" },
        { text: "USDC", callback_data: "wizard:pair:USDC" },
        { text: "Other token", callback_data: "wizard:pair_custom" }
      ],
      [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]
    ],
    rewards: [
      [
        { text: "0%", callback_data: "wizard:rewards:0" },
        { text: "1%", callback_data: "wizard:rewards:100" },
        { text: "3%", callback_data: "wizard:rewards:300" }
      ],
      [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]
    ],
    cashback: [
      [
        { text: "Cashback On", callback_data: "wizard:cashback:on" },
        { text: "Cashback Off", callback_data: "wizard:cashback:off" }
      ],
      [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]
    ],
    feeShares: [
      [
        { text: "No Fee Sharing", callback_data: "wizard:fees:none" },
        { text: "Creator 100%", callback_data: "wizard:fees:creator" }
      ],
      [{ text: "Custom Split", callback_data: "wizard:fees_custom" }],
      [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]
    ],
    feeSharePercent: [
      [
        { text: "10%", callback_data: "wizard:fees_percent:10" },
        { text: "20%", callback_data: "wizard:fees_percent:20" },
        { text: "30%", callback_data: "wizard:fees_percent:30" }
      ],
      [
        { text: "40%", callback_data: "wizard:fees_percent:40" },
        { text: "50%", callback_data: "wizard:fees_percent:50" },
        { text: "Custom", callback_data: "wizard:fees_percent_custom" }
      ],
      [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]
    ],
    customCa: [
      [
        { text: "Starts with…", callback_data: "wizard:customca:start" },
        { text: "Ends with…", callback_data: "wizard:customca:end" }
      ],
      [{ text: "Normal CA (free)", callback_data: "wizard:customca:none" }],
      [{ text: "❌ Cancel", callback_data: "wizard:cancel" }]
    ]
  };

  const titles: Partial<Record<DraftStep, string>> = {
    pair: "Pair With",
    rewards: "Holder Rewards",
    customCa: "Custom CA (optional)",
    customCaText: "Custom CA text"
  };

  return {
    text: wizardQuestionMessage(titles[step] ?? `Step: ${step}`, questions[step]),
    keyboard: keyboards[step],
    forceReply:
      step === "name" ||
      step === "symbol" ||
      step === "description" ||
      step === "feeShares" ||
      step === "feeShareWallet" ||
      step === "feeSharePercent" ||
      step === "customCaText"
  };
}

async function sendWizardMessage(
  ctx: Context,
  text: string,
  keyboard: InlineKeyboardButton[][] | undefined,
  forceReply: boolean | undefined,
  edit: boolean
): Promise<number | undefined> {
  if (edit && keyboard && "editMessageText" in ctx) {
    try {
      await ctx.editMessageText(text, {
        ...telegramReplyOptions,
        reply_markup: { inline_keyboard: keyboard }
      });
      const callbackQuery = ctx.callbackQuery as { message?: { message_id?: number } } | undefined;
      return callbackQuery?.message?.message_id;
    } catch {
      // Fall through to a new reply when Telegram cannot edit the old message.
    }
  }

  if (keyboard) {
    const message = await ctx.reply(text, {
      ...telegramReplyOptions,
      reply_markup: { inline_keyboard: keyboard }
    });
    return message.message_id;
  }

  if (forceReply) {
    const message = await ctx.reply(text, {
      ...telegramReplyOptions,
      reply_markup: { force_reply: true, selective: true }
    });
    return message.message_id;
  }

  const message = await ctx.reply(text, telegramReplyOptions);
  return message.message_id;
}

function draftKey(ctx: Context): string | undefined {
  if (!ctx.chat?.id || !ctx.from?.id) return undefined;
  return `${ctx.chat.id}:${ctx.from.id}`;
}

function isWizardReply(ctx: Context, draft: Draft): boolean {
  if (ctx.chat?.type === "private") return true;
  if (draft.step === "devBuy") return true;
  if (!("message" in ctx.update)) return false;
  const message = ctx.update.message as { reply_to_message?: { message_id?: number } };
  const replyTo = message.reply_to_message;
  return Boolean(draft.promptMessageId && replyTo?.message_id === draft.promptMessageId);
}

function isRejectionReply(ctx: Context, draft: RejectionDraft): boolean {
  if (ctx.chat?.type === "private") return true;
  if (!("message" in ctx.update)) return false;
  const message = ctx.update.message as { reply_to_message?: { message_id?: number } };
  const replyTo = message.reply_to_message;
  return Boolean(draft.promptMessageId && replyTo?.message_id === draft.promptMessageId);
}

async function applyRejectionText(
  ctx: Context,
  key: string,
  draft: RejectionDraft,
  reason: string
): Promise<void> {
  if (reason.length < 2 || reason.length > 300) {
    throw new Error("Rejection reason must be 2-300 characters.");
  }

  // Their rights may have changed since they pressed Reject.
  const existing = await getProposal(draft.proposalId);
  if (existing && !canManageIdea(await actorFrom(ctx), existing)) {
    rejectionDrafts.delete(key);
    await ctx.reply(ideaRefusal(existing));
    return;
  }

  const proposal = await rejectProposal(draft.proposalId, reason);
  rejectionDrafts.delete(key);
  await safeDeleteMessage(ctx, draft.promptMessageId, "rejection prompt");

  if (!proposal) {
    await ctx.reply(`Proposal #${draft.proposalId} not found or cannot be rejected.`);
    return;
  }
  if (proposal.status !== "rejected") {
    await ctx.reply(notRejectedMessage(proposal));
    return;
  }
  await cancelCustomCaIfRejected(proposal);
  audit(ctx, "proposal_rejected", proposal.id, { reason });

  await ctx.reply(
    [`<b>Rejected #${proposal.id}</b>`, "", escapeHtml(reason)].join("\n"),
    telegramReplyOptions
  );
}

function walletMessage(title: string, wallet: WalletView): string {
  const providerLabel =
    wallet.provider === "pumpportal"
      ? "Launch Wallet (Pump.fun SDK + Bonk API)"
      : wallet.provider === "evm"
        ? "EVM Wallet (Robinhood Chain + Elysium)"
      : "Launch Wallet";
  const balanceLine =
    wallet.provider === "evm"
      ? wallet.balanceHype !== undefined
        ? `Balance: <b>${wallet.balanceHype.toFixed(6)} HYPE</b> on Elysium`
        : wallet.balanceEth === undefined
        ? wallet.balanceError
          ? `Balance: unavailable right now (${escapeHtml(wallet.balanceError)})`
          : `Balance: use <code>/rhgroupbalance</code>, <code>/rhmybalance</code> or <code>/elymywallet</code> to refresh`
        : `Balance: <b>${wallet.balanceEth.toFixed(6)} ETH</b> on Robinhood Chain`
      : wallet.balanceSol === undefined
        ? wallet.balanceError
          ? `Balance: unavailable right now (${escapeHtml(wallet.balanceError)})`
          : `Balance: use <code>/groupbalance</code> to refresh`
        : `Balance: <b>${wallet.balanceSol.toFixed(6)} SOL</b>`;
  // A wallet the bot can't decrypt can't launch, claim or be exported, so it mustn't invite deposits.
  const fundingText = wallet.keyError
    ? `&#9888; <b>Don't deposit here yet.</b> ${escapeHtml(wallet.keyError)}`
    : wallet.provider === "evm"
      ? "Deposit ETH on Robinhood Chain or HYPE on Elysium to this address: the same key works on both. The private key is encrypted and never shown in Telegram."
      : "Deposit SOL to this address. Pump.fun signs with this encrypted wallet; Bonk uses its encrypted API key. The private key is never shown in Telegram.";

  return [
    `<b>${escapeHtml(title)}</b>`,
    "",
    wallet.created ? "Created a new wallet." : undefined,
    `Provider: <b>${providerLabel}</b>`,
    wallet.hasApiKey ? "Bonk API key: <b>encrypted</b>" : undefined,
    `Address: <code>${escapeHtml(wallet.address)}</code>`,
    balanceLine,
    "",
    fundingText
  ]
    .filter(Boolean)
    .join("\n");
}

function walletKeyboard(wallet: WalletView): InlineKeyboardButton[][] {
  return [[copyButton("Copy Address", wallet.address)]];
}

async function replyWallet(ctx: Context, title: string, wallet: WalletView): Promise<void> {
  try {
    await ctx.reply(walletMessage(title, wallet), {
      ...telegramReplyOptions,
      reply_markup: { inline_keyboard: walletKeyboard(wallet) }
    });
  } catch (error) {
    console.warn("Wallet reply with copy button failed, retrying without markup", error);
    await ctx.reply(walletMessage(title, wallet), telegramReplyOptions);
  }
}

async function withBalance(wallet: WalletView): Promise<WalletView> {
  return {
    ...wallet,
    balanceSol: await getSolBalance(wallet.address),
    balanceError: undefined
  };
}

async function withEthBalance(wallet: WalletView): Promise<WalletView> {
  return {
    ...wallet,
    balanceEth: await getEthBalance(wallet.address),
    balanceError: undefined
  };
}

async function withHypeBalance(wallet: WalletView): Promise<WalletView> {
  return {
    ...wallet,
    balanceHype: await getHypeBalance(wallet.address),
    balanceError: undefined
  };
}

function withBalanceError(wallet: WalletView, error: unknown): WalletView {
  return {
    ...wallet,
    balanceSol: undefined,
    balanceEth: undefined,
    balanceHype: undefined,
    balanceError: userErrorText(error)
  };
}

/**
 * An error as it can be shown in a chat. viem's full message lists the RPC URL (which can carry a provider API key) and
 * the request body, so use its summary instead.
 */
function userErrorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const summary = (error as { shortMessage?: string }).shortMessage;
  return summary ? summary.trim() : error.message;
}

async function replyLaunchResult(ctx: Context, result: LaunchResult): Promise<void> {
  const keyboard = launchKeyboard(result);
  await ctx.reply(launchMessage(result), {
    ...telegramReplyOptions,
    ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {})
  });
}

/** Each chain's wallet with its key, or with the reason the key couldn't be decrypted. */
interface ExportedWallets {
  solana?: { address: string; secretKey?: string; apiKey?: string; error?: string };
  robinhood?: { address: string; privateKey?: string; error?: string };
}

/** A scope's Solana and Robinhood keys, whichever exist. The PumpPortal API key goes to configured admins only. */
async function exportWallets(scope: "group" | "user", scopeId: string, includeApiKey: boolean): Promise<ExportedWallets> {
  const solanaScope = scope === "group" ? "group_portal" : "user";
  const [solanaWallet, robinhoodWallet] = await Promise.all([
    getWalletSummary(solanaScope, scopeId),
    getWalletSummary(scope === "group" ? "group_evm" : "user_evm", scopeId)
  ]);
  // Each chain on its own, so a key the bot can't decrypt doesn't hold back the other chain's.
  const failed = (address: string) => (error: unknown) => ({
    address,
    error: error instanceof Error ? error.message : String(error)
  });
  const exportSolana = async () => ({
    ...(await exportWalletSecretBase58(solanaScope, scopeId)),
    apiKey: includeApiKey && solanaWallet?.hasApiKey ? (await getPumpPortalApiKey(scope, scopeId)).apiKey : undefined
  });
  return {
    solana: solanaWallet ? await exportSolana().catch(failed(solanaWallet.address)) : undefined,
    robinhood: robinhoodWallet ? await getRobinhoodWalletSecret(scope, scopeId).catch(failed(robinhoodWallet.address)) : undefined
  };
}

/** What the audit log records for an export: the addresses whose keys went out, and those that couldn't be decrypted. */
function exportAuditDetails(exported: ExportedWallets): Record<string, unknown> {
  const { solana, robinhood } = exported;
  const failed = [solana?.error && solana.address, robinhood?.error && robinhood.address].filter(Boolean);
  return {
    solana: solana?.secretKey ? solana.address : undefined,
    robinhood: robinhood?.privateKey ? robinhood.address : undefined,
    ...(failed.length > 0 ? { failed } : {})
  };
}

/** `earlier`: a group's wallets from before it became a supergroup, kept because it had made new ones by then. */
function walletExportMessage(title: string, exported: ExportedWallets, earlier: ExportedWallets[] = []): string {
  const hasKey = [exported, ...earlier].some(({ solana, robinhood }) => solana?.secretKey || robinhood?.privateKey);
  return [
    `<b>${escapeHtml(title)}</b>`,
    ...(hasKey
      ? [
          "",
          "<b>Keep this private.</b> Anyone with a private key controls that wallet. Import it into Phantom (Solana) or MetaMask " +
            "(Robinhood Chain, Elysium) to move funds, then delete this message."
        ]
      : []),
    ...walletExportLines(exported),
    ...(earlier.length > 0
      ? [
          "",
          "<b>Earlier wallets</b> from before the group became a supergroup. Launches use the wallets above; these are kept " +
            "so nothing in them is lost.",
          ...earlier.flatMap(walletExportLines)
        ]
      : [])
  ].join("\n");
}

function walletExportLines({ solana, robinhood }: ExportedWallets): string[] {
  const keyLine = (key: string | undefined, error: string | undefined) =>
    key ? `Private key: <code>${escapeHtml(key)}</code>` : `&#9888; ${escapeHtml(error ?? "The key couldn't be decrypted.")}`;
  return [
    ...(solana
      ? [
          "",
          "<b>Solana</b>",
          `Address: <code>${escapeHtml(solana.address)}</code>`,
          keyLine(solana.secretKey, solana.error),
          ...(solana.apiKey ? [`PumpPortal API key: <code>${escapeHtml(solana.apiKey)}</code>`] : [])
        ]
      : []),
    ...(robinhood
      ? [
          "",
          "<b>EVM (Robinhood Chain + Elysium)</b>",
          `Address: <code>${escapeHtml(robinhood.address)}</code>`,
          keyLine(robinhood.privateKey, robinhood.error)
        ]
      : [])
  ];
}

/** A group's earlier wallets, left under its old chat id because it had new ones when it became a supergroup. */
async function exportEarlierGroupWallets(groupId: string, includeApiKey: boolean): Promise<ExportedWallets[]> {
  const oldIds = new Set((await listEarlierGroupWallets(groupId)).map((wallet) => wallet.scopeId));
  const exported = await Promise.all([...oldIds].map((oldId) => exportWallets("group", oldId, includeApiKey)));
  return exported.filter((wallets) => wallets.solana || wallets.robinhood);
}

/** Only a group's owner may export its wallets. */
async function canExportGroupWallet(userId: number, groupId: string): Promise<boolean> {
  try {
    const { status } = await bot.telegram.getChatMember(groupId, userId);
    return status === "creator";
  } catch (error) {
    // Telegram refuses once the bot has left the group, so nobody can export its wallets until the owner adds it back.
    logError("group_export_check_failed", error, { groupId, userId });
    return false;
  }
}

/**
 * Groups with wallets that this user may export, labelled with the group's title where Telegram still knows it. A group
 * that became a supergroup is listed once, by its new id, which is where Telegram can still say who owns it.
 */
async function exportableGroups(userId: number): Promise<Array<{ id: string; label: string }>> {
  const groups: Array<{ id: string; label: string }> = [];
  for (const groupId of await listGroupWalletChatIds()) {
    if (!(await canExportGroupWallet(userId, groupId))) continue;
    const chat = await bot.telegram.getChat(groupId).catch(() => undefined);
    const title = chat && "title" in chat ? chat.title : undefined;
    groups.push({ id: groupId, label: title ? `${title} (${groupId})` : groupId });
  }
  return groups;
}

async function sendGroupWalletExport(ctx: Context, userId: number, requestedId: string): Promise<void> {
  // An id or picker button from before the group became a supergroup leads to the group as it is now.
  const groupId = await currentGroupChatId(requestedId);
  if (!(await canExportGroupWallet(userId, groupId))) {
    await ctx.reply("Only the group's owner can export its wallets, and the bot has to be in the group to check that.");
    return;
  }

  try {
    const includeApiKey = requireAdmin(userId);
    const exported = await exportWallets("group", groupId, includeApiKey);
    const earlier = await exportEarlierGroupWallets(groupId, includeApiKey);
    if (!exported.solana && !exported.robinhood && earlier.length === 0) {
      await ctx.reply("That group has no wallets yet.");
      return;
    }
    audit(ctx, "wallet_export_group", undefined, {
      groupId,
      ...exportAuditDetails(exported),
      ...(earlier.length > 0 ? { earlier: earlier.map(exportAuditDetails) } : {})
    });
    await ctx.reply(walletExportMessage(`Group wallets for ${groupId}`, exported, earlier), telegramReplyOptions);
  } catch (error) {
    await ctx.reply(formatError(error), telegramReplyOptions);
  }
}

async function safeAnswerCallback(ctx: Context, text: string): Promise<void> {
  if (!("answerCbQuery" in ctx) || typeof ctx.answerCbQuery !== "function") return;

  try {
    await ctx.answerCbQuery(text);
  } catch (error) {
    console.warn("Could not answer callback query", error);
  }
}

async function safeDeleteMessage(ctx: Context, messageId: number | undefined, label = "message"): Promise<boolean> {
  if (!messageId || !ctx.chat?.id) return false;

  try {
    await ctx.telegram.deleteMessage(ctx.chat.id, messageId);
    return true;
  } catch (error) {
    console.warn(`Could not delete ${label} ${messageId}`, error);
    return false;
  }
}

async function safeDeleteWizardInput(ctx: Context, messageId: number | undefined): Promise<void> {
  if (ctx.chat?.type === "private") return;
  await safeDeleteMessage(ctx, messageId, "wizard input");
}

async function safeEditMessageText(ctx: Context, text: string, keyboard: InlineKeyboardButton[][]): Promise<void> {
  if (!("editMessageText" in ctx) || typeof ctx.editMessageText !== "function") return;

  try {
    await ctx.editMessageText(text, {
      ...telegramReplyOptions,
      reply_markup: { inline_keyboard: keyboard }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("message is not modified")) return;
    throw error;
  }
}

function canSkipStep(step: DraftStep): boolean {
  return (
    step === "website" ||
    step === "telegram" ||
    step === "twitter" ||
    step === "devBuy" ||
    step === "customCa" ||
    step === "customCaText"
  );
}

function isGroupChat(ctx: Context): boolean {
  return ctx.chat?.type === "group" || ctx.chat?.type === "supergroup";
}

/**
 * Set when a message comes from a stand-in rather than a person: Telegram reports every group's anonymous admins as one
 * shared fake user, and everyone posting as a channel as another, with the real sender in sender_chat. Button presses
 * always report the real user, so this only looks at messages.
 */
function senderChatOf(ctx: Context): { id: number } | undefined {
  const update = ctx.update as { message?: { sender_chat?: { id: number } } };
  return update.message?.sender_chat;
}

async function actorFrom(ctx: Context): Promise<Actor> {
  const standIn = Boolean(senderChatOf(ctx));
  return {
    userId: standIn ? undefined : ctx.from?.id,
    chatId: ctx.chat?.id === undefined ? undefined : String(ctx.chat.id),
    inPrivateChat: ctx.chat?.type === "private",
    isConfiguredAdmin: !standIn && requireAdmin(ctx.from?.id),
    isAdminOfThisChat: await isBotAdmin(ctx)
  };
}

async function isBotAdmin(ctx: Context): Promise<boolean> {
  const senderChat = senderChatOf(ctx);
  // sender_chat is the group itself only for that group's anonymous admins.
  if (senderChat) return config.ALLOW_GROUP_ADMINS && isGroupChat(ctx) && senderChat.id === ctx.chat?.id;

  const userId = ctx.from?.id;
  if (requireAdmin(userId)) return true;
  if (!config.ALLOW_GROUP_ADMINS || !userId) return false;
  if (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") return false;

  try {
    const member = await ctx.getChatMember(userId);
    return member.status === "creator" || member.status === "administrator";
  } catch (error) {
    logError("group_admin_check_failed", error, { chatId: ctx.chat?.id, fromId: userId });
    return false;
  }
}

async function canClaimFees(ctx: Context, scope: FeeClaimScope): Promise<boolean> {
  if (scope.kind === "user") return String(ctx.from?.id) === scope.id;
  return String(ctx.chat?.id) === scope.id && (await isBotAdmin(ctx));
}

/** Posts a progress message, then replaces it with the fee card once the chains have been read. */
async function sendCreatorFeeStatus(ctx: Context, scope: FeeClaimScope): Promise<void> {
  const progress = await ctx.reply("&#128270; Checking creator fees...", telegramReplyOptions);
  void (async () => {
    try {
      const { text, canClaim } = feeStatusMessage(scope, await checkCreatorFees(scope));
      const buttons: InlineKeyboardButton[][] = canClaim
        ? [
            [
              { text: "Claim fees", callback_data: `claim_fees:${scope.kind}:${scope.id}` },
              { text: "Cancel", callback_data: `claim_fees_cancel:${scope.kind}:${scope.id}` }
            ]
          ]
        : [];
      await ctx.telegram.editMessageText(progress.chat.id, progress.message_id, undefined, text, {
        ...telegramReplyOptions,
        reply_markup: { inline_keyboard: buttons }
      });
    } catch (error) {
      logError("creator_fee_check_failed", error, { scope: scope.kind, scopeId: scope.id });
      await ctx.telegram
        .editMessageText(progress.chat.id, progress.message_id, undefined, formatError(error), telegramReplyOptions)
        .catch(() => undefined);
    }
  })();
}

async function runFeeClaim(ctx: Context, scope: FeeClaimScope): Promise<void> {
  try {
    const outcomes = await claimCreatorFees(scope);
    audit(ctx, "creator_fees_claimed", undefined, {
      scope: scope.kind,
      scopeId: scope.id,
      outcomes: outcomes.map((outcome) => ({
        chain: outcome.chain,
        wallet: outcome.wallet,
        claims: outcome.claims.map((claim) => ({ launchpad: claim.launchpad, amount: claim.amount.toString(), tx: claim.tx })),
        errors: outcome.errors
      }))
    });
    await ctx.reply(feeClaimResultMessage(scope, outcomes), telegramReplyOptions);
  } catch (error) {
    logError("creator_fee_claim_failed", error, { scope: scope.kind, scopeId: scope.id });
    await ctx.reply(formatError(error), telegramReplyOptions).catch((replyError) => logError("creator_fee_claim_reply_failed", replyError));
  }
}

function formatError(error: unknown, includeHelp = false): string {
  const message =
    error instanceof ZodError
      ? error.errors.map(zodIssueText).join("\n")
      : error instanceof Error
        ? userErrorText(error)
        : describeUnknownError(error);

  return errorMessage(message, includeHelp);
}

const IDEA_FIELD_LABELS: Record<string, string> = {
  pumpfunFeeShares: "FeeShares",
  pumpfunCashback: "Cashback",
  pairAsset: "Pair",
  holderRewardBps: "HolderRewards",
  devBuyEth: "Initial buy"
};

/** zod's messages don't say which field they're about ("String must contain at least 2 character(s)"). */
function zodIssueText(issue: ZodError["errors"][number]): string {
  const field = issue.path[0];
  if (typeof field !== "string") return issue.message;
  const label = IDEA_FIELD_LABELS[field] ?? field.charAt(0).toUpperCase() + field.slice(1);
  return issue.message.toLowerCase().startsWith(label.toLowerCase()) ? issue.message : `${label}: ${issue.message}`;
}

function describeUnknownError(error: unknown): string {
  if (error === undefined) return "Unknown error.";
  if (error === null) return "Unknown error: null.";
  if (typeof error === "object") {
    try {
      return JSON.stringify(error).slice(0, 1200);
    } catch {
      return Object.prototype.toString.call(error);
    }
  }
  return String(error);
}

function audit(ctx: Context, action: string, proposalId?: number, details?: unknown): void {
  void createAuditLog({
    action,
    actorId: ctx.from?.id,
    actorUsername: ctx.from?.username,
    chatId: ctx.chat?.id === undefined ? undefined : String(ctx.chat.id),
    proposalId,
    details
  }).catch((error) => logError("audit_persist_failed", error, { action, proposalId }));
  logInfo("audit", { action, proposalId, actorId: ctx.from?.id, chatId: ctx.chat?.id, details });
}

function isRateLimited(chatId: string, fromId: string): boolean {
  const now = Date.now();
  const key = `${chatId}:${fromId}`;
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + config.RATE_LIMIT_WINDOW_MS });
    return false;
  }

  bucket.count += 1;
  if (bucket.count > config.RATE_LIMIT_MAX_UPDATES) {
    logInfo("rate_limited", { chatId, fromId, count: bucket.count });
    return true;
  }
  return false;
}

function startHealthServer(): void {
  if (!config.HEALTHCHECK_PORT) return;

  const server = http.createServer((request, response) => {
    void handleGrinderRequest(request, response, grinderApi)
      .then((handled) => {
        if (handled) return;
        response.writeHead(databaseHealthy ? 200 : 503, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            ok: databaseHealthy,
            database: databaseHealthy ? "connected" : "starting",
            mode: config.DRY_RUN ? "dry-run" : "live",
            uptimeSeconds: Math.floor((Date.now() - startedAt.getTime()) / 1000)
          })
        );
      })
      .catch((error) => {
        logError("grinder_api_failed", error);
        if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "internal error" }));
      });
  });

  server.listen(config.HEALTHCHECK_PORT, () => {
    logInfo("health_server_started", { port: config.HEALTHCHECK_PORT });
  });
}

console.log("Starting Telegram launchpad bot...");
startHealthServer();
void startBot().catch((error) => {
  logError("bot_startup_failed", error);
  void closeDatabase().finally(() => process.exit(1));
});

// A stray rejection must not take the bot down for every group, or interrupt a launch in flight.
process.on("unhandledRejection", (reason) => logError("unhandled_rejection", reason));
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

async function startBot(): Promise<void> {
  assertWalletEncryptionKeyReady();
  await assertDatabaseReady();
  databaseHealthy = true;
  logInfo("database_connected", { provider: "postgres" });
  // Resume jobs queued before a restart; the worker schedules its own wakeups from here.
  void launchJobWorker.run();
  await loadPendingCustomCaOrders();
  // Pick up orders the outgoing instance took while a deploy overlapped this one.
  setTimeout(
    () => void loadPendingCustomCaOrders().catch((error) => logError("custom_ca_orders_load_failed", error)),
    3 * 60_000
  ).unref();
  await launchBotWithRetry();
}

async function shutdown(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  shuttingDown = true;
  bot.stop(signal);
  // A deploy shouldn't cut a launch in half: let it finish and record itself. Render allows about 30 seconds.
  const deadline = Date.now() + 25_000;
  while (launchJobWorker.isBusy() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await closeDatabase();
}

async function launchBotWithRetry(): Promise<void> {
  let attempt = 1;

  while (true) {
    try {
      await setupBotCommands();
      await bot.launch();
      console.log("Telegram launchpad bot polling started.");
      return;
    } catch (error) {
      const delayMs = Math.min(60_000, 2_000 * attempt);
      logError("telegram_polling_start_failed", error, { attempt, retryInSeconds: Math.round(delayMs / 1000) });
      try {
        bot.stop("polling retry");
      } catch {
        // Telegraf throws if polling never fully started. That is fine; the next loop starts cleanly.
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      attempt += 1;
    }
  }
}

async function setupBotCommands(): Promise<void> {
  await bot.telegram.setMyCommands([
    { command: "idea", description: "Open the coin idea wizard" },
    ...(customCaEnabled ? [{ command: "customca", description: "Custom CA prices and tips" }] : []),
    { command: "commands", description: "Show bot commands" },
    { command: "review", description: "Review pending launch ideas" },
    { command: "groupwallet", description: "Create/show the group launch wallet" },
    { command: "groupbalance", description: "Check the group launch wallet balance" },
    { command: "mywallet", description: "Create/show your personal launch wallet" },
    { command: "mybalance", description: "Check your personal wallet balance" },
    { command: "rhgroupwallet", description: "Create/show Robinhood group wallet" },
    { command: "rhgroupbalance", description: "Check Robinhood group wallet balance" },
    { command: "rhmywallet", description: "Create/show Robinhood personal wallet" },
    { command: "rhmybalance", description: "Check Robinhood personal wallet balance" },
    { command: "elygroupwallet", description: "Show group EVM wallet with Elysium HYPE balance" },
    { command: "elymywallet", description: "Show your EVM wallet with Elysium HYPE balance" },
    { command: "claimfees", description: "Claim the group's creator fees" },
    { command: "claimmyfees", description: "Claim your personal creator fees" },
    ...(config.DEX_ORDERS_ENABLED
      ? [
          { command: "dexpaid", description: "Pay DexScreener for a token's profile (admins)" },
          { command: "dexstatus", description: "Check a token's DexScreener profile" }
        ]
      : []),
    { command: "launchme", description: "Launch your own proposal" },
    { command: "feesettings", description: "Show proposal fee settings" },
    { command: "cashback", description: "Set Pump.fun cashback on/off" },
    { command: "setfees", description: "Set Pump.fun fee sharing" },
    { command: "exportgroupwallet", description: "DM: export a group's wallets (group owner)" },
    { command: "exportmywallet", description: "DM: export your personal wallets" },
    { command: "launchcheck", description: "Check launch readiness" },
    { command: "status", description: "Admin status and recent launch attempts" },
    { command: "proposal", description: "Show a proposal by ID" },
    { command: "imagetest", description: "Validate a proposal image" },
    { command: "txcheck", description: "Check a launch transaction/CA" },
    { command: "help", description: "Show bot help and launchpad links" }
  ]);
}
