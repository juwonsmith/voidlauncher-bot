// The permission rules on their own: no Telegram, no database, no .env. Run with `npm test`.
// test/e2e/permissions.mjs runs the same rules through the real bot.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADMIN_ONLY,
  API_LAUNCH_REFUSED,
  GROUP_LAUNCH_OUTSIDE_GROUP,
  IDEA_ELSEWHERE,
  PERSONAL_LAUNCH_REFUSED,
  canEditIdeaSettings,
  canManageIdea,
  canViewIdea,
  launchJobRefusal,
  launchRefusal,
  type Actor
} from "../src/launchPolicy.js";

const OUR_GROUP = "-100111";
const STRANGERS_GROUP = "-100222";
const CREATOR = 2002;

const idea = { chatId: OUR_GROUP, createdBy: CREATOR, status: "approved" as const };
const legacyIdea = { chatId: undefined, createdBy: CREATOR, status: "pending" as const };

const person = (over: Partial<Actor>): Actor => ({
  userId: 5000,
  chatId: OUR_GROUP,
  isConfiguredAdmin: false,
  isAdminOfThisChat: false,
  ...over
});
const configuredAdmin = person({ userId: 1000, chatId: "1000", isConfiguredAdmin: true });
const ourAdmin = person({ userId: 2001, isAdminOfThisChat: true });
const ourMember = person({ userId: 2003 });
const creatorInGroup = person({ userId: CREATOR });
// Created a group and added the bot: an admin there, nothing here.
const stranger = person({ userId: 3000, chatId: STRANGERS_GROUP, isAdminOfThisChat: true });
// An admin of our group, typing in a group of their own.
const ourAdminElsewhere = person({ userId: 2001, chatId: STRANGERS_GROUP, isAdminOfThisChat: true });

describe("canManageIdea", () => {
  it("lets a configured admin act from anywhere", () => assert.equal(canManageIdea(configuredAdmin, idea), true));
  it("lets the idea's group's admin act in that group", () => assert.equal(canManageIdea(ourAdmin, idea), true));
  it("refuses a stranger's group", () => assert.equal(canManageIdea(stranger, idea), false));
  it("refuses our admin from another group", () => assert.equal(canManageIdea(ourAdminElsewhere, idea), false));
  it("refuses a plain member", () => assert.equal(canManageIdea(ourMember, idea), false));
  it("doesn't let the creator approve their own idea", () => assert.equal(canManageIdea(creatorInGroup, idea), false));
  it("keeps ideas from before chat ids to configured admins", () => {
    assert.equal(canManageIdea(ourAdmin, legacyIdea), false);
    assert.equal(canManageIdea(stranger, legacyIdea), false);
    assert.equal(canManageIdea(configuredAdmin, legacyIdea), true);
  });
  it("doesn't match an unknown chat with an unknown origin", () => {
    assert.equal(canManageIdea(person({ chatId: undefined, isAdminOfThisChat: true }), legacyIdea), false);
  });
});

describe("launchRefusal: API mode, the operator's wallet", () => {
  it("allows a configured admin", () => assert.equal(launchRefusal("api", configuredAdmin, idea, false), undefined));
  it("refuses a stranger's group", () => assert.equal(launchRefusal("api", stranger, { ...idea, chatId: STRANGERS_GROUP }, true), API_LAUNCH_REFUSED));
  it("refuses the idea's own group's admin", () => assert.equal(launchRefusal("api", ourAdmin, idea, true), API_LAUNCH_REFUSED));
  it("refuses the creator", () => assert.equal(launchRefusal("api", creatorInGroup, idea, true), API_LAUNCH_REFUSED));
});

describe("launchRefusal: group mode, the group's wallet", () => {
  it("allows the idea's group's admin", () => assert.equal(launchRefusal("group", ourAdmin, idea, true), undefined));
  it("allows a configured admin in any group", () => assert.equal(launchRefusal("group", configuredAdmin, idea, true), undefined));
  it("refuses a stranger's group", () => assert.equal(launchRefusal("group", stranger, idea, true), IDEA_ELSEWHERE));
  it("refuses a plain member", () => assert.equal(launchRefusal("group", ourMember, idea, true), ADMIN_ONLY));
  it("refuses outside a group, even a configured admin", () => {
    assert.equal(launchRefusal("group", configuredAdmin, idea, false), GROUP_LAUNCH_OUTSIDE_GROUP);
  });
  it("lets a stranger launch their own group's idea", () => {
    assert.equal(launchRefusal("group", stranger, { ...idea, chatId: STRANGERS_GROUP }, true), undefined);
  });
});

