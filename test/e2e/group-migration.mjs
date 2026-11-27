// End-to-end run of the real bot (dist/index.js) against a fake Telegram API and a throwaway in-memory Postgres, for
// groups that Telegram upgrades to supergroups. An upgrade gives a group a new chat id, and the bot keeps a group's
// wallets, ideas and launches under its chat id. Plays:
// - a group upgrading while the bot watches, with Telegram's two service messages in either order, then again;
// - a group whose admin made a new wallet in the supergroup before the bot heard about the upgrade: nothing may be
//   overwritten, and the old wallet has to stay reachable;
// - the group's owner exporting, and its admins checking creator fees, afterwards;
// - /migrategroup, for a group that upgraded before the bot followed upgrades.
// DRY_RUN stays on and every RPC is a dead port, so nothing can reach a chain. The bot runs from a temp folder, so the
// repo's .env (production settings) is never loaded. Exported keys are checked for, never printed.
//
// usage: npm run build, then
//   PGTEST_DIR=<folder with @electric-sql/pglite and @electric-sql/pglite-socket installed> node test/e2e/group-migration.mjs
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOT_DIR = path.resolve(HERE, "..", "..");
const PGTEST_DIR = process.env.PGTEST_DIR;
if (!PGTEST_DIR) throw new Error("Set PGTEST_DIR to a folder with @electric-sql/pglite and @electric-sql/pglite-socket installed.");
const fromPgTest = (entry) => import(pathToFileURL(path.join(PGTEST_DIR, "node_modules", entry)).href);
const { PGlite } = await fromPgTest("@electric-sql/pglite/dist/index.js");
const { PGLiteSocketServer } = await fromPgTest("@electric-sql/pglite-socket/dist/index.js");
const policy = await import(pathToFileURL(path.join(BOT_DIR, "dist", "launchPolicy.js")).href);

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-group-migration-"));
const TELEGRAM_PORT = 8193;
const DB_PORT = 5546;
const DEAD_RPC = "http://127.0.0.1:9";

const U = { owner: 2000, admin: 2001, member: 2003, stranger: 3000, operator: 1000 };
const OURS = new Map([
  [U.owner, "creator"],
  [U.admin, "administrator"],
  [U.member, "member"]
]);
// Basic groups have ids above -1000000000000; a supergroup's id is -100 followed by its own id.
const A = "-4001"; // upgrades while the bot watches
const A_SUPER = "-1000000004001";
const C = "-4002"; // an admin makes a new wallet in the supergroup before the bot hears about the upgrade
const C_SUPER = "-1000000004002";
const D = "-4003"; // upgraded before the bot followed upgrades: an operator moves it with /migrategroup
const D_SUPER = "-1000000004003";
const E = "-4004"; // a basic group that never upgrades
const S = "-1000000005000"; // a stranger's supergroup
const MEMBERS = new Map([
  [A, OURS],
  [A_SUPER, OURS],
  [C, OURS],
  [C_SUPER, OURS],
  [D, OURS],
  [D_SUPER, OURS],
  [E, OURS],
  [S, new Map([[U.stranger, "creator"]])]
]);
/** Old chat id -> new chat id, from the moment Telegram upgrades the group. */
const UPGRADED = new Map();
const UPGRADED_ERROR = "Bad Request: group chat was upgraded to a supergroup chat";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Math.floor(Date.now() / 1000);

let failures = 0;
let passes = 0;
const check = (name, ok, detail = "") => {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${String(detail).split("\n")[0].slice(0, 140)})` : ""}`);
};

// ---------- Fake Telegram Bot API ----------
const calls = [];
let queue = [];
let poll;
let nextUpdateId = 1;
let nextMessageId = 5000;
let nextCallbackId = 1;

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const ok = (res, result) => send(res, 200, { ok: true, result });
const bad = (res, description) => send(res, 400, { ok: false, error_code: 400, description });
// What Telegram answers a call that writes to a group's old id: the id the group has now.
const upgradedAnswer = (res, chatId) =>
  send(res, 400, { ok: false, error_code: 400, description: UPGRADED_ERROR, parameters: { migrate_to_chat_id: Number(UPGRADED.get(chatId)) } });
