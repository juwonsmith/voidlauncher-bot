// The permission rules on their own: no Telegram, no database, no .env. Run with `npm test`.
// test/e2e/permissions.mjs runs the same rules through the real bot.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADMIN_ONLY,
  API_LAUNCH_REFUSED,
  GROUP_LAUNCH_OUTSIDE_GROUP,
  IDEA_ELSEWHERE,
  IDEA_UNKNOWN_ORIGIN,
  PERSONAL_LAUNCH_ELSEWHERE,
  PERSONAL_LAUNCH_REFUSED,
  canCancelConfirmation,
  canEditIdeaSettings,
  canManageIdea,
  canViewIdea,
  ideaRefusal,
  API_LAUNCHPAD_REFUSED,
  PERSONAL_LAUNCHPAD_REFUSED,
  launchJobRefusal,
  launchRefusal,
  launchStateRefusal,
  launchpadSupportsMode,
  skipsApproval,
  type Actor
} from "../src/launchPolicy.js";

const OUR_GROUP = "-100111";
const STRANGERS_GROUP = "-100222";
const CREATOR = 2002;

const idea = { chatId: OUR_GROUP, createdBy: CREATOR, status: "approved" as const };
const pendingIdea = { ...idea, status: "pending" as const };
const legacyIdea = { chatId: undefined, createdBy: CREATOR, status: "pending" as const };

const person = (over: Partial<Actor>): Actor => ({
  userId: 5000,
  chatId: OUR_GROUP,
  inPrivateChat: false,
  isConfiguredAdmin: false,
  isAdminOfThisChat: false,
  ...over
});
const configuredAdmin = person({ userId: 1000, chatId: "1000", inPrivateChat: true, isConfiguredAdmin: true });
const ourAdmin = person({ userId: 2001, isAdminOfThisChat: true });
const ourMember = person({ userId: 2003 });
const creatorInGroup = person({ userId: CREATOR });
const creatorInDm = person({ userId: CREATOR, chatId: String(CREATOR), inPrivateChat: true });
// The creator, typing in a group their idea didn't come from.
const creatorElsewhere = person({ userId: CREATOR, chatId: STRANGERS_GROUP });
// Created a group and added the bot: an admin there, nothing here.
const stranger = person({ userId: 3000, chatId: STRANGERS_GROUP, isAdminOfThisChat: true });
// An admin of our group, typing in a group of their own.
const ourAdminElsewhere = person({ userId: 2001, chatId: STRANGERS_GROUP, isAdminOfThisChat: true });
// An anonymous admin of the stranger's group. Telegram gives every group's anonymous admins the same stand-in id, so the
// bot only knows they're an admin of the chat they're posting in.
const anonymousStranger = person({ userId: undefined, chatId: STRANGERS_GROUP, isAdminOfThisChat: true });

describe("canManageIdea", () => {
  it("lets a configured admin act from anywhere", () => assert.equal(canManageIdea(configuredAdmin, idea), true));
  it("lets the idea's group's admin act in that group", () => assert.equal(canManageIdea(ourAdmin, idea), true));
  it("refuses a stranger's group", () => assert.equal(canManageIdea(stranger, idea), false));
  it("refuses our admin from another group", () => assert.equal(canManageIdea(ourAdminElsewhere, idea), false));
  it("refuses a plain member", () => assert.equal(canManageIdea(ourMember, idea), false));
  it("doesn't let the creator approve their own idea", () => assert.equal(canManageIdea(creatorInGroup, idea), false));
  it("refuses an anonymous admin of another group", () => assert.equal(canManageIdea(anonymousStranger, idea), false));
  it("keeps ideas from before chat ids to configured admins", () => {
    assert.equal(canManageIdea(ourAdmin, legacyIdea), false);
    assert.equal(canManageIdea(stranger, legacyIdea), false);
    assert.equal(canManageIdea(configuredAdmin, legacyIdea), true);
  });
  it("doesn't match an unknown chat with an unknown origin", () => {
    assert.equal(canManageIdea(person({ chatId: undefined, isAdminOfThisChat: true }), legacyIdea), false);
  });
});

