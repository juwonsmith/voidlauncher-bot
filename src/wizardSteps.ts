// The /idea wizard's steps, and which step each of its buttons answers. No Telegram and no database in here, so it can
// be tested on its own.

export type DraftStep =
  | "launchpad"
  | "name"
  | "symbol"
  | "description"
  | "website"
  | "telegram"
  | "twitter"
  | "image"
  | "devBuy"
  | "cashback"
  | "feeShares"
  | "feeShareWallet"
  | "feeSharePercent"
  | "customCa"
  | "customCaText"
  | "pair"
  | "rewards"
  | "preview";

export const WIZARD_BUTTON_STALE = "That question is already answered. Use the bot's latest message, or /cancel to start over.";
export const WIZARD_BUTTON_BUSY = "Still working on your last tap.";

/** The part of a button's callback data before its value ("devbuy" in "devbuy:0.01"), and the step it answers. */
const BUTTON_STEPS = new Map<string, DraftStep>([
  ["launchpad", "launchpad"],
  ["group_tg", "telegram"],
  ["devbuy", "devBuy"],
  ["devbuy_custom", "devBuy"],
  ["pair", "pair"],
  ["pair_custom", "pair"],
  ["rewards", "rewards"],
  ["cashback", "cashback"],
  ["fees", "feeShares"],
  ["fees_custom", "feeShares"],
  ["fees_percent", "feeSharePercent"],
  ["fees_percent_custom", "feeSharePercent"],
  ["customca", "customCa"],
  ["submit", "preview"]
]);
const SKIP_BUTTON_STEPS: readonly DraftStep[] = ["website", "telegram", "twitter"];

/**
 * Whether a wizard button (its callback data without "wizard:") answers the question the draft is on. Old messages keep
 * their buttons, and a press on one must not answer, or skip, a later question. Cancel works at every step.
 */
export function wizardButtonFitsStep(action: string, step: DraftStep): boolean {
  if (action === "cancel") return true;
  const [button, value] = action.split(":");
  if (button === "skip") return value === step && SKIP_BUTTON_STEPS.includes(step);
  return BUTTON_STEPS.get(button) === step;
}