const isBasicGroup = (id) => BigInt(id) > -1_000_000_000_000n;
const chat = (id) => {
  const key = String(id);
  if (!MEMBERS.has(key)) return { id: Number(key), type: "private", first_name: "User" };
  return { id: Number(key), type: isBasicGroup(key) ? "group" : "supergroup", title: `Group ${key}` };
};

function flushPoll() {
  if (!poll) return;
  const pending = queue.filter((update) => update.update_id >= poll.offset);
  if (pending.length === 0) return;
  const { res } = poll;
  poll = undefined;
  ok(res, pending);
}

const telegram = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const method = req.url.split("?")[0].split("/").pop();
  const payload = body ? JSON.parse(body) : {};
  if (method !== "getUpdates") calls.push({ method, payload });
  const chatId = payload.chat_id === undefined ? undefined : String(payload.chat_id);

  switch (method) {
    case "getMe":
      return ok(res, { id: 999, is_bot: true, first_name: "VoidLauncher", username: "VoidLauncherBot" });
    case "getUpdates": {
      const offset = payload.offset ?? 0;
      queue = queue.filter((update) => update.update_id >= offset);
      poll = { res, offset };
      flushPoll();
      setTimeout(() => {
        if (poll?.res === res) {
          poll = undefined;
          ok(res, []);
        }
      }, 400);
      return;
    }
    case "sendMessage":
      if (UPGRADED.has(chatId)) return upgradedAnswer(res, chatId);
      return ok(res, { message_id: ++nextMessageId, date: now(), chat: chat(chatId), text: payload.text });
    case "sendChatAction":
      if (UPGRADED.has(chatId)) return upgradedAnswer(res, chatId);
      return MEMBERS.has(chatId) ? ok(res, true) : bad(res, "Bad Request: chat not found");
    case "editMessageText":
      return ok(res, { message_id: payload.message_id, date: now(), chat: chat(chatId), text: payload.text });
    case "getChatMember": {
      // Reading an upgraded group's old id gets no useful answer, so the bot mustn't depend on one.
      if (UPGRADED.has(chatId)) return bad(res, UPGRADED_ERROR);
      const members = MEMBERS.get(chatId);
      if (!members) return bad(res, "Bad Request: chat not found");
      return ok(res, { status: members.get(Number(payload.user_id)) ?? "left", user: { id: Number(payload.user_id), is_bot: false, first_name: "User" } });
    }
    case "getChat":
      if (UPGRADED.has(chatId)) return bad(res, UPGRADED_ERROR);
      return MEMBERS.has(chatId) ? ok(res, chat(chatId)) : bad(res, "Bad Request: chat not found");
    default:
      return ok(res, true);
  }
});

const user = (id) => ({ id, is_bot: false, first_name: `User${id}`, username: `user${id}` });
function push(update) {
  queue.push({ update_id: nextUpdateId++, ...update });
  flushPoll();
}
function sendText(from, chatId, text) {
  const mark = calls.length;
  const command = text.startsWith("/") ? text.split(/\s+/)[0] : undefined;
  push({
    message: {
      message_id: ++nextMessageId,
      date: now(),
      chat: chat(chatId),
      from: user(from),
      text,
      ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {})
    }
  });
  return mark;
}
function tap(from, chatId, data) {
  const mark = calls.length;
  push({
    callback_query: {
      id: String(nextCallbackId++),
      from: user(from),
      chat_instance: "e2e",
      data,
      message: { message_id: ++nextMessageId, date: now(), chat: chat(chatId), text: "card" }
    }
  });
  return mark;
}
/** Telegram upgrades a group: from now on its old id only answers with the new one. */
const upgrade = (from, to) => UPGRADED.set(from, to);
const serviceMessage = (field, chatId, otherId) =>
  push({ message: { message_id: ++nextMessageId, date: now(), chat: chat(chatId), from: user(U.owner), [field]: Number(otherId) } });
/** Posted in the old group. */
const migrateTo = (from, to) => serviceMessage("migrate_to_chat_id", from, to);
/** Posted in the new supergroup. */
const migrateFrom = (from, to) => serviceMessage("migrate_from_chat_id", to, from);

