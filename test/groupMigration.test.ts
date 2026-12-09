// Helpers for groups that become supergroups: no Telegram, no database, no .env. Run with `npm test`.
// test/e2e/group-migration.mjs runs the move itself through the real bot.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GroupMove } from "../src/db.js";
import { groupMoveNotice, groupMoveSummary, isBasicGroupChatId, upgradedChatIdFrom } from "../src/groupMigration.js";

const SOLANA = { scope: "group_portal" as const, address: "So1anaWa11etAddressXXXXXXXXXXXXXXXXXXXXXXX" };
const ROBINHOOD = { scope: "group_evm" as const, address: "0x00000000000000000000000000000000000000aa" };

describe("which chats can be upgraded", () => {
  it("knows basic groups from supergroups by their ids", () => {
    assert.equal(isBasicGroupChatId("-123456789"), true);
    assert.equal(isBasicGroupChatId("-4012345678"), true);
    assert.equal(isBasicGroupChatId("-999999999999"), true);
    assert.equal(isBasicGroupChatId("-1000000000001"), false);
    assert.equal(isBasicGroupChatId("-1001234567890"), false);
  });

  it("never takes a user or anything else for a group", () => {
    assert.equal(isBasicGroupChatId("123456789"), false);
    assert.equal(isBasicGroupChatId("-"), false);
    assert.equal(isBasicGroupChatId("-12a"), false);
    assert.equal(isBasicGroupChatId(""), false);
  });
});

describe("Telegram's answer for an upgraded group", () => {
  // The shape Telegraf throws: the API's error body, with a getter for its parameters.
  const telegramError = (parameters?: Record<string, unknown>) => {
    const response = { ok: false, error_code: 400, description: "Bad Request: group chat was upgraded to a supergroup chat", parameters };
    return Object.assign(new Error(`400: ${response.description}`), { response, parameters });
  };

  it("reads the group's new id", () => {
    assert.equal(upgradedChatIdFrom(telegramError({ migrate_to_chat_id: -1001234567890 })), "-1001234567890");
    assert.equal(upgradedChatIdFrom({ response: { parameters: { migrate_to_chat_id: -1009 } } }), "-1009");
  });

  it("finds nothing in any other failure", () => {
    assert.equal(upgradedChatIdFrom(telegramError()), undefined);
    assert.equal(upgradedChatIdFrom(telegramError({ retry_after: 5 })), undefined);
    assert.equal(upgradedChatIdFrom(new Error("Forbidden: bot was kicked from the group chat")), undefined);
    assert.equal(upgradedChatIdFrom(telegramError({ migrate_to_chat_id: "not an id" })), undefined);
    assert.equal(upgradedChatIdFrom(telegramError({ migrate_to_chat_id: 1.5 })), undefined);
    assert.equal(upgradedChatIdFrom(undefined), undefined);
    assert.equal(upgradedChatIdFrom("400"), undefined);
  });
});

describe("what the group is told", () => {
  it("says nothing about a clean move", () => {
    assert.equal(groupMoveNotice([], []), undefined);
  });

  it("names a kept wallet and how to reach it", () => {
    const notice = groupMoveNotice([], [ROBINHOOD]) ?? "";
    assert.match(notice, /EVM \(Robinhood Chain \+ Elysium\): <code>0x0{38}aa<\/code>/);
    assert.match(notice, /\/exportgroupwallet/);
    assert.match(notice, /\/claimfees/);
    assert.doesNotMatch(notice, /Back with the group/);
  });

  it("says when wallets are back", () => {
    const notice = groupMoveNotice([SOLANA], []) ?? "";
    assert.match(notice, /Back with the group/);
    assert.match(notice, new RegExp(`Solana: <code>${SOLANA.address}</code>`));
    assert.doesNotMatch(notice, /exportgroupwallet/);
  });
});

describe("what an operator who moved a group is told", () => {
  const move = (over: Partial<GroupMove>): GroupMove => ({
    firstSeen: true,
    proposals: 0,
    launchJobs: 0,
    launchAttempts: 0,
    customCaOrders: 0,
    movedWallets: [],
    keptWallets: [],
    ...over
  });
  const wallet = (fields: typeof SOLANA | typeof ROBINHOOD) =>
    ({ id: 1, scopeId: "-4001", encryptedSecretKey: "x", provider: "local", createdAt: "", ...fields }) as GroupMove["movedWallets"][number];

  it("lists what moved and what was kept", () => {
    const summary = groupMoveSummary("-4001", "-1000000004001", move({ movedWallets: [wallet(SOLANA)], keptWallets: [wallet(ROBINHOOD)], launchAttempts: 1, proposals: 2 }));
    assert.match(summary, /Wallets moved:\nSolana: <code>So1ana/);
    assert.match(summary, /Kept under the old id/);
    assert.match(summary, /Also moved: 2 ideas, 1 launch attempt\./);
  });

  it("says when there was nothing left to move", () => {
    assert.match(groupMoveSummary("-4001", "-1000000004001", move({ firstSeen: false })), /had already been moved/);
  });
});
