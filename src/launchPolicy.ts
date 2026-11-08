// Who may do what with a coin idea. No Telegram and no database in here, so every rule can be tested on its own.
//
// Three kinds of people count:
// - a configured admin (ADMIN_TELEGRAM_IDS), who runs the bot and can act anywhere;
// - an admin of the group an idea came from, who can act on that idea, inside that group;
// - the idea's creator.
// Being an admin of some group means nothing by itself: anyone can create a group and add the bot.
import type { Proposal } from "./types.js";

export type LaunchMode = "api" | "group" | "personal";

export interface Actor {
  userId?: number;
  /** The chat this is happening in. */
  chatId?: string;
  isConfiguredAdmin: boolean;
  /** Owner or admin of that chat, when group admins are enabled. Always false in a private chat. */
  isAdminOfThisChat: boolean;
}

type IdeaOrigin = Pick<Proposal, "chatId">;
type IdeaAuthor = Pick<Proposal, "createdBy">;

export const IDEA_ELSEWHERE = "This idea wasn't submitted in this group, so only its own group's admins can act on it.";
export const API_LAUNCH_REFUSED = "API launches spend the bot's own wallet, so only its configured admins can start them. Use Launch Group.";
export const PERSONAL_LAUNCH_REFUSED = "Only the idea's creator can launch it from their own wallet.";
export const GROUP_LAUNCH_OUTSIDE_GROUP = "Use group-wallet launch inside the Telegram group.";
export const ADMIN_ONLY = "Admin command only.";
export const CONFIGURED_ADMIN_ONLY = "Only the bot's configured admins can use this.";

/** Review, approve, reject, group-launch: a configured admin anywhere, or an admin of the idea's group, in that group. */
export function canManageIdea(actor: Actor, idea: IdeaOrigin): boolean {
  if (actor.isConfiguredAdmin) return true;
  return actor.isAdminOfThisChat && idea.chatId !== undefined && idea.chatId === actor.chatId;
}

export function isIdeaCreator(actor: Pick<Actor, "userId">, idea: IdeaAuthor): boolean {
  return actor.userId !== undefined && actor.userId === idea.createdBy;
}

export function canViewIdea(actor: Actor, idea: IdeaOrigin & IdeaAuthor): boolean {
  return canManageIdea(actor, idea) || isIdeaCreator(actor, idea);
}

/**
 * Cashback and fee sharing. Admins approve an idea with its settings as they stand, so its creator can only change them
 * before approval; after that, what gets launched is what the admins saw, unless an admin changes it.
 */
export function canEditIdeaSettings(actor: Actor, idea: IdeaOrigin & IdeaAuthor & Pick<Proposal, "status">): boolean {
  return canManageIdea(actor, idea) || (idea.status === "pending" && isIdeaCreator(actor, idea));
}

/** Why this person can't start this kind of launch here, or undefined if they can. */
export function launchRefusal(
  mode: LaunchMode,
  actor: Actor,
  idea: IdeaOrigin & IdeaAuthor,
  inGroupChat: boolean
): string | undefined {
  if (mode === "api") return actor.isConfiguredAdmin ? undefined : API_LAUNCH_REFUSED;
  if (mode === "personal") return actor.isConfiguredAdmin || isIdeaCreator(actor, idea) ? undefined : PERSONAL_LAUNCH_REFUSED;
  if (!inGroupChat) return GROUP_LAUNCH_OUTSIDE_GROUP;
  if (!actor.isConfiguredAdmin && !actor.isAdminOfThisChat) return ADMIN_ONLY;
  return canManageIdea(actor, idea) ? undefined : IDEA_ELSEWHERE;
}

/**
 * The same rules once more when a queued job runs, without a Telegram context: a job can outlive the check that queued
 * it. Group admin status can't be re-read here, so a group job only has to match the idea's group.
 */
export function launchJobRefusal(
  job: { mode: LaunchMode; chatId: string; actorId?: number },
  idea: IdeaOrigin & IdeaAuthor,
  actorIsConfiguredAdmin: boolean
): string | undefined {
  if (actorIsConfiguredAdmin) return undefined;
  if (job.mode === "api") return API_LAUNCH_REFUSED;
  if (job.mode === "personal") return job.actorId !== undefined && job.actorId === idea.createdBy ? undefined : PERSONAL_LAUNCH_REFUSED;
  return idea.chatId !== undefined && idea.chatId === job.chatId ? undefined : IDEA_ELSEWHERE;
}