async function waitFor(mark, predicate, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = calls.slice(mark).find(predicate);
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const messageTo = (chatId, includes) => (c) =>
  c.method === "sendMessage" && String(c.payload.chat_id) === String(chatId) && (!includes || c.payload.text.includes(includes));
/** A command, and the first thing the bot says back in that chat. */
const say = async (from, chatId, text) => (await waitFor(sendText(from, chatId, text), messageTo(chatId), `a reply to ${text}`)).payload.text;
const buttons = (call) => (call.payload.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data).filter(Boolean);
const evmIn = (text) => text.match(/0x[0-9a-fA-F]{40}/)?.[0];
const short = (address) => `${address.slice(0, 4)}...${address.slice(-4)}`;

async function refusedCommand(name, from, chatId, text, expected) {
  const reply = await say(from, chatId, text);
  check(name, reply === expected, reply);
}

// The bot's own logs: each followed upgrade is a group_migrated line.
function logEvents(file) {
  const logPath = path.join(WORK_DIR, file);
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return line ? [JSON.parse(line)] : [];
      } catch {
        return []; // a line still being written
      }
    });
}
const movesOf = (from) => logEvents("app.jsonl").filter((entry) => entry.event === "group_migrated" && entry.from === from);
async function waitForMoves(from, count) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const failed = logEvents("error.jsonl").find((entry) => entry.event === "group_migration_failed");
    if (failed) throw new Error(`group_migration_failed: ${failed.error}`);
    if (movesOf(from).length >= count) return movesOf(from);
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${count} moves of ${from} (saw ${movesOf(from).length})`);
}

async function scenario(name, run) {
  console.log(`\n--- ${name}`);
  try {
    await run();
  } catch (error) {
    check(name, false, error.message);
  }
}

// ---------- Run ----------
const env = {
  ...process.env,
  BOT_DIR,
  FAKE_TELEGRAM_ROOT: `http://127.0.0.1:${TELEGRAM_PORT}`,
  TELEGRAM_BOT_TOKEN: "123456:E2E-TEST",
  ADMIN_TELEGRAM_IDS: String(U.operator),
  ALLOW_GROUP_ADMINS: "true",
  DATABASE_URL: `postgres://postgres@127.0.0.1:${DB_PORT}/postgres`,
  DATABASE_POOL_MAX: "1",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"),
  DRY_RUN: "true",
  SOLANA_RPC_URL: DEAD_RPC,
  ROBINHOOD_RPC_URL: DEAD_RPC,
  BALANCE_CHECK_ATTEMPTS: "1",
  RATE_LIMIT_MAX_UPDATES: "2000",
  LOG_DIR: WORK_DIR,
  SEED_SOLANA_GROUPS: JSON.stringify({ A, C, D, E, S }),
  STALE_CHAT: A,
  LATE_CHAT: D,
  ADMIN: String(U.admin)
};
for (const name of ["HEALTHCHECK_PORT", "PUMPFUN_SIGNER_PRIVATE_KEY", "PUMPPORTAL_API_KEY", "BAGS_API_KEY", "PINATA_JWT", "GRINDER_API_TOKEN"]) {
  delete env[name];
}

const pglite = await PGlite.create();
const database = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: "127.0.0.1" });
await database.start();
await new Promise((resolve) => telegram.listen(TELEGRAM_PORT, "127.0.0.1", resolve));

function runNode(args, logName) {
  const child = spawn(process.execPath, args, { cwd: WORK_DIR, env });
  const log = fs.createWriteStream(path.join(WORK_DIR, logName));
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  return child;
}

const seed = runNode([path.join(HERE, "group-migration-seed.mjs")], "seed.log");
const seedExit = await new Promise((resolve) => seed.on("exit", resolve));
await sleep(300);
const seedLog = fs.readFileSync(path.join(WORK_DIR, "seed.log"), "utf8").trim();
if (seedExit !== 0) throw new Error(`seed failed:\n${seedLog}`);
const seeded = JSON.parse(seedLog.split("\n").pop());
console.log("seeded ideas, jobs and Solana wallets for", Object.keys(seeded.solana).join(", "));

const startMark = calls.length;
const bot = runNode(["--require", path.join(HERE, "patch-telegram.cjs"), path.join(BOT_DIR, "dist", "index.js")], "bot.log");
bot.on("exit", (code) => console.log(`bot exited with ${code}`));
await waitFor(startMark, (c) => c.method === "setMyCommands", "the bot to start", 280_000);
await sleep(1500);
console.log("bot started (DRY_RUN=true)");