describe("ideaRefusal: what a refused admin is told", () => {
  it("says the idea belongs to another group", () => assert.equal(ideaRefusal(idea), IDEA_ELSEWHERE));
  it("says why an idea from before chat ids is the operator's", () => assert.equal(ideaRefusal(legacyIdea), IDEA_UNKNOWN_ORIGIN));
});

describe("launchRefusal: API mode, the operator's wallet", () => {
  it("allows a configured admin", () => assert.equal(launchRefusal("api", configuredAdmin, idea, false), undefined));
  it("refuses a stranger's group", () => assert.equal(launchRefusal("api", stranger, { ...idea, chatId: STRANGERS_GROUP }, true), API_LAUNCH_REFUSED));
  it("refuses the idea's own group's admin", () => assert.equal(launchRefusal("api", ourAdmin, idea, true), API_LAUNCH_REFUSED));
  it("refuses the creator", () => assert.equal(launchRefusal("api", creatorInGroup, idea, true), API_LAUNCH_REFUSED));
  it("refuses an anonymous admin", () => assert.equal(launchRefusal("api", anonymousStranger, { ...idea, chatId: STRANGERS_GROUP }, true), API_LAUNCH_REFUSED));
});

describe("launchRefusal: group mode, the group's wallet", () => {
  it("allows the idea's group's admin", () => assert.equal(launchRefusal("group", ourAdmin, idea, true), undefined));
  it("allows a configured admin in any group", () => assert.equal(launchRefusal("group", configuredAdmin, idea, true), undefined));
  it("refuses a stranger's group", () => assert.equal(launchRefusal("group", stranger, idea, true), IDEA_ELSEWHERE));
  it("tells a group admin why an idea from before chat ids isn't theirs", () => assert.equal(launchRefusal("group", ourAdmin, legacyIdea, true), IDEA_UNKNOWN_ORIGIN));
  it("refuses a plain member", () => assert.equal(launchRefusal("group", ourMember, idea, true), ADMIN_ONLY));
  it("refuses outside a group, even a configured admin", () => {
    assert.equal(launchRefusal("group", configuredAdmin, idea, false), GROUP_LAUNCH_OUTSIDE_GROUP);
  });
  it("lets a stranger launch their own group's idea", () => {
    assert.equal(launchRefusal("group", stranger, { ...idea, chatId: STRANGERS_GROUP }, true), undefined);
  });
  it("lets an anonymous admin launch their own group's idea", () => {
    assert.equal(launchRefusal("group", anonymousStranger, { ...idea, chatId: STRANGERS_GROUP }, true), undefined);
  });
});

describe("launchRefusal: personal mode, the caller's wallet", () => {
  it("allows the creator in the idea's group", () => assert.equal(launchRefusal("personal", creatorInGroup, idea, true), undefined));
  it("allows the creator in a DM", () => assert.equal(launchRefusal("personal", creatorInDm, idea, false), undefined));
  it("sends the creator to a DM or their group from anywhere else", () => {
    assert.equal(launchRefusal("personal", creatorElsewhere, idea, true), PERSONAL_LAUNCH_ELSEWHERE);
  });
  it("allows the creator of an idea from before chat ids only in a DM", () => {
    assert.equal(launchRefusal("personal", creatorInDm, legacyIdea, false), undefined);
    assert.equal(launchRefusal("personal", creatorInGroup, legacyIdea, true), PERSONAL_LAUNCH_ELSEWHERE);
  });
  it("allows a configured admin", () => assert.equal(launchRefusal("personal", configuredAdmin, idea, false), undefined));
  it("refuses a group admin who isn't the creator", () => assert.equal(launchRefusal("personal", ourAdmin, idea, true), PERSONAL_LAUNCH_REFUSED));
  it("refuses a member launching someone else's idea", () => assert.equal(launchRefusal("personal", ourMember, idea, true), PERSONAL_LAUNCH_REFUSED));
  it("refuses a stranger", () => assert.equal(launchRefusal("personal", stranger, idea, true), PERSONAL_LAUNCH_REFUSED));
  it("refuses someone with no user id, like an anonymous admin", () => {
    assert.equal(launchRefusal("personal", anonymousStranger, idea, true), PERSONAL_LAUNCH_REFUSED);
    assert.equal(launchRefusal("personal", person({ userId: undefined }), idea, true), PERSONAL_LAUNCH_REFUSED);
  });
});

