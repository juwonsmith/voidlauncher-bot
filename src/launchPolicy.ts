// Who may do what with a coin idea. No Telegram and no database in here, so every rule can be tested on its own.
//
// Three kinds of people count:
// - a configured admin (ADMIN_TELEGRAM_IDS), who runs the bot and can act anywhere;
// - an admin of the group an idea came from, who can act on that idea, inside that group;
// - the idea's creator, from a DM with the bot or from the idea's own group. They launch from their own wallet without
//   approval; the group's wallet and the bot's always need one.
// Being an admin of some group means nothing by itself: anyone can create a group and add the bot.
import type { Launchpad, Proposal } from "./types.js";

export type LaunchMode = "api" | "group" | "personal";

export interface Actor {
  /** Undefined when Telegram reports a shared stand-in rather than a person (anonymous admins, posting as a channel). */
  userId?: number;
  /** The chat this is happening in. */
  chatId?: string;
  inPrivateChat: boolean;
  isConfiguredAdmin: boolean;
  /** Owner or admin of that chat, when group admins are enabled. Always false in a private chat. */
  isAdminOfThisChat: boolean;
}

type IdeaOrigin = Pick<Proposal, "chatId">;
type IdeaAuthor = Pick<Proposal, "createdBy">;

export const IDEA_ELSEWHERE = "This idea wasn't submitted in this group, so only its own group's admins can act on it.";
export const IDEA_UNKNOWN_ORIGIN = "This idea is from before the bot recorded where ideas come from, so only the bot's configured admins can act on it. Submit it again with /idea to bring it back to this group.";
export const IDEA_PRIVATE = "Only the idea's group and its creator can view it. Creators can view their own in a DM with the bot.";
export const API_LAUNCH_REFUSED = "API launches spend the bot's own wallet, so only its configured admins can start them. In a group, use Launch Group.";
export const PERSONAL_LAUNCH_REFUSED = "Only the idea's creator can launch it from their own wallet.";
export const PERSONAL_LAUNCH_ELSEWHERE = "Launch your own idea from a DM with the bot, or from the group it came from.";
export const GROUP_LAUNCH_OUTSIDE_GROUP = "Use group-wallet launch inside the Telegram group.";
export const ADMIN_ONLY = "Admin command only.";
export const CONFIGURED_ADMIN_ONLY = "Only the bot's configured admins can use this.";
export const PERSONAL_NEEDS_ACCOUNT = "Personal wallets need your own account. Turn off Remain Anonymous, or use this in a DM with the bot.";

/** Review, approve, reject, group-launch: a configured admin anywhere, or an admin of the idea's group, in that group. */
export function canManageIdea(actor: Actor, idea: IdeaOrigin): boolean {
  if (actor.isConfiguredAdmin) return true;
  return actor.isAdminOfThisChat && idea.chatId !== undefined && idea.chatId === actor.chatId;
}

/** What to tell someone canManageIdea turned away. */
export function ideaRefusal(idea: IdeaOrigin): string {
  return idea.chatId === undefined ? IDEA_UNKNOWN_ORIGIN : IDEA_ELSEWHERE;
}

export function isIdeaCreator(actor: Pick<Actor, "userId">, idea: IdeaAuthor): boolean {
  return actor.userId !== undefined && actor.userId === idea.createdBy;
}

/** A creator acts from a DM or the idea's own group, so the bot's replies can't be used to post into anyone else's chat. */
function creatorMayActHere(actor: Actor, idea: IdeaOrigin & IdeaAuthor): boolean {
  if (!isIdeaCreator(actor, idea)) return false;
  return actor.inPrivateChat || (idea.chatId !== undefined && idea.chatId === actor.chatId);
}

/** The idea's card is posted in its own group, so anyone there can see it; elsewhere it's private until launch. */
export function canViewIdea(actor: Actor, idea: IdeaOrigin & IdeaAuthor): boolean {
  if (actor.isConfiguredAdmin) return true;
  if (idea.chatId !== undefined && idea.chatId === actor.chatId) return true;
  return actor.inPrivateChat && isIdeaCreator(actor, idea);
}

/**
 * Cashback and fee sharing. Admins approve an idea with its settings as they stand, so its creator can only change them
 * before approval. After that only an admin can, and the spend card shows what's about to be launched either way.
 */