const evm = {};
let evmNewC;

await scenario("before any upgrade", async () => {
  for (const group of [A, C, D, E]) evm[group] = evmIn(await say(U.admin, group, "/rhgroupwallet"));
  check("each group makes its Robinhood wallet", [A, C, D, E].every((group) => evm[group]), JSON.stringify(evm));
  const balance = await say(U.member, A, "/groupbalance");
  check("a group sees its Solana wallet", balance.includes(seeded.solana.A), balance);
  // D upgrades now, and the bot never hears of it: what happened to every group before the bot followed upgrades.
  upgrade(D, D_SUPER);
});

await scenario("a group upgrades while the bot watches", async () => {
  upgrade(A, A_SUPER);
  const mark = calls.length;
  // Telegram sends one message in each chat, in no fixed order, and may repeat them.
  migrateFrom(A, A_SUPER);
  migrateTo(A, A_SUPER);
  migrateTo(A, A_SUPER);
  migrateFrom(A, A_SUPER);
  const seen = await waitForMoves(A, 4);
  const first = seen.filter((entry) => entry.firstSeen);
  check("every service message is handled, and only the first records the upgrade", seen.length === 4 && first.length === 1, `${seen.length} handled, ${first.length} first`);
  const moved = first[0]?.movedWallets.map((wallet) => wallet.address).sort().join() ?? "";
  check("the first moves both wallets", moved === [seeded.solana.A, evm[A]].sort().join() && first[0].keptWallets.length === 0, moved);
  check(
    "and the group's idea, queued launch job, custom CA order and launch history",
    first[0]?.proposals === 1 && first[0]?.launchJobs === 1 && first[0]?.customCaOrders === 1 && first[0]?.launchAttempts === 1,
    JSON.stringify(first[0] ?? {})
  );
  const repeats = seen.filter((entry) => !entry.firstSeen);
  const nothing = (entry) =>
    entry.movedWallets.length + entry.keptWallets.length + entry.proposals + entry.launchJobs + entry.launchAttempts + entry.customCaOrders === 0;
  check("the repeats find nothing left to move", repeats.every(nothing), JSON.stringify(repeats.map((entry) => entry.movedWallets.length)));

  const solana = await say(U.member, A_SUPER, "/groupbalance");
  check("the supergroup has the group's Solana wallet", solana.includes(seeded.solana.A), solana);
  const robinhood = await say(U.member, A_SUPER, "/rhgroupbalance");
  check("and its Robinhood wallet", robinhood.includes(evm[A]), robinhood);
  const again = await say(U.admin, A_SUPER, "/rhgroupwallet");
  check("/rhgroupwallet there shows that wallet instead of making a new one", again.includes(evm[A]) && !again.includes("Created a new wallet"), again);
  check("a clean move doesn't post anything in the group", !calls.slice(mark).some(messageTo(A_SUPER, "before this group became a supergroup")));
});