describe("launchJobRefusal: a queued job that outlived the check", () => {
  const job = (over: Partial<Parameters<typeof launchJobRefusal>[0]>) => ({ mode: "group" as const, chatId: OUR_GROUP, actorId: 2001, ...over });
  it("refuses an API job not started by a configured admin", () => assert.equal(launchJobRefusal(job({ mode: "api" }), idea, false), API_LAUNCH_REFUSED));
  it("allows an API job from a configured admin", () => assert.equal(launchJobRefusal(job({ mode: "api" }), idea, true), undefined));
  it("refuses a group job from another group", () => assert.equal(launchJobRefusal(job({ chatId: STRANGERS_GROUP }), idea, false), IDEA_ELSEWHERE));
  it("allows a group job from the idea's group", () => assert.equal(launchJobRefusal(job({}), idea, false), undefined));
  it("refuses a group job on an idea with no known group", () => assert.equal(launchJobRefusal(job({}), legacyIdea, false), IDEA_UNKNOWN_ORIGIN));
  it("refuses a personal job from someone else", () => assert.equal(launchJobRefusal(job({ mode: "personal" }), idea, false), PERSONAL_LAUNCH_REFUSED));
  it("allows a personal job from the creator", () => assert.equal(launchJobRefusal(job({ mode: "personal", actorId: CREATOR }), idea, false), undefined));
  it("refuses a personal job with no actor", () => assert.equal(launchJobRefusal(job({ mode: "personal", actorId: undefined }), idea, false), PERSONAL_LAUNCH_REFUSED));
});

describe("canViewIdea", () => {
  it("shows the creator their idea in a DM", () => assert.equal(canViewIdea(creatorInDm, idea), true));
  it("doesn't read it out in a group it didn't come from, even for its creator", () => assert.equal(canViewIdea(creatorElsewhere, idea), false));
  it("shows anyone in the idea's own group, where its card was posted", () => {
    assert.equal(canViewIdea(ourMember, idea), true);
    assert.equal(canViewIdea(ourAdmin, idea), true);
  });
  it("shows a configured admin anywhere", () => assert.equal(canViewIdea(configuredAdmin, idea), true));
  it("hides it from a stranger's group", () => assert.equal(canViewIdea(stranger, idea), false));
  it("keeps an idea from before chat ids to its creator's DM and the operator", () => {
    assert.equal(canViewIdea(ourMember, legacyIdea), false);
    assert.equal(canViewIdea(creatorInDm, legacyIdea), true);
    assert.equal(canViewIdea(configuredAdmin, legacyIdea), true);
  });
});

describe("canEditIdeaSettings: fee sharing can move money", () => {
  it("refuses a stranger's group, which could redirect the fees", () => {
    assert.equal(canEditIdeaSettings(stranger, pendingIdea), false);
    assert.equal(canEditIdeaSettings(stranger, idea), false);
  });
  it("lets the creator edit before approval, from the idea's group or a DM", () => {
    assert.equal(canEditIdeaSettings(creatorInGroup, pendingIdea), true);
    assert.equal(canEditIdeaSettings(creatorInDm, pendingIdea), true);
  });
  it("doesn't let the creator edit from a group the idea didn't come from", () => {
    assert.equal(canEditIdeaSettings(creatorElsewhere, pendingIdea), false);
  });
  it("stops the creator after approval, so admins launch what they approved", () => {
    assert.equal(canEditIdeaSettings(creatorInGroup, idea), false);
    assert.equal(canEditIdeaSettings(creatorInDm, idea), false);
  });
  it("lets the idea's group's admin edit", () => assert.equal(canEditIdeaSettings(ourAdmin, idea), true));
  it("lets a configured admin edit", () => assert.equal(canEditIdeaSettings(configuredAdmin, idea), true));
  it("refuses a plain member", () => assert.equal(canEditIdeaSettings(ourMember, pendingIdea), false));
  it("refuses an anonymous admin of another group", () => assert.equal(canEditIdeaSettings(anonymousStranger, pendingIdea), false));
});