describe("launchRefusal: personal mode, the caller's wallet", () => {
  it("allows the creator, in any chat", () => {
    assert.equal(launchRefusal("personal", creatorInGroup, idea, true), undefined);
    assert.equal(launchRefusal("personal", person({ userId: CREATOR, chatId: String(CREATOR) }), idea, false), undefined);
  });
  it("allows a configured admin", () => assert.equal(launchRefusal("personal", configuredAdmin, idea, false), undefined));
  it("refuses a group admin who isn't the creator", () => assert.equal(launchRefusal("personal", ourAdmin, idea, true), PERSONAL_LAUNCH_REFUSED));
  it("refuses a member launching someone else's idea", () => assert.equal(launchRefusal("personal", ourMember, idea, true), PERSONAL_LAUNCH_REFUSED));
  it("refuses a stranger", () => assert.equal(launchRefusal("personal", stranger, idea, true), PERSONAL_LAUNCH_REFUSED));
  it("refuses someone with no user id", () => assert.equal(launchRefusal("personal", person({ userId: undefined }), idea, true), PERSONAL_LAUNCH_REFUSED));
});

describe("launchJobRefusal: a queued job that outlived the check", () => {
  const job = (over: Partial<Parameters<typeof launchJobRefusal>[0]>) => ({ mode: "group" as const, chatId: OUR_GROUP, actorId: 2001, ...over });
  it("refuses an API job not started by a configured admin", () => assert.equal(launchJobRefusal(job({ mode: "api" }), idea, false), API_LAUNCH_REFUSED));
  it("allows an API job from a configured admin", () => assert.equal(launchJobRefusal(job({ mode: "api" }), idea, true), undefined));
  it("refuses a group job from another group", () => assert.equal(launchJobRefusal(job({ chatId: STRANGERS_GROUP }), idea, false), IDEA_ELSEWHERE));
  it("allows a group job from the idea's group", () => assert.equal(launchJobRefusal(job({}), idea, false), undefined));
  it("refuses a group job on an idea with no known group", () => assert.equal(launchJobRefusal(job({}), legacyIdea, false), IDEA_ELSEWHERE));
  it("refuses a personal job from someone else", () => assert.equal(launchJobRefusal(job({ mode: "personal" }), idea, false), PERSONAL_LAUNCH_REFUSED));
  it("allows a personal job from the creator", () => assert.equal(launchJobRefusal(job({ mode: "personal", actorId: CREATOR }), idea, false), undefined));
  it("refuses a personal job with no actor", () => assert.equal(launchJobRefusal(job({ mode: "personal", actorId: undefined }), idea, false), PERSONAL_LAUNCH_REFUSED));
});

describe("canViewIdea", () => {
  it("shows the creator their idea anywhere", () => assert.equal(canViewIdea(person({ userId: CREATOR, chatId: "elsewhere" }), idea), true));
  it("shows the idea's group's admin", () => assert.equal(canViewIdea(ourAdmin, idea), true));
  it("hides it from a stranger's group", () => assert.equal(canViewIdea(stranger, idea), false));
});

describe("canEditIdeaSettings: fee sharing can move money", () => {
  const pending = { ...idea, status: "pending" as const };
  it("refuses a stranger's group, which could redirect the fees", () => {
    assert.equal(canEditIdeaSettings(stranger, pending), false);
    assert.equal(canEditIdeaSettings(stranger, idea), false);
  });
  it("lets the creator edit before approval", () => assert.equal(canEditIdeaSettings(creatorInGroup, pending), true));
  it("stops the creator after approval, so admins launch what they approved", () => assert.equal(canEditIdeaSettings(creatorInGroup, idea), false));
  it("lets the idea's group's admin edit", () => assert.equal(canEditIdeaSettings(ourAdmin, idea), true));
  it("lets a configured admin edit", () => assert.equal(canEditIdeaSettings(configuredAdmin, idea), true));
  it("refuses a plain member", () => assert.equal(canEditIdeaSettings(ourMember, pending), false));
});