await scenario("a group that made a new wallet before the bot heard about the upgrade", async () => {
  upgrade(C, C_SUPER);
  // An admin asks the supergroup for a Robinhood wallet before the bot has handled the upgrade.
  const fresh = await say(U.admin, C_SUPER, "/rhgroupwallet");
  evmNewC = evmIn(fresh);
  check("the supergroup gets a new wallet of its own", fresh.includes("Created a new wallet") && evmNewC && evmNewC !== evm[C], fresh);

  const mark = calls.length;
  migrateTo(C, C_SUPER);
  migrateFrom(C, C_SUPER);
  migrateTo(C, C_SUPER);
  const seen = await waitForMoves(C, 3);
  const first = seen.find((entry) => entry.firstSeen);
  check("the Solana wallet moves: the supergroup had none", first?.movedWallets.map((wallet) => wallet.address).join() === seeded.solana.C, JSON.stringify(first?.movedWallets ?? []));
  check("the old Robinhood wallet is kept as it was, not merged or replaced", first?.keptWallets.map((wallet) => wallet.address).join() === evm[C], JSON.stringify(first?.keptWallets ?? []));

  const notice = await waitFor(mark, messageTo(C_SUPER, "before this group became a supergroup"), "the group's notice");
  await sleep(1500);
  const notices = calls.slice(mark).filter(messageTo(C_SUPER, "before this group became a supergroup"));
  check("the group is told once", notices.length === 1, notices.length);
  const text = notice.payload.text;
  check("about the earlier wallet, and how to reach it", text.includes(evm[C]) && text.includes("/exportgroupwallet") && text.includes("/claimfees") && !text.includes(evmNewC), text);

  const robinhood = await say(U.member, C_SUPER, "/rhgroupbalance");
  check("the newer wallet stays the group's Robinhood wallet", robinhood.includes(evmNewC) && !robinhood.includes(evm[C]), robinhood);
  const solana = await say(U.member, C_SUPER, "/groupbalance");
  check("the Solana wallet followed the group", solana.includes(seeded.solana.C), solana);

  const feeMark = sendText(U.admin, C_SUPER, "/claimfees");
  const card = await waitFor(
    feeMark,
    (c) => c.method === "editMessageText" && String(c.payload.chat_id) === C_SUPER && /creator fees/i.test(c.payload.text),
    "the fee card"
  );
  const fees = card.payload.text;
  check(
    "/claimfees checks the earlier wallet as well as the group's current ones",
    fees.includes(`earlier launch wallet (from before the group became a supergroup) <code>${short(evm[C])}`) &&
      fees.includes(`launch wallet <code>${short(evmNewC)}`) &&
      fees.includes(short(seeded.solana.C)),
    fees.replace(/\n/g, " | ")
  );
});

await scenario("the owner exports after the upgrades", async () => {
  const pickerMark = sendText(U.owner, U.owner, "/exportgroupwallet");
  const picker = await waitFor(pickerMark, messageTo(U.owner, "Select a group wallet"), "the picker");
  const choices = buttons(picker);
  check("the picker lists the upgraded groups by their new ids", choices.includes(`export_group:${A_SUPER}`) && choices.includes(`export_group:${C_SUPER}`), choices.join(" "));
  check("and never by their old ones", !choices.some((choice) => [A, C].includes(choice.split(":")[1])), choices.join(" "));
  check("a group that upgraded unnoticed can't be exported yet", !choices.some((choice) => [D, D_SUPER].includes(choice.split(":")[1])), choices.join(" "));

  const byOldId = await say(U.owner, U.owner, `/exportgroupwallet ${A}`);
  check(
    "an old group id leads to the group as it is now",
    byOldId.includes(`Group wallets for ${A_SUPER}`) && byOldId.includes(seeded.solana.A) && byOldId.includes(evm[A]) && (byOldId.match(/Private key:/g) ?? []).length === 2,
    "checked for addresses and keys, not printed"
  );

  const conflictMark = tap(U.owner, U.owner, `export_group:${C_SUPER}`);
  const exported = (await waitFor(conflictMark, messageTo(U.owner, `Group wallets for ${C_SUPER}`), "the export")).payload.text;
  const earlierAt = exported.indexOf("Earlier wallets");
  check(
    "the export has the group's wallets, then the earlier one, each with its key",
    exported.includes(seeded.solana.C) &&
      exported.indexOf(evmNewC) !== -1 &&
      exported.indexOf(evmNewC) < earlierAt &&
      exported.indexOf(evm[C]) > earlierAt &&
      (exported.match(/Private key:/g) ?? []).length === 3,
    "checked for addresses and keys, not printed"
  );
  await refusedCommand(
    "a group admin who isn't its owner still can't export",
    U.admin,
    U.admin,
    `/exportgroupwallet ${C}`,
    "Only the group's owner can export its wallets, and the bot has to be in the group to check that."
  );
});