describe("canCancelConfirmation: backing out of a spend card", () => {
  it("lets the creator cancel from a DM or the idea's group", () => {
    assert.equal(canCancelConfirmation(creatorInDm, idea), true);
    assert.equal(canCancelConfirmation(creatorInGroup, idea), true);
  });
  it("doesn't let the creator cancel from somewhere else", () => assert.equal(canCancelConfirmation(creatorElsewhere, idea), false));
  it("lets the idea's group's admin and a configured admin cancel", () => {
    assert.equal(canCancelConfirmation(ourAdmin, idea), true);
    assert.equal(canCancelConfirmation(configuredAdmin, idea), true);
  });
  it("refuses a stranger and a plain member", () => {
    assert.equal(canCancelConfirmation(stranger, idea), false);
    assert.equal(canCancelConfirmation(ourMember, idea), false);
  });
});

describe("launchpadSupportsMode: which wallet can sign which launchpad", () => {
  it("lets a group wallet launch anywhere", () => {
    for (const launchpad of ["pumpfun", "bonk", "bags", "robinhood", "elysium"] as const) {
      assert.equal(launchpadSupportsMode("group", launchpad), true, launchpad);
    }
  });
  it("lets a personal wallet launch Pump.fun, Robinhood Chain and Elysium only", () => {
    assert.deepEqual(
      (["pumpfun", "bonk", "bags", "robinhood", "elysium"] as const).filter((launchpad) => launchpadSupportsMode("personal", launchpad)),
      ["pumpfun", "robinhood", "elysium"]
    );
  });
  it("lets the API signer launch Pump.fun and Bonk only", () => {
    assert.deepEqual(
      (["pumpfun", "bonk", "bags", "robinhood", "elysium"] as const).filter((launchpad) => launchpadSupportsMode("api", launchpad)),
      ["pumpfun", "bonk"]
    );
  });
});

describe("launchStateRefusal: whether an idea can be launched at all", () => {
  const ready = { id: 7, status: "approved" as const, launchpad: "pumpfun" as const, createdBy: CREATOR };
  it("allows an approved idea", () => assert.equal(launchStateRefusal("group", ready), undefined));
  it("refuses a pending idea", () => assert.match(launchStateRefusal("group", { ...ready, status: "pending" })!, /must be approved/));
  it("lets only the creator launch a pending idea, and only from their own wallet", () => {
    const waiting = { ...ready, status: "pending" as const };
    assert.equal(launchStateRefusal("personal", waiting, CREATOR), undefined);
    assert.match(launchStateRefusal("personal", waiting, CREATOR + 1)!, /must be approved/);
    assert.match(launchStateRefusal("personal", waiting)!, /must be approved/, "an anonymous sender is nobody");
    assert.match(launchStateRefusal("group", waiting, CREATOR)!, /must be approved/);
    assert.match(launchStateRefusal("api", waiting, CREATOR)!, /must be approved/);
    assert.equal(launchStateRefusal("personal", { ...waiting, launchpad: "bonk" }, CREATOR), PERSONAL_LAUNCHPAD_REFUSED);
    assert.match(launchStateRefusal("personal", { ...waiting, status: "rejected" }, CREATOR)!, /rejected/, "a rejection still stops it");
    assert.equal(skipsApproval("personal", undefined, { createdBy: CREATOR }), false);
  });
  it("refuses a launched idea", () => assert.match(launchStateRefusal("group", { ...ready, status: "launched" })!, /already launched/));
  it("refuses a rejected idea", () => assert.match(launchStateRefusal("group", { ...ready, status: "rejected" })!, /rejected/));
  it("refuses Launch Me on Bonk and Bags", () => {
    assert.equal(launchStateRefusal("personal", { ...ready, launchpad: "bonk" }), PERSONAL_LAUNCHPAD_REFUSED);
    assert.equal(launchStateRefusal("personal", { ...ready, launchpad: "bags" }), PERSONAL_LAUNCHPAD_REFUSED);
  });
  it("refuses an API launch on Bags and EVM", () => {
    assert.equal(launchStateRefusal("api", { ...ready, launchpad: "bags" }), API_LAUNCHPAD_REFUSED);
    assert.equal(launchStateRefusal("api", { ...ready, launchpad: "elysium" }), API_LAUNCHPAD_REFUSED);
  });
});
