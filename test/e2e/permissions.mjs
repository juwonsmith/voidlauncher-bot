// End-to-end run of the real bot (dist/index.js) against a fake Telegram API and a throwaway in-memory Postgres.
// Plays a stranger with a group of their own, a group's owner, admin and member, an idea's creator and a configured admin
// through every path that approves, edits or launches an idea. DRY_RUN stays on and every RPC is a dead port: nothing can
// reach a chain, and the bot runs from a temp folder so the repo's .env (production settings) is never loaded.
//
// usage: npm run build, then
//   PGTEST_DIR=<folder with @electric-sql/pglite and @electric-sql/pglite-socket installed> node test/e2e/permissions.mjs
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

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-permissions-"));
const TELEGRAM_PORT = 8191;
const DB_PORT = 5544;
const DEAD_RPC = "http://127.0.0.1:9";
const IMAGE_URL = `http://127.0.0.1:${TELEGRAM_PORT}/image.png`;

const GROUP_A = -100111;
const GROUP_B = -100222;
const GROUP_A_SUPER = -100333;
const U = { owner: 2000, admin: 2001, creator: 2002, member: 2003, stranger: 3000, configuredAdmin: 1000 };
const OUR_GROUP_MEMBERS = new Map([
  [U.owner, "creator"],
  [U.admin, "administrator"],
  [U.creator, "member"],
  [U.member, "member"]
]);
const MEMBERS = new Map([
  [GROUP_A, OUR_GROUP_MEMBERS],
  [GROUP_A_SUPER, OUR_GROUP_MEMBERS],
  [GROUP_B, new Map([[U.stranger, "creator"]])]
]);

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
const chat = (id) =>
  MEMBERS.has(Number(id)) ? { id: Number(id), type: "supergroup", title: `Group ${id}` } : { id: Number(id), type: "private", first_name: "User" };

function flushPoll() {
  if (!poll) return;
  const pending = queue.filter((update) => update.update_id >= poll.offset);
  if (pending.length === 0) return;
  const { res } = poll;
  poll = undefined;
  ok(res, pending);
}

// A valid 512x512 PNG header is all the bot's image check reads.
const png = Buffer.alloc(64);
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
png.write("IHDR", 12, "latin1");
png.writeUInt32BE(512, 16);
png.writeUInt32BE(512, 20);

const telegram = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const method = req.url.split("?")[0].split("/").pop();
  if (method === "image.png") {
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(png);
  }
  const payload = body ? JSON.parse(body) : {};
  if (method !== "getUpdates") calls.push({ method, payload });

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
      return ok(res, { message_id: ++nextMessageId, date: now(), chat: chat(payload.chat_id), text: payload.text });
    case "editMessageText":
      return ok(res, { message_id: payload.message_id, date: now(), chat: chat(payload.chat_id), text: payload.text });
    case "getChatMember": {
      const members = MEMBERS.get(Number(payload.chat_id));
      if (!members) return bad(res, "Bad Request: chat not found");
      return ok(res, { status: members.get(Number(payload.user_id)) ?? "left", user: { id: Number(payload.user_id), is_bot: false, first_name: "User" } });
    }
    case "getChat":
      return MEMBERS.has(Number(payload.chat_id)) ? ok(res, chat(payload.chat_id)) : bad(res, "Bad Request: chat not found");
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
  c.method === "sendMessage" && Number(c.payload.chat_id) === chatId && (!includes || c.payload.text.includes(includes));
const anyAnswer = (c) => c.method === "answerCallbackQuery";

/** A command, and the first thing the bot says back in that chat. */
const say = async (from, chatId, text) => (await waitFor(sendText(from, chatId, text), messageTo(chatId), `a reply to ${text}`)).payload.text;
/** A button press, and the popup it answers with. */
const press = async (from, chatId, data) => (await waitFor(tap(from, chatId, data), anyAnswer, `an answer to ${data}`)).payload.text ?? "";