await scenario("/migrategroup for a group that upgraded before the bot followed upgrades", async () => {
  const stranded = await say(U.member, D_SUPER, "/groupbalance");
  check("before: the supergroup can't see its own wallet", stranded.includes("No group wallet yet"), stranded);
  await refusedCommand("a stranger can't move groups", U.stranger, U.stranger, "/migrategroup", policy.CONFIGURED_ADMIN_ONLY);
  await refusedCommand("nor can the group's own admin", U.admin, D_SUPER, `/migrategroup ${D} ${D_SUPER}`, policy.CONFIGURED_ADMIN_ONLY);
  await refusedCommand("an operator uses it in a DM only", U.operator, E, "/migrategroup", "Use /migrategroup in a DM with the bot.");

  const scanMark = calls.length;
  const scan = await say(U.operator, U.operator, "/migrategroup");
  check("the scan finds the group and gives the command to move it", scan.includes(`/migrategroup ${D} ${D_SUPER}`) && scan.includes(seeded.solana.D) && scan.includes(evm[D]), scan);
  check("and counts the basic group that never upgraded", scan.includes("Still normal groups: 1"), scan);
  const asked = calls.slice(scanMark).filter((c) => c.method === "sendChatAction").map((c) => String(c.payload.chat_id)).sort();
  check("it only asks Telegram about basic groups that still hold wallets", asked.join() === [D, E].sort().join(), asked.join());

  const wrong = await say(U.operator, U.operator, `/migrategroup ${D} ${A_SUPER}`);
  check("a new id Telegram doesn't confirm is refused", wrong.includes(`became <code>${D_SUPER}</code>`) && wrong.includes("nothing was moved"), wrong);
  const live = await say(U.operator, U.operator, `/migrategroup ${E} ${D_SUPER}`);
  check("so is a group that never upgraded", live.includes("didn't confirm") && live.includes("nothing was moved"), live);
  const usage = await say(U.operator, U.operator, `/migrategroup ${D}`);
  check("one id is not enough", usage.startsWith("Usage"), usage);

  const noticeMark = calls.length;
  const moved = await say(U.operator, U.operator, `/migrategroup ${D} ${D_SUPER}`);
  check(
    "a confirmed upgrade moves the group's wallets and history",
    moved.includes("Wallets moved") && moved.includes(seeded.solana.D) && moved.includes(evm[D]) && moved.includes("1 launch attempt"),
    moved
  );
  const back = await waitFor(noticeMark, messageTo(D_SUPER, "Back with the group"), "the group's notice");
  check("the group hears its wallets are back", back.payload.text.includes(seeded.solana.D) && back.payload.text.includes(evm[D]), back.payload.text);
  const after = await say(U.member, D_SUPER, "/groupbalance");
  check("the supergroup has its wallet again", after.includes(seeded.solana.D), after);

  const twiceMark = calls.length;
  const twice = await say(U.operator, U.operator, `/migrategroup ${D} ${D_SUPER}`);
  check("running it again finds nothing to move", twice.includes("had already been moved"), twice);
  migrateFrom(D, D_SUPER); // Telegram's own message, very late
  await waitForMoves(D, 3);
  await sleep(1000);
  check("and the group isn't told twice", !calls.slice(twiceMark).some(messageTo(D_SUPER)), calls.slice(twiceMark).filter(messageTo(D_SUPER)).length);
});

await scenario("no wallet can be made under an upgraded group's old id", async () => {
  // Nothing new arrives from an upgraded group, but an update can be in flight when it upgrades.
  const mark = sendText(U.operator, A, "/rhgroupwallet");
  const answer = await waitFor(mark, messageTo(A), "the bot's answer in the old chat");
  check("a request for a wallet there is refused", answer.payload.text.includes("has become a supergroup"), answer.payload.text);
});

bot.kill();
await sleep(3000);

// ---------- What ended up in the database ----------
console.log("\n--- the database afterwards");
const rows = async (sql, params) => (await pglite.query(sql, params)).rows;
const walletsOf = async (chatId) =>
  (await rows("SELECT scope, address FROM wallets WHERE scope_id = $1 ORDER BY scope", [chatId])).map((row) => `${row.scope}:${row.address}`).join(" ");