export function canEditIdeaSettings(actor: Actor, idea: IdeaOrigin & IdeaAuthor & Pick<Proposal, "status">): boolean {
  return canManageIdea(actor, idea) || (idea.status === "pending" && creatorMayActHere(actor, idea));
}

/** Backing out of a spend card. */
export function canCancelConfirmation(actor: Actor, idea: IdeaOrigin & IdeaAuthor): boolean {
  return canManageIdea(actor, idea) || creatorMayActHere(actor, idea);
}

/**
 * Which wallet can launch on which launchpad. The live preflights refuse the rest, so the bot shouldn't offer them:
 * personal launches sign Pump.fun and EVM launches only, and API launches (the operator's signer) can't do Bags or EVM.
 */
export function launchpadSupportsMode(mode: LaunchMode, launchpad: Launchpad): boolean {
  if (mode === "group") return true;
  if (mode === "personal") return launchpad === "pumpfun" || launchpad === "robinhood" || launchpad === "elysium";
  return launchpad === "pumpfun" || launchpad === "bonk";
}

export const PERSONAL_LAUNCHPAD_REFUSED = "Launch Me works for Pump.fun, Robinhood Chain and Elysium ideas. Use Launch Group for this one.";
export const API_LAUNCHPAD_REFUSED = "API launches work for Pump.fun and Bonk ideas. Use Launch Group for this one.";

/**
 * Approval guards other people's money: the group's wallet and the bot's. A creator launching their own idea from their
 * own wallet spends only their own, so they don't wait for an admin. An admin can still stop it by rejecting the idea.
 */
export function skipsApproval(mode: LaunchMode, actorId: number | undefined, idea: IdeaAuthor): boolean {
  return mode === "personal" && isIdeaCreator({ userId: actorId }, idea);
}

/** Why this idea can't be launched in this mode by this person, or undefined if it can. */
export function launchStateRefusal(
  mode: LaunchMode,
  idea: Pick<Proposal, "id" | "status" | "launchpad" | "createdBy">,
  actorId?: number
): string | undefined {
  if (idea.status === "pending" && !skipsApproval(mode, actorId, idea)) return `Proposal #${idea.id} must be approved first.`;
  if (idea.status === "launched") return `Proposal #${idea.id} has already launched.`;
  if (idea.status === "rejected") return `Proposal #${idea.id} was rejected.`;
  if (!launchpadSupportsMode(mode, idea.launchpad)) return mode === "personal" ? PERSONAL_LAUNCHPAD_REFUSED : API_LAUNCHPAD_REFUSED;
  return undefined;
}

/** Why this person can't start this kind of launch here, or undefined if they can. */
export function launchRefusal(
  mode: LaunchMode,
  actor: Actor,
  idea: IdeaOrigin & IdeaAuthor,
  inGroupChat: boolean
): string | undefined {
  if (mode === "api") return actor.isConfiguredAdmin ? undefined : API_LAUNCH_REFUSED;
  if (mode === "personal") {
    if (actor.isConfiguredAdmin || creatorMayActHere(actor, idea)) return undefined;
    return isIdeaCreator(actor, idea) ? PERSONAL_LAUNCH_ELSEWHERE : PERSONAL_LAUNCH_REFUSED;
  }
  if (!inGroupChat) return GROUP_LAUNCH_OUTSIDE_GROUP;
  if (!actor.isConfiguredAdmin && !actor.isAdminOfThisChat) return ADMIN_ONLY;
  return canManageIdea(actor, idea) ? undefined : ideaRefusal(idea);
}

/**
 * The same rules once more when a queued job runs, without a Telegram context: a job can outlive the check that queued
 * it. Group admin status isn't re-read here, so a group job only has to match the idea's group.
 */
export function launchJobRefusal(
  job: { mode: LaunchMode; chatId: string; actorId?: number },
  idea: IdeaOrigin & IdeaAuthor,
  actorIsConfiguredAdmin: boolean
): string | undefined {
  if (actorIsConfiguredAdmin) return undefined;
  if (job.mode === "api") return API_LAUNCH_REFUSED;
  if (job.mode === "personal") return job.actorId !== undefined && job.actorId === idea.createdBy ? undefined : PERSONAL_LAUNCH_REFUSED;
  return idea.chatId !== undefined && idea.chatId === job.chatId ? undefined : ideaRefusal(idea);
}