async function refusedCommand(name, from, chatId, text, expected) {
  const reply = await say(from, chatId, text);
  check(name, reply === expected, reply);
}
async function refusedButton(name, from, chatId, data, expected) {
  const reply = await press(from, chatId, data);
  check(name, reply === expected, reply);
}

const ideaText = (launchpad, name, symbol) =>
  `/idea ${launchpad}\nName: ${name}\nSymbol: ${symbol}\nDescription: A coin idea for the permissions run.\nImage: ${IMAGE_URL}`;
async function newIdea(from, chatId, launchpad, name, symbol) {
  const mark = sendText(from, chatId, ideaText(launchpad, name, symbol));
  const reply = await waitFor(mark, messageTo(chatId, "Proposal Submitted"), `idea ${name}`);
  // The bot's messages open with HTML entities like &#128138;, which aren't proposal ids.
  const id = Number(reply.payload.text.match(/(?<!&)#(\d+)/)?.[1]);
  if (!id) throw new Error(`no id in: ${reply.payload.text}`);
  return id;
}
const reviewedIds = async (from, chatId) => {
  const mark = sendText(from, chatId, "/review");
  await waitFor(mark, messageTo(chatId), "a /review reply");
  await sleep(1200);
  return calls
    .slice(mark)
    .filter(messageTo(chatId))
    .flatMap((c) => [...c.payload.text.matchAll(/(?<!&)#(\d+)/g)].map((m) => Number(m[1])));
};
const buttons = (call) => (call.payload.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data).filter(Boolean);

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
  ADMIN_TELEGRAM_IDS: String(U.configuredAdmin),
  DATABASE_URL: `postgres://postgres@127.0.0.1:${DB_PORT}/postgres`,
  DATABASE_POOL_MAX: "1",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"),
  DRY_RUN: "true",
  SOLANA_RPC_URL: DEAD_RPC,
  ROBINHOOD_RPC_URL: DEAD_RPC,
  RATE_LIMIT_MAX_UPDATES: "2000",
  LOG_DIR: WORK_DIR,
  GROUP_A: String(GROUP_A),
  GROUP_B: String(GROUP_B),
  MEMBER: String(U.creator),
  ADMIN: String(U.admin),
  STRANGER: String(U.stranger),
  IMAGE_URL
};
delete env.HEALTHCHECK_PORT;
delete env.PUMPFUN_SIGNER_PRIVATE_KEY;

const pglite = await PGlite.create();
const database = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: "127.0.0.1" });
await database.start();
await new Promise((resolve) => telegram.listen(TELEGRAM_PORT, "127.0.0.1", resolve));

function runNode(args, extraEnv, logName) {
  const child = spawn(process.execPath, args, { cwd: WORK_DIR, env: { ...env, ...extraEnv } });
  const log = fs.createWriteStream(path.join(WORK_DIR, logName));
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  return child;
}

const seed = runNode([path.join(HERE, "permissions-seed.mjs")], {}, "seed.log");
await new Promise((resolve) => seed.on("exit", resolve));
await sleep(300);
const seedLog = fs.readFileSync(path.join(WORK_DIR, "seed.log"), "utf8").trim();
const seeded = Object.fromEntries(Object.entries(JSON.parse(seedLog.split("\n").pop())).map(([name, id]) => [name, Number(id)]));
console.log("seeded:", JSON.stringify(seeded));

async function startBot(extraEnv, label) {
  const mark = calls.length;
  queue = [];
  const child = runNode(["--require", path.join(HERE, "patch-telegram.cjs"), path.join(BOT_DIR, "dist", "index.js")], extraEnv, `bot-${label}.log`);
  child.on("exit", (code) => console.log(`bot (${label}) exited with ${code}`));
  await waitFor(mark, (c) => c.method === "setMyCommands", "the bot to start", 280_000);
  await sleep(1500);
  return child;
}

const phase1 = await startBot({ ALLOW_GROUP_ADMINS: "true" }, "phase1");
console.log("bot started (ALLOW_GROUP_ADMINS=true, DRY_RUN=true)");

await scenario("jobs queued before this change", async () => {
  // The worker drains the queue at startup, on its own.
  await waitFor(0, messageTo(GROUP_B, `job #${seeded.jobApi} failed and will not retry`), "the stranger's API job to be stopped");
  await waitFor(0, messageTo(GROUP_B, `job #${seeded.jobForeign} failed and will not retry`), "the stranger's group job to be stopped");
  await waitFor(0, messageTo(GROUP_B, `job #${seeded.jobPersonal} failed and will not retry`), "the stranger's personal job to be stopped");
  check("a stranger's queued API job is stopped", true);
  check("a stranger's queued group job on another group's idea is stopped", true);
  check("a stranger's queued personal job on someone else's idea is stopped", true);
  const good = await waitFor(0, messageTo(GROUP_A, "Dry run"), "the legitimate job to run");
  check("a group admin's queued job on their own group's idea still runs", good.payload.text.includes("Dry run"), good.payload.text);
  check("nothing about the refused jobs ran in the idea's group",
    !calls.some((c) => c.method === "sendMessage" && /Queued (Api|Foreign|Personal)/.test(c.payload.text)));
});

let pump, rh, rhB, dmIdea, rejectMe;
await scenario("submitting ideas records where they came from", async () => {
  pump = await newIdea(U.creator, GROUP_A, "pumpfun", "Group Pump", "GPUMP");
  rh = await newIdea(U.creator, GROUP_A, "robinhood", "Group Hood", "GHOOD");
  rejectMe = await newIdea(U.creator, GROUP_A, "robinhood", "Reject Me", "REJME");
  rhB = await newIdea(U.stranger, GROUP_B, "robinhood", "Stranger Hood", "SHOOD");
  dmIdea = await newIdea(U.creator, U.creator, "pumpfun", "Private Idea", "PRIV");
  check("ideas created", Boolean(pump && rh && rejectMe && rhB && dmIdea), [pump, rh, rejectMe, rhB, dmIdea].join(","));
});

await scenario("/review only shows the group's own ideas", async () => {
  const strangerSees = await reviewedIds(U.stranger, GROUP_B);
  check("a stranger's group sees its own idea", strangerSees.includes(rhB), strangerSees.join(","));
  check("a stranger's group sees nothing from other groups", ![pump, rh, rejectMe, dmIdea, seeded.legacyPending, seeded.legacyFromGroup].some((id) => strangerSees.includes(id)), strangerSees.join(","));
  const adminSees = await reviewedIds(U.admin, GROUP_A);
  check("a group admin sees the group's ideas", [pump, rh, rejectMe].every((id) => adminSees.includes(id)), adminSees.join(","));
  check("a group admin doesn't see other groups' or private ideas", ![rhB, dmIdea, seeded.legacyPending].some((id) => adminSees.includes(id)), adminSees.join(","));
  check("an old idea with a known group shows up in that group", adminSees.includes(seeded.legacyFromGroup), adminSees.join(","));
  await refusedCommand("a plain member can't review", U.member, GROUP_A, "/review", policy.ADMIN_ONLY);
  await refusedCommand("nobody but a configured admin can review in a DM", U.admin, U.admin, "/review", policy.ADMIN_ONLY);
  const operatorSees = await reviewedIds(U.configuredAdmin, U.configuredAdmin);
  check("a configured admin sees every group's ideas in a DM", [pump, rhB, dmIdea, seeded.legacyPending].every((id) => operatorSees.includes(id)), operatorSees.join(","));
  const operatorInGroup = await reviewedIds(U.configuredAdmin, GROUP_B);
  check("a configured admin in a group sees only that group's", operatorInGroup.includes(rhB) && !operatorInGroup.includes(pump), operatorInGroup.join(","));
});

await scenario("approving", async () => {
  await refusedCommand("a stranger can't /approve another group's idea", U.stranger, GROUP_B, `/approve ${pump}`, policy.IDEA_ELSEWHERE);
  await refusedButton("a stranger can't press Approve on another group's idea", U.stranger, GROUP_B, `approve:${pump}`, policy.IDEA_ELSEWHERE);
  await refusedCommand("a stranger can't approve an idea from before chat ids", U.stranger, GROUP_B, `/approve ${seeded.legacyPending}`, policy.IDEA_ELSEWHERE);
  await refusedCommand("a group admin can't approve a private idea", U.admin, GROUP_A, `/approve ${dmIdea}`, policy.IDEA_ELSEWHERE);
  await refusedCommand("a group admin can't approve an old idea with no known group", U.admin, GROUP_A, `/approve ${seeded.legacyPending}`, policy.IDEA_ELSEWHERE);
  await refusedCommand("a plain member can't approve", U.member, GROUP_A, `/approve ${pump}`, policy.ADMIN_ONLY);
  await refusedCommand("the creator can't approve their own idea", U.creator, GROUP_A, `/approve ${pump}`, policy.ADMIN_ONLY);
  await refusedButton("a plain member can't press Approve", U.member, GROUP_A, `approve:${pump}`, policy.ADMIN_ONLY);

  const approved = await waitFor(sendText(U.admin, GROUP_A, `/approve ${rh}`), messageTo(GROUP_A, "Approved proposal"), "the /approve reply");
  check("a group admin approves their group's idea", approved.payload.text.includes("/launchgroup"), approved.payload.text);
  const card = await waitFor(tap(U.admin, GROUP_A, `approve:${pump}`), messageTo(GROUP_A, "Approved"), "the approved card");
  check("the card a group admin gets has no API launch button", !buttons(card).includes(`launch:${pump}`) && buttons(card).includes(`launch_group:${pump}`), buttons(card).join(" "));
  await waitFor(sendText(U.owner, GROUP_A, `/approve ${rejectMe}`), messageTo(GROUP_A, "Approved proposal"), "the owner's approval");
  check("a group owner approves too", true);
  await waitFor(sendText(U.stranger, GROUP_B, `/approve ${rhB}`), messageTo(GROUP_B, "Approved proposal"), "the stranger's own approval");
  check("a stranger can approve their own group's idea", true);
  const operatorCard = await waitFor(tap(U.configuredAdmin, U.configuredAdmin, `approve:${dmIdea}`), messageTo(U.configuredAdmin, "Approved"), "the configured admin's approval");
  check("a configured admin approves a private idea, and sees the API button", buttons(operatorCard).includes(`launch:${dmIdea}`), buttons(operatorCard).join(" "));
  await waitFor(sendText(U.admin, GROUP_A, `/approve ${seeded.legacyFromGroup}`), messageTo(GROUP_A, "Approved proposal"), "the old idea's approval");
  check("an old idea traced to a group can be approved by that group's admin", true);
  await waitFor(sendText(U.configuredAdmin, U.configuredAdmin, `/approve ${seeded.legacyPending}`), messageTo(U.configuredAdmin, "Approved proposal"), "the configured admin's approval of an old idea");
  check("a configured admin can approve an old idea with no known group", true);
});

await scenario("rejecting", async () => {
  await refusedCommand("a stranger can't /reject another group's idea", U.stranger, GROUP_B, `/reject ${rejectMe} spam`, policy.IDEA_ELSEWHERE);
  await refusedButton("a stranger can't press Reject on another group's idea", U.stranger, GROUP_B, `reject_prompt:${rejectMe}`, policy.IDEA_ELSEWHERE);
  await refusedCommand("a plain member can't reject", U.member, GROUP_A, `/reject ${rejectMe} spam`, policy.ADMIN_ONLY);
  const answer = await say(U.admin, GROUP_A, `/reject ${rejectMe} changed our minds`);
  check("a group admin rejects an approved idea", answer.includes("Rejected"), answer);
  const late = await press(U.admin, GROUP_A, `confirm_launch:group:${rejectMe}`);
  check("a rejected idea can't be launched any more", late.includes("is rejected"), late);
  const again = await say(U.admin, GROUP_A, `/reject ${rejectMe} twice`);
  check("rejecting twice says so instead of claiming it worked", again.includes("already rejected"), again);
});

await scenario("API launches: the bot's own wallet", async () => {
  await refusedCommand("a stranger can't /launch their own idea", U.stranger, GROUP_B, `/launch ${rhB}`, policy.API_LAUNCH_REFUSED);
  await refusedButton("a stranger can't press Launch API", U.stranger, GROUP_B, `launch:${rhB}`, policy.API_LAUNCH_REFUSED);
  await refusedButton("a stranger can't send the confirm button", U.stranger, GROUP_B, `confirm_launch:api:${rhB}`, policy.API_LAUNCH_REFUSED);
  await refusedCommand("a group owner can't /launch", U.owner, GROUP_A, `/launch ${pump}`, policy.API_LAUNCH_REFUSED);
  await refusedCommand("a group admin can't /launch", U.admin, GROUP_A, `/launch ${pump}`, policy.API_LAUNCH_REFUSED);
  await refusedButton("a group admin can't press Launch API on an old card", U.admin, GROUP_A, `launch:${pump}`, policy.API_LAUNCH_REFUSED);
  await refusedButton("a group admin can't send the confirm button", U.admin, GROUP_A, `confirm_launch:api:${pump}`, policy.API_LAUNCH_REFUSED);
  await refusedCommand("the creator can't /launch", U.creator, GROUP_A, `/launch ${pump}`, policy.API_LAUNCH_REFUSED);
  const card = await waitFor(sendText(U.configuredAdmin, GROUP_A, `/launch ${pump}`), messageTo(GROUP_A, "Confirm Launch Spend"), "the spend card");
  check("a configured admin gets the spend card", buttons(card).includes(`confirm_launch:api:${pump}`), buttons(card).join(" "));
  const mark = tap(U.configuredAdmin, GROUP_A, `confirm_launch:api:${pump}`);
  await waitFor(mark, messageTo(GROUP_A, "Launch queued"), "the queued job");
  const done = await waitFor(mark, messageTo(GROUP_A, "Dry run"), "the dry run");
  check("a configured admin's API launch runs (dry)", done.payload.text.includes("api mode"), done.payload.text);
});

await scenario("group launches: the group's wallet", async () => {
  await refusedCommand("a stranger can't /launchgroup another group's idea", U.stranger, GROUP_B, `/launchgroup ${rh}`, policy.IDEA_ELSEWHERE);
  await refusedButton("a stranger can't press Launch Group on another group's idea", U.stranger, GROUP_B, `launch_group:${rh}`, policy.IDEA_ELSEWHERE);
  await refusedButton("a stranger can't send the confirm button for another group's idea", U.stranger, GROUP_B, `confirm_launch:group:${rh}`, policy.IDEA_ELSEWHERE);
  await refusedCommand("a plain member can't /launchgroup", U.member, GROUP_A, `/launchgroup ${rh}`, policy.ADMIN_ONLY);
  await refusedButton("a plain member can't press Launch Group", U.member, GROUP_A, `launch_group:${rh}`, policy.ADMIN_ONLY);
  await refusedButton("a plain member can't send the confirm button", U.member, GROUP_A, `confirm_launch:group:${rh}`, policy.ADMIN_ONLY);
  await refusedButton("the creator isn't a group admin", U.creator, GROUP_A, `confirm_launch:group:${rh}`, policy.ADMIN_ONLY);
  await refusedButton("nobody launches a group wallet from a DM", U.configuredAdmin, U.configuredAdmin, `launch_group:${rh}`, policy.GROUP_LAUNCH_OUTSIDE_GROUP);
  await refusedButton("not even by sending the confirm button", U.configuredAdmin, U.configuredAdmin, `confirm_launch:group:${rh}`, policy.GROUP_LAUNCH_OUTSIDE_GROUP);

  const card = await waitFor(sendText(U.admin, GROUP_A, `/launchgroup ${rh}`), messageTo(GROUP_A, "Confirm Launch Spend"), "the spend card");
  check("a group admin gets the spend card for their group's idea", buttons(card).includes(`confirm_launch:group:${rh}`));
  const mark = tap(U.admin, GROUP_A, `confirm_launch:group:${rh}`);
  await waitFor(mark, messageTo(GROUP_A, "Launch queued"), "the queued job");
  const done = await waitFor(mark, messageTo(GROUP_A, "Dry run"), "the dry run");
  check("the normal group flow still runs to the end (dry)", done.payload.text.includes("group mode"), done.payload.text);
  const own = tap(U.stranger, GROUP_B, `confirm_launch:group:${rhB}`);
  await waitFor(own, messageTo(GROUP_B, "Dry run"), "the stranger's own launch");
  check("a stranger can launch their own group's idea from their own group's wallet (dry)", true);
});

await scenario("personal launches: the caller's wallet", async () => {
  await refusedCommand("a group admin can't /launchme someone else's idea", U.admin, GROUP_A, `/launchme ${rh}`, policy.PERSONAL_LAUNCH_REFUSED);
  await refusedButton("a member can't press Launch Me on someone else's idea", U.member, GROUP_A, `launch_me:${rh}`, policy.PERSONAL_LAUNCH_REFUSED);
  await refusedButton("a member can't send the confirm button", U.member, GROUP_A, `confirm_launch:personal:${rh}`, policy.PERSONAL_LAUNCH_REFUSED);
  await refusedButton("a stranger can't send the confirm button", U.stranger, GROUP_B, `confirm_launch:personal:${rh}`, policy.PERSONAL_LAUNCH_REFUSED);
  const card = await waitFor(sendText(U.creator, U.creator, `/launchme ${rh}`), messageTo(U.creator, "Confirm Launch Spend"), "the spend card");
  check("the creator gets the spend card, even in a DM", buttons(card).includes(`confirm_launch:personal:${rh}`));
  const mark = tap(U.creator, U.creator, `confirm_launch:personal:${rh}`);
  const done = await waitFor(mark, messageTo(U.creator, "Dry run"), "the dry run");
  check("the creator's personal launch runs (dry)", done.payload.text.includes("personal mode"), done.payload.text);
  await waitFor(sendText(U.configuredAdmin, U.configuredAdmin, `/launchme ${rh}`), messageTo(U.configuredAdmin, "Confirm Launch Spend"), "the configured admin's card");
  check("a configured admin can too", true);
});

let pending;
await scenario("cashback and fee sharing", async () => {
  await refusedCommand("a stranger can't redirect another group's fees with /setfees", U.stranger, GROUP_B, `/setfees ${pump} creator`, "Only the idea's creator (until it's approved) and its group's admins can edit this.");
  await refusedCommand("a stranger can't change another group's cashback", U.stranger, GROUP_B, `/cashback ${pump} on`, "Only the idea's creator (until it's approved) and its group's admins can edit this.");
  await refusedButton("a stranger can't press the fee buttons", U.stranger, GROUP_B, `fees_set:${pump}:creator`, "Only the idea's creator (until it's approved) and its group's admins can edit this.");
  await refusedButton("a stranger can't press the cashback button", U.stranger, GROUP_B, `cashback_toggle:${pump}`, "Only the idea's creator (until it's approved) and its group's admins can edit this.");
  await refusedButton("a stranger can't open the fee menu", U.stranger, GROUP_B, `fees_menu:${pump}`, "Only the idea's creator (until it's approved) and its group's admins can edit this.");
  await refusedCommand("the creator can't change fees after approval", U.creator, GROUP_A, `/setfees ${pump} creator`, "Only the idea's creator (until it's approved) and its group's admins can edit this.");
  const settings = await say(U.member, GROUP_A, `/feesettings ${pump}`);
  check("the refused edits changed nothing", settings.includes("None") || settings.includes("none") || settings.includes("off") || settings.includes("Off"), settings);
  pending = await newIdea(U.creator, GROUP_A, "pumpfun", "Still Pending", "PEND");
  const own = await say(U.creator, GROUP_A, `/cashback ${pending} on`);
  check("the creator can change settings before approval", !own.includes("Only the idea's creator"), own);
  const admin = await say(U.admin, GROUP_A, `/cashback ${pump} on`);
  check("the group's admin can change them after approval", !admin.includes("Only the idea's creator"), admin);
});

await scenario("viewing and operator tools", async () => {
  await refusedCommand("a stranger can't read another group's idea", U.stranger, GROUP_B, `/proposal ${pending}`, "Only the idea's creator and its group's admins can view it.");
  const own = await say(U.creator, U.creator, `/proposal ${pending}`);
  check("the creator can read their own idea anywhere", own.includes("Proposal Details"), own);
  await refusedCommand("a stranger can't run /imagetest on another group's idea", U.stranger, GROUP_B, `/imagetest ${pending}`, policy.IDEA_ELSEWHERE);
  await refusedCommand("a stranger can't run /localprobe on another group's idea", U.stranger, GROUP_B, `/localprobe ${pending}`, policy.IDEA_ELSEWHERE);
  await refusedCommand("a stranger can't see every group's launches", U.stranger, GROUP_B, "/status", policy.CONFIGURED_ADMIN_ONLY);
  await refusedCommand("a group admin can't either", U.admin, GROUP_A, "/status", policy.CONFIGURED_ADMIN_ONLY);
  await refusedCommand("a stranger can't touch the shared mint pool", U.stranger, GROUP_B, "/vanityclean", policy.CONFIGURED_ADMIN_ONLY);
  const status = await say(U.configuredAdmin, U.configuredAdmin, "/status");
  check("a configured admin sees /status", status.includes("Bot Status"), status);
  const strangerCheck = await say(U.stranger, GROUP_B, "/launchcheck");
  check("a group's /launchcheck doesn't say which credentials the bot holds",
    strangerCheck.includes("Launch Readiness") && !/SDK signer|PumpPortal API key|Bags API key|Pinata|Treasury|grinder/i.test(strangerCheck), strangerCheck.slice(0, 120));
  const operatorCheck = await say(U.configuredAdmin, U.configuredAdmin, "/launchcheck");
  check("a configured admin's /launchcheck does", operatorCheck.includes("Pump.fun SDK signer: <b>MISSING</b>"));
});

await scenario("a group upgrading to a supergroup", async () => {
  const before = pending;
  push({ message: { message_id: ++nextMessageId, date: now(), chat: chat(GROUP_A), from: user(U.owner), migrate_to_chat_id: GROUP_A_SUPER } });
  await sleep(1500);
  const stale = await say(U.admin, GROUP_A_SUPER, "/review");
  check("the group's ideas follow it to its new chat id", stale.includes(`#${before}`), stale);
  const approved = await say(U.admin, GROUP_A_SUPER, `/approve ${before}`);
  check("its admins can still approve them", approved.includes("Approved proposal"), approved);
});

phase1.kill();
await sleep(3000);

const phase2 = await startBot({ ALLOW_GROUP_ADMINS: "false" }, "phase2");
console.log("\nbot restarted (ALLOW_GROUP_ADMINS=false)");
let phase2Idea;
await scenario("with group admins turned off", async () => {
  phase2Idea = await newIdea(U.creator, GROUP_A_SUPER, "robinhood", "No Admins", "NOADM");
  await refusedCommand("a group admin can't approve even their own group's idea", U.admin, GROUP_A_SUPER, `/approve ${phase2Idea}`, policy.ADMIN_ONLY);
  await refusedButton("a group admin can't send the confirm button", U.admin, GROUP_A_SUPER, `confirm_launch:group:${rh}`, policy.ADMIN_ONLY);
  const approved = await say(U.configuredAdmin, GROUP_A_SUPER, `/approve ${phase2Idea}`);
  check("a configured admin still can", approved.includes("Approved proposal"), approved);
  const another = await newIdea(U.creator, U.creator, "pumpfun", "Later Idea", "LATER");
  const reviewed = await reviewedIds(U.configuredAdmin, U.configuredAdmin);
  check("a configured admin still reviews everything", reviewed.includes(another), reviewed.join(","));
});
phase2.kill();
await sleep(3000);

// ---------- What ended up in the database ----------
console.log("\n--- the database afterwards");
const one = async (sql, params) => (await pglite.query(sql, params)).rows[0];
const jobOf = (id) => one("SELECT status, last_error FROM launch_jobs WHERE id = $1", [id]);
const refused = [
  [seeded.jobApi, policy.API_LAUNCH_REFUSED, seeded.jobApiIdea],
  [seeded.jobForeign, policy.IDEA_ELSEWHERE, seeded.jobForeignIdea],
  [seeded.jobPersonal, policy.PERSONAL_LAUNCH_REFUSED, seeded.jobPersonalIdea]
];
for (const [jobId, reason, ideaId] of refused) {
  const row = await jobOf(jobId);
  check(`queued job ${jobId} failed for the right reason`, row.status === "failed" && row.last_error === reason, `${row.status}: ${row.last_error}`);
  const attempts = await one("SELECT COUNT(*)::int AS n FROM launch_attempts WHERE proposal_id = $1", [ideaId]);
  check(`queued job ${jobId} never started a launch attempt`, attempts.n === 0, attempts.n);
}
const good = await jobOf(seeded.jobGood);
check("the legitimate queued job completed", good.status !== "failed" && good.status !== "queued", good.status);
const chats = await pglite.query("SELECT id, chat_id FROM proposals ORDER BY id");
const chatOf = (id) => chats.rows.find((r) => Number(r.id) === id)?.chat_id ?? null;
check("the column came back on the old schema, and old rows stay empty", chatOf(seeded.legacyPending) === null, chatOf(seeded.legacyPending));
check("old rows with a custom CA order got their group back", chatOf(seeded.jobForeignIdea) !== null, chatOf(seeded.jobForeignIdea));
check("a private idea remembers the DM", chatOf(dmIdea) === String(U.creator), chatOf(dmIdea));
check("a stranger's idea remembers their group", chatOf(rhB) === String(GROUP_B), chatOf(rhB));
check("the migrated group's ideas carry its new id", chatOf(pump) === String(GROUP_A_SUPER), chatOf(pump));
const strangerSpends = await pglite.query("SELECT proposal_id, mode FROM launch_jobs WHERE actor_id = $1 AND status NOT IN ('failed') AND mode <> 'group'", [U.stranger]);
check("no job by the stranger other than their own group's ever ran", strangerSpends.rows.length === 0, JSON.stringify(strangerSpends.rows));
const strangerForeign = await pglite.query(
  "SELECT j.id FROM launch_jobs j JOIN proposals p ON p.id = j.proposal_id WHERE j.actor_id = $1 AND j.status <> 'failed' AND p.chat_id IS DISTINCT FROM $2",
  [U.stranger, String(GROUP_B)]
);
check("no group job by the stranger touched another group's idea", strangerForeign.rows.length === 0, JSON.stringify(strangerForeign.rows));

const errorLog = path.join(WORK_DIR, "error.jsonl");
const errors = fs.existsSync(errorLog) ? fs.readFileSync(errorLog, "utf8").trim().split("\n").filter(Boolean) : [];
const unexpected = errors.filter((line) => !line.includes("launch_job_failed"));
console.log(`\nbot error log: ${errors.length} entries, ${unexpected.length} unexpected (logs in ${WORK_DIR})`);
for (const line of unexpected.slice(0, 12)) {
  const entry = JSON.parse(line);
  console.log(`  ${entry.event ?? entry.message ?? "?"}: ${String(entry.error ?? entry.details ?? "").slice(0, 200)}`);
}
check("the bot logged no unexpected errors", unexpected.length === 0, unexpected.length);

telegram.close();
await database.stop();
await pglite.close();
console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nALL ${passes} PASSED`);
process.exit(failures ? 1 : 0);