const expectWallets = async (name, chatId, expected) => {
  const actual = await walletsOf(chatId);
  check(name, actual === expected.join(" "), actual || "none");
};
await expectWallets("nothing is left under A's old id", A, []);
await expectWallets("A's supergroup has A's wallets", A_SUPER, [`group_evm:${evm[A]}`, `group_portal:${seeded.solana.A}`]);
await expectWallets("C's old id keeps only the earlier Robinhood wallet", C, [`group_evm:${evm[C]}`]);
await expectWallets("C's supergroup has its newer Robinhood wallet and the old Solana one", C_SUPER, [`group_evm:${evmNewC}`, `group_portal:${seeded.solana.C}`]);
await expectWallets("nothing is left under D's old id", D, []);
await expectWallets("D's supergroup has D's wallets", D_SUPER, [`group_evm:${evm[D]}`, `group_portal:${seeded.solana.D}`]);
await expectWallets("the group that never upgraded is untouched", E, [`group_evm:${evm[E]}`, `group_portal:${seeded.solana.E}`]);
await expectWallets("so is the stranger's supergroup", S, [`group_portal:${seeded.solana.S}`]);
const [count] = await rows("SELECT COUNT(*)::int AS n, COUNT(DISTINCT address)::int AS distinct_addresses FROM wallets");
check("no wallet was deleted or made twice", count.n === 10 && count.distinct_addresses === 10, JSON.stringify(count));

const [idea] = await rows("SELECT chat_id FROM proposals WHERE id = $1", [seeded.idea]);
const [order] = await rows("SELECT chat_id FROM custom_ca_orders WHERE proposal_id = $1", [seeded.idea]);
const [job] = await rows("SELECT chat_id, status FROM launch_jobs WHERE id = $1", [seeded.job]);
const [attempt] = await rows("SELECT chat_id FROM launch_attempts WHERE id = $1", [seeded.attempt]);
const [lateAttempt] = await rows("SELECT chat_id FROM launch_attempts WHERE id = $1", [seeded.lateAttempt]);
check("the idea and its custom CA order followed A", idea.chat_id === A_SUPER && order.chat_id === A_SUPER, `${idea.chat_id} ${order.chat_id}`);
check("the queued launch job followed A and is still queued", job.chat_id === A_SUPER && job.status === "queued", JSON.stringify(job));
check("A's launch history followed it, so its daily launch limit still counts it", attempt.chat_id === A_SUPER, attempt.chat_id);
check("so did the hand-moved group's", lateAttempt.chat_id === D_SUPER, lateAttempt.chat_id);
const left = await rows(
  `SELECT 'proposals' AS t FROM proposals WHERE chat_id = ANY($1)
   UNION ALL SELECT 'launch_jobs' FROM launch_jobs WHERE chat_id = ANY($1)
   UNION ALL SELECT 'launch_attempts' FROM launch_attempts WHERE chat_id = ANY($1)
   UNION ALL SELECT 'custom_ca_orders' FROM custom_ca_orders WHERE chat_id = ANY($1)`,
  [[A, C, D]]
);
check("nothing else is left under the old ids", left.length === 0, left.map((row) => row.t).join());
const migrations = await rows("SELECT from_chat_id, to_chat_id FROM chat_migrations ORDER BY from_chat_id");
check(
  "each upgrade is recorded once",
  JSON.stringify(migrations.map((row) => [row.from_chat_id, row.to_chat_id])) === JSON.stringify([[A, A_SUPER], [C, C_SUPER], [D, D_SUPER]]),
  JSON.stringify(migrations)
);
const audits = await rows("SELECT chat_id, actor_id::text AS actor_id FROM audit_logs WHERE action = 'group_migrated' ORDER BY id");
check(
  "and audited once, the hand-moved one with who moved it",
  audits.length === 3 && audits.find((row) => row.chat_id === D_SUPER)?.actor_id === String(U.operator),
  JSON.stringify(audits)
);

// Telegram refuses writes to an upgraded group's old id; the fake does too, so those failures are expected here.
const errors = logEvents("error.jsonl");
const unexpected = errors.filter((entry) => !String(entry.error ?? "").includes(UPGRADED_ERROR));
console.log(`\nbot error log: ${errors.length} entries, ${unexpected.length} unexpected (logs in ${WORK_DIR})`);
for (const entry of unexpected.slice(0, 12)) console.log(`  ${entry.event}: ${String(entry.error ?? "").slice(0, 200)}`);
check("the bot logged no unexpected errors", unexpected.length === 0, unexpected.length);

telegram.close();
await database.stop();
await pglite.close();
console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nALL ${passes} PASSED`);
process.exit(failures ? 1 : 0);
