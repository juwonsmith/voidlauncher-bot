// End-to-end run of the real bot (dist/index.js) against a fake Telegram API and a throwaway in-memory Postgres.
// Plays a stranger with a group of their own, a group's owner, admin and member, an idea's creator, a configured admin,
// anonymous admins and a channel through every path that approves, edits or launches an idea. It also tries the ways one
// person could take the whole bot down or make it spend twice: a broken or endless image link, a group that blocked the
// bot, a launch cut off by a restart. DRY_RUN stays on and every RPC is a dead port, so nothing can reach a chain. The bot
// runs from a temp folder, so the repo's .env (production settings) is never loaded.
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
// The build under test. E2E_DIST lets a run use its own build, which nothing else rewrites while it runs.
const DIST = path.join(BOT_DIR, process.env.E2E_DIST ?? "dist");
// Both are pure modules: no config, no .env, no network.
const fromDist = (file) => import(pathToFileURL(path.join(DIST, file)).href);
const policy = await fromDist("launchPolicy.js");
const imageRules = await fromDist("imageUrlPolicy.js");

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-permissions-"));
const TELEGRAM_PORT = 8191;
const DB_PORT = 5544;
const DEAD_RPC = "http://127.0.0.1:9";
// The fake Telegram server doubles as the image host.
const FAKE = `http://127.0.0.1:${TELEGRAM_PORT}`;
const IMAGE_URL = `${FAKE}/image.png`;

const GROUP_A = -100111;
const GROUP_B = -100222;
const GROUP_A_SUPER = -100333;
// A group that took away the bot's right to post: Telegram refuses everything the bot sends there.
const GROUP_MUTED = -100444;
// A channel whose posts show up in group A.
const CHANNEL = -100555;
const U = { owner: 2000, admin: 2001, creator: 2002, member: 2003, oldAuthor: 2004, stranger: 3000, configuredAdmin: 1000 };
// Telegram's stand-ins in `from`: every group's anonymous admins share the first, everyone posting as a channel the second.
const GROUP_ANONYMOUS_BOT = 1087968824;
const CHANNEL_BOT = 136817688;
const OUR_GROUP_MEMBERS = new Map([
  [U.owner, "creator"],
  [U.admin, "administrator"],
  [U.creator, "member"],
  [U.member, "member"]
]);
const MEMBERS = new Map([
  [GROUP_A, OUR_GROUP_MEMBERS],
  [GROUP_A_SUPER, OUR_GROUP_MEMBERS],
  [GROUP_B, new Map([[U.stranger, "creator"]])],
  [GROUP_MUTED, new Map([[U.stranger, "creator"]])]
]);

// The bot's own wording, where launchPolicy doesn't own it.
const SETTINGS_REFUSED = "Only the idea's creator (until it's approved, from a DM or its group) and its group's admins can edit this.";
const CANCEL_REFUSED = "Only the idea's creator and its group's admins can cancel this.";
const BUTTON_NOT_ON_MESSAGE = "That button isn't on this message.";
const INTERRUPTED_LAUNCH_JOB = "Interrupted by a restart. It may or may not have gone through.";
// Errors this run causes on purpose. Anything else in the bot's error log fails it.
const EXPECTED_ERRORS = new Set([
  "launch_job_failed",
  "launch_job_interrupted",
  "approve_failed",
  "imagetest_failed",
  "proposal_card_failed",
  "bot_error",
  "bot_error_reply_failed"
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Math.floor(Date.now() / 1000);

let failures = 0;
let passes = 0;
const check = (name, ok, detail = "") => {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${String(detail).split("\n")[0].slice(0, 160)})` : ""}`);
};

// ---------- Fake Telegram Bot API, and image host ----------
const calls = [];
// Every image the bot downloaded, by path, in order.
const fetches = [];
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
const chat = (id) => {
  const n = Number(id);
  if (n === CHANNEL) return { id: n, type: "channel", title: "A channel" };
  return MEMBERS.has(n) ? { id: n, type: "supergroup", title: `Group ${n}` } : { id: n, type: "private", first_name: "User" };
};
const linksIn = (payload) => (payload.reply_markup?.inline_keyboard ?? []).flat().map((button) => button.url).filter(Boolean);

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

function serveImage(route, res) {
  fetches.push(route);
  res.on("error", () => undefined);
  switch (route) {
    case "/image.png":
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(png);
    case "/moved.png":
      res.writeHead(302, { location: "/image.png" });
      return res.end();
    case "/loop.png":
      res.writeHead(302, { location: "/loop.png" });
      return res.end();
    case "/big.png":
      // No content-length: the bot only finds out how big it is while reading.
      res.writeHead(200, { "content-type": "image/png" });
      res.write(png);
      for (let i = 0; i < 6; i++) res.write(Buffer.alloc(64 * 1024));
      return res.end();
    case "/declared-big.png":
      // Says up front it's 5 MB, then never sends it.
      res.writeHead(200, { "content-type": "image/png", "content-length": "5000000" });
      return res.write(png);
    case "/slow.png":
      // Starts, then never finishes.
      res.writeHead(200, { "content-type": "image/png" });
      return res.write(png.subarray(0, 16));
    default:
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("not found");
  }
}

const telegram = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const route = req.url.split("?")[0];
  if (route.endsWith(".png")) return serveImage(route, res);
  const method = route.split("/").pop();
  const payload = body ? JSON.parse(body) : {};
  const call = { method, payload };
  if (method !== "getUpdates") calls.push(call);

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
    case "sendMessage": {
      if (Number(payload.chat_id) === GROUP_MUTED) {
        call.failed = true;
        return send(res, 403, { ok: false, error_code: 403, description: "Forbidden: bot is not a member of the supergroup chat" });
      }
      // Telegram refuses a whole message over one link button it won't open.
      if (linksIn(payload).some((url) => url.includes("localhost"))) {
        call.failed = true;
        return bad(res, "Bad Request: BUTTON_URL_INVALID");
      }
      call.result = { message_id: ++nextMessageId, date: now(), chat: chat(payload.chat_id), text: payload.text };
      return ok(res, call.result);
    }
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
// What Telegram puts in `from` when someone posts as a group or a channel. Who really sent it is in `sender_chat`.
const standIn = (id) =>
  id === GROUP_ANONYMOUS_BOT
    ? { id, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" }
    : { id, is_bot: true, first_name: "Channel", username: "Channel_Bot" };

function push(update) {
  queue.push({ update_id: nextUpdateId++, ...update });
  flushPoll();
}
function sendText(from, chatId, text, { senderChat, replyTo } = {}) {
  const mark = calls.length;
  const command = text.startsWith("/") ? text.split(/\s+/)[0] : undefined;
  push({
    message: {
      message_id: ++nextMessageId,
      date: now(),
      chat: chat(chatId),
      from: senderChat === undefined ? user(from) : standIn(from),
      ...(senderChat === undefined ? {} : { sender_chat: chat(senderChat) }),
      ...(replyTo === undefined ? {} : { reply_to_message: { message_id: replyTo, date: now(), chat: chat(chatId), text: "prompt" } }),
      text,
      ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {})
    }
  });
  return mark;
}
function tap(from, chatId, data, { messageId, forged = false } = {}) {
  const mark = calls.length;
  push({
    callback_query: {
      id: String(nextCallbackId++),
      from: user(from),
      chat_instance: "e2e",
      data,
      message: {
        message_id: messageId ?? ++nextMessageId,
        date: now(),
        chat: chat(chatId),
        text: "card",
        // A real press comes from a message showing the button. A modified client can send the data on any message.
        ...(forged ? {} : { reply_markup: { inline_keyboard: [[{ text: "button", callback_data: data }]] } })
      }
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
async function until(condition, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const messageTo = (chatId, includes) => (c) =>
  c.method === "sendMessage" && !c.failed && Number(c.payload.chat_id) === chatId && (!includes || c.payload.text.includes(includes));
const anyAnswer = (c) => c.method === "answerCallbackQuery";
const editsAfter = (mark) => calls.slice(mark).filter((c) => c.method === "editMessageText" || c.method === "editMessageReplyMarkup");

/** A command, and the first thing the bot says back in that chat. */
const say = async (from, chatId, text, options) =>
  (await waitFor(sendText(from, chatId, text, options), messageTo(chatId), `a reply to ${text.split("\n")[0]}`)).payload.text;
/** A button press, and the popup it answers with. */
const press = async (from, chatId, data, options) =>
  (await waitFor(tap(from, chatId, data, options), anyAnswer, `an answer to ${data}`)).payload.text ?? "";

async function refusedCommand(name, from, chatId, text, expected, options) {
  const reply = await say(from, chatId, text, options);
  check(name, reply === expected, reply);
}
async function refusedButton(name, from, chatId, data, expected, options) {
  const reply = await press(from, chatId, data, options);
  check(name, reply === expected, reply);
}

const ideaText = (launchpad, name, symbol, { image = IMAGE_URL, extra = "" } = {}) =>
  `/idea ${launchpad}\nName: ${name}\nSymbol: ${symbol}\nDescription: A coin idea for the permissions run.\nImage: ${image}${extra}`;
async function newIdea(from, chatId, launchpad, name, symbol, options = {}) {
  const mark = sendText(from, chatId, ideaText(launchpad, name, symbol, options), options);
  const reply = await waitFor(mark, messageTo(chatId, "Proposal Submitted"), `idea ${name}`);
  // The bot's messages open with HTML entities like &#128138;, which aren't proposal ids.
  const id = Number(reply.payload.text.match(/(?<!&)#(\d+)/)?.[1]);
  if (!id) throw new Error(`no id in: ${reply.payload.text}`);
  return id;
}
const reviewedIds = async (from, chatId) => {
  const mark = sendText(from, chatId, "/review");
  await waitFor(mark, messageTo(chatId), "a /review reply");
  await sleep(1500);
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
  FAKE_TELEGRAM_ROOT: FAKE,
  TELEGRAM_BOT_TOKEN: "123456:E2E-TEST",
  ADMIN_TELEGRAM_IDS: String(U.configuredAdmin),
  DATABASE_URL: `postgres://postgres@127.0.0.1:${DB_PORT}/postgres`,
  DATABASE_POOL_MAX: "1",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"),
  DRY_RUN: "true",
  SOLANA_RPC_URL: DEAD_RPC,
  ROBINHOOD_RPC_URL: DEAD_RPC,
  RATE_LIMIT_MAX_UPDATES: "2000",
  // The image host is this machine, which production refuses. The last phase turns this back off.
  ALLOW_PRIVATE_IMAGE_URLS: "true",
  MAX_IMAGE_BYTES: "100000",
  IMAGE_DOWNLOAD_TIMEOUT_MS: "1500",
  LOG_DIR: WORK_DIR,
  GROUP_A: String(GROUP_A),
  GROUP_B: String(GROUP_B),
  OLD_AUTHOR: String(U.oldAuthor),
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

const crashes = [];
async function startBot(extraEnv, label) {
  const mark = calls.length;
  queue = [];
  const child = runNode(["--require", path.join(HERE, "patch-telegram.cjs"), path.join(DIST, "index.js")], extraEnv, `bot-${label}.log`);
  child.on("exit", (code) => {
    console.log(`bot (${label}) exited with ${code}`);
    if (!child.stopping) crashes.push(`${label}: ${code}`);
  });
  await waitFor(mark, (c) => c.method === "setMyCommands", "the bot to start", 280_000);
  await sleep(1500);
  return child;
}
async function stopBot(child) {
  child.stopping = true;
  child.kill();
  await sleep(3000);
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

await scenario("a launch cut off by a crash or a deploy", async () => {
  const notice = await waitFor(0, messageTo(GROUP_A, `Launch job #${seeded.jobStale} for #${seeded.staleIdea} was interrupted`), "the interrupted job's notice");
  check("a launch left running by a process that died is reported in its group", notice.payload.text.includes("won't retry"), notice.payload.text);
  const reran = calls.filter(
    (c) => c.method === "sendMessage" && (c.payload.text.includes(`launch job #${seeded.jobStale} for`) || c.payload.text.includes("Would launch Interrupted Launch"))
  );
  check("...and never runs again, so it can't launch and spend twice", reran.length === 0, reran.map((c) => c.payload.text).join(" | "));
  const touched = calls.filter(
    (c) => c.method === "sendMessage" && (c.payload.text.includes(`ob #${seeded.jobRunning} for`) || c.payload.text.includes("Would launch Launching Now"))
  );
  check("a launch still inside its time window is left alone", touched.length === 0, touched.map((c) => c.payload.text).join(" | "));
});

let pump, rh, rhB, dmIdea, rejectMe;
await scenario("submitting ideas records where they came from", async () => {
  pump = await newIdea(U.creator, GROUP_A, "pumpfun", "Group Pump", "GPUMP");
  rh = await newIdea(U.creator, GROUP_A, "robinhood", "Group Hood", "GHOOD");
  rejectMe = await newIdea(U.creator, GROUP_A, "robinhood", "Reject Me", "REJME");
  rhB = await newIdea(U.stranger, GROUP_B, "robinhood", "Stranger Hood", "SHOOD");
  const dmMark = calls.length;
  dmIdea = await newIdea(U.creator, U.creator, "pumpfun", "Private Idea", "PRIV");
  check("ideas created", Boolean(pump && rh && rejectMe && rhB && dmIdea), [pump, rh, rejectMe, rhB, dmIdea].join(","));
  await waitFor(dmMark, messageTo(U.creator, "reviewed by the bot's operators"), "the note under an idea sent in a DM");
  check("an idea sent in a DM says who will review it", true);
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
  await refusedCommand("a stranger can't approve an idea from before chat ids", U.stranger, GROUP_B, `/approve ${seeded.legacyPending}`, policy.IDEA_UNKNOWN_ORIGIN);
  await refusedCommand("a group admin can't approve a private idea", U.admin, GROUP_A, `/approve ${dmIdea}`, policy.IDEA_ELSEWHERE);
  await refusedCommand("a group admin is told why an old idea with no known group isn't theirs", U.admin, GROUP_A, `/approve ${seeded.legacyPending}`, policy.IDEA_UNKNOWN_ORIGIN);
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
  const legacy = await waitFor(sendText(U.configuredAdmin, U.configuredAdmin, `/approve ${seeded.legacyPending}`), messageTo(U.configuredAdmin, "Approved proposal"), "the configured admin's approval of an old idea");
  check("a configured admin can approve an old idea with no known group, and is pointed at /launch", legacy.payload.text.includes(`/launch ${seeded.legacyPending}</code>`), legacy.payload.text);
  check("approving a Pump.fun idea shows its cashback and fee sharing", legacy.payload.text.includes("Fee sharing:"), legacy.payload.text);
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
  const busy = await say(U.admin, GROUP_A, `/reject ${seeded.runningIdea} too late`);
  check("an idea whose launch is underway can't be rejected under it", busy === `A launch for #${seeded.runningIdea} is running, so it can't be rejected.`, busy);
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
  check("the spend card shows cashback and fee sharing", card.payload.text.includes("Cashback:") && card.payload.text.includes("Fee sharing:"), card.payload.text);
  await refusedButton("Confirm only works from the spend card itself", U.configuredAdmin, GROUP_A, `confirm_launch:api:${pump}`, BUTTON_NOT_ON_MESSAGE, { forged: true });
  const mark = tap(U.configuredAdmin, GROUP_A, `confirm_launch:api:${pump}`, { messageId: card.result.message_id });
  await waitFor(mark, messageTo(GROUP_A, "Launch queued"), "the queued job");
  await waitFor(mark, (c) => c.method === "editMessageReplyMarkup" && c.payload.message_id === card.result.message_id, "the spend card's buttons to go");
  check("confirming takes the buttons off the spend card", true);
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
  const mark = tap(U.admin, GROUP_A, `confirm_launch:group:${rh}`, { messageId: card.result.message_id });
  await waitFor(mark, messageTo(GROUP_A, "Launch queued"), "the queued job");
  const done = await waitFor(mark, messageTo(GROUP_A, "Dry run"), "the dry run");
  check("the normal group flow still runs to the end (dry)", done.payload.text.includes("group mode"), done.payload.text);
  check("...and the card it was confirmed from lost its buttons",
    calls.slice(mark).some((c) => c.method === "editMessageReplyMarkup" && c.payload.message_id === card.result.message_id));
  const own = tap(U.stranger, GROUP_B, `confirm_launch:group:${rhB}`);
  await waitFor(own, messageTo(GROUP_B, "Dry run"), "the stranger's own launch");
  check("a stranger can launch their own group's idea from their own group's wallet (dry)", true);
});

await scenario("personal launches: the caller's wallet", async () => {
  await refusedCommand("a group admin can't /launchme someone else's idea", U.admin, GROUP_A, `/launchme ${rh}`, policy.PERSONAL_LAUNCH_REFUSED);
  await refusedButton("a member can't press Launch Me on someone else's idea", U.member, GROUP_A, `launch_me:${rh}`, policy.PERSONAL_LAUNCH_REFUSED);
  await refusedButton("a member can't send the confirm button", U.member, GROUP_A, `confirm_launch:personal:${rh}`, policy.PERSONAL_LAUNCH_REFUSED);
  await refusedButton("a stranger can't send the confirm button", U.stranger, GROUP_B, `confirm_launch:personal:${rh}`, policy.PERSONAL_LAUNCH_REFUSED);
  await refusedCommand("the creator can't launch from a group their idea didn't come from", U.creator, GROUP_B, `/launchme ${rh}`, policy.PERSONAL_LAUNCH_ELSEWHERE);
  const card = await waitFor(sendText(U.creator, U.creator, `/launchme ${rh}`), messageTo(U.creator, "Confirm Launch Spend"), "the spend card");
  check("the creator gets the spend card in a DM", buttons(card).includes(`confirm_launch:personal:${rh}`));
  const mark = tap(U.creator, U.creator, `confirm_launch:personal:${rh}`, { messageId: card.result.message_id });
  const done = await waitFor(mark, messageTo(U.creator, "Dry run"), "the dry run");
  check("the creator's personal launch runs (dry)", done.payload.text.includes("personal mode"), done.payload.text);
  await waitFor(sendText(U.configuredAdmin, U.configuredAdmin, `/launchme ${rh}`), messageTo(U.configuredAdmin, "Confirm Launch Spend"), "the configured admin's card");
  check("a configured admin can too", true);

  await refusedButton("a stranger can't cancel someone else's spend card", U.stranger, GROUP_B, `cancel_launch:${rh}`, CANCEL_REFUSED);
  await refusedButton("Cancel only works from the spend card itself", U.creator, U.creator, `cancel_launch:${rh}`, BUTTON_NOT_ON_MESSAGE, { forged: true });
  const second = await waitFor(sendText(U.creator, U.creator, `/launchme ${rh}`), messageTo(U.creator, "Confirm Launch Spend"), "another spend card");
  const cancelMark = tap(U.creator, U.creator, `cancel_launch:${rh}`, { messageId: second.result.message_id });
  const cancelled = await waitFor(cancelMark, anyAnswer, "the cancel");
  check("the creator can cancel their own spend card", cancelled.payload.text === "Cancelled.", cancelled.payload.text);
  await waitFor(cancelMark, (c) => c.method === "editMessageReplyMarkup" && c.payload.message_id === second.result.message_id, "the cancelled card's buttons to go");
  check("...which takes its buttons away", true);
});

let pending;
await scenario("cashback and fee sharing", async () => {
  await refusedCommand("a stranger can't redirect another group's fees with /setfees", U.stranger, GROUP_B, `/setfees ${pump} creator`, SETTINGS_REFUSED);
  await refusedCommand("a stranger can't change another group's cashback", U.stranger, GROUP_B, `/cashback ${pump} on`, SETTINGS_REFUSED);
  await refusedButton("a stranger can't press the fee buttons", U.stranger, GROUP_B, `fees_set:${pump}:creator`, SETTINGS_REFUSED);
  await refusedButton("a stranger can't press the cashback button", U.stranger, GROUP_B, `cashback_toggle:${pump}`, SETTINGS_REFUSED);
  await refusedButton("a stranger can't open the fee menu", U.stranger, GROUP_B, `fees_menu:${pump}`, SETTINGS_REFUSED);
  await refusedCommand("the creator can't change fees after approval", U.creator, GROUP_A, `/setfees ${pump} creator`, SETTINGS_REFUSED);
  const settings = await say(U.member, GROUP_A, `/feesettings ${pump}`);
  check("the refused edits changed nothing", settings.includes("None") || settings.includes("none") || settings.includes("off") || settings.includes("Off"), settings);
  pending = await newIdea(U.creator, GROUP_A, "pumpfun", "Still Pending", "PEND");
  const own = await say(U.creator, GROUP_A, `/cashback ${pending} on`);
  check("the creator can change settings before approval, in the idea's group", !own.includes("Only the idea's creator"), own);
  const fromDm = sendText(U.creator, U.creator, `/cashback ${pending} off`);
  const notice = await waitFor(fromDm, messageTo(GROUP_A, `Settings changed on #${pending}`), "the notice in the idea's group");
  check("a change made from the creator's DM is announced in the idea's group", notice.payload.text.includes("Cashback: <b>Off</b>"), notice.payload.text);
  await refusedCommand("the creator can't change settings from a group the idea didn't come from", U.creator, GROUP_B, `/cashback ${pending} on`, SETTINGS_REFUSED);
  const fake = await say(U.creator, U.creator, `/setfees ${pending} NotAWallet:100`);
  check("a fee split has to name real wallets", fake.includes("real Solana wallet addresses"), fake);
  const admin = await say(U.admin, GROUP_A, `/cashback ${pump} on`);
  check("the group's admin can change them after approval", !admin.includes("Only the idea's creator"), admin);
});

await scenario("viewing and operator tools", async () => {
  await refusedCommand("a stranger can't read another group's idea", U.stranger, GROUP_B, `/proposal ${pending}`, policy.IDEA_PRIVATE);
  await refusedCommand("the creator can't read it out in a group it didn't come from", U.creator, GROUP_B, `/proposal ${pending}`, policy.IDEA_PRIVATE);
  await refusedCommand("a stranger can't read its fee settings either", U.stranger, GROUP_B, `/feesettings ${pending}`, policy.IDEA_PRIVATE);
  const own = await say(U.creator, U.creator, `/proposal ${pending}`);
  check("the creator can read their own idea in a DM", own.includes("Proposal Details"), own);
  const member = await say(U.member, GROUP_A, `/proposal ${pending}`);
  check("anyone in the idea's own group can read it, where its card was posted", member.includes("Proposal Details"), member);
  await refusedCommand("a stranger can't run /imagetest on another group's idea", U.stranger, GROUP_B, `/imagetest ${pending}`, policy.IDEA_ELSEWHERE);
  await refusedCommand("/localprobe is for configured admins only", U.stranger, GROUP_B, `/localprobe ${pending}`, policy.CONFIGURED_ADMIN_ONLY);
  await refusedCommand("...even for the idea's own group's admin", U.admin, GROUP_A, `/localprobe ${pending}`, policy.CONFIGURED_ADMIN_ONLY);
  await refusedCommand("a stranger can't see every group's launches", U.stranger, GROUP_B, "/status", policy.CONFIGURED_ADMIN_ONLY);
  await refusedCommand("a group admin can't either", U.admin, GROUP_A, "/status", policy.CONFIGURED_ADMIN_ONLY);
  await refusedCommand("a stranger can't touch the shared mint pool", U.stranger, GROUP_B, "/vanityclean", policy.CONFIGURED_ADMIN_ONLY);
  const status = await say(U.configuredAdmin, U.configuredAdmin, "/status");
  check("a configured admin sees /status", status.includes("Bot Status"), status);
  const strangerCheck = await say(U.stranger, GROUP_B, "/launchcheck");
  check("a group's /launchcheck doesn't say which credentials the bot holds",
    strangerCheck.includes("Launch Readiness") && !/SDK signer|PumpPortal API key|Bags API key|Pinata|Treasury|grinder/i.test(strangerCheck), strangerCheck.slice(0, 120));
  check("...or how its operator has it tuned",
    !/Rate limit|Launch attempts|Require confirmation|Confirmation wait|mint suffix|mint pool|mint workers|vanity mints/i.test(strangerCheck), strangerCheck.slice(0, 160));
  const operatorCheck = await say(U.configuredAdmin, U.configuredAdmin, "/launchcheck");
  check("a configured admin's /launchcheck does", operatorCheck.includes("Pump.fun SDK signer: <b>MISSING</b>") && operatorCheck.includes("Rate limit"));
});

let anonIdea;
await scenario("anonymous admins and people posting as a channel", async () => {
  const asA = { senderChat: GROUP_A };
  const asB = { senderChat: GROUP_B };
  anonIdea = await newIdea(GROUP_ANONYMOUS_BOT, GROUP_A, "pumpfun", "Anon Idea", "ANON", asA);
  await refusedCommand("an anonymous admin of another group can't approve it", GROUP_ANONYMOUS_BOT, GROUP_B, `/approve ${anonIdea}`, policy.IDEA_ELSEWHERE, asB);
  await refusedCommand("someone posting as a channel isn't one of the group's admins", CHANNEL_BOT, GROUP_A, `/approve ${anonIdea}`, policy.ADMIN_ONLY, { senderChat: CHANNEL });
  const approved = await waitFor(sendText(GROUP_ANONYMOUS_BOT, GROUP_A, `/approve ${anonIdea}`, asA), messageTo(GROUP_A, "Approved proposal"), "the anonymous admin's approval");
  check("an anonymous admin approves their own group's idea", approved.payload.text.includes("/launchgroup"), approved.payload.text);
  await refusedCommand("an anonymous admin of another group doesn't count as its creator", GROUP_ANONYMOUS_BOT, GROUP_B, `/launchme ${anonIdea}`, policy.PERSONAL_LAUNCH_REFUSED, asB);
  await refusedCommand("...and can't change its settings", GROUP_ANONYMOUS_BOT, GROUP_B, `/cashback ${anonIdea} on`, SETTINGS_REFUSED, asB);
  await refusedCommand("anonymous admins don't all share one personal wallet", GROUP_ANONYMOUS_BOT, GROUP_B, "/mywallet", policy.PERSONAL_NEEDS_ACCOUNT, asB);
  await refusedCommand("...or its fees", GROUP_ANONYMOUS_BOT, GROUP_A, "/claimmyfees", policy.PERSONAL_NEEDS_ACCOUNT, asA);
  const noWallet = await say(GROUP_ANONYMOUS_BOT, GROUP_A, `/launchgroup ${anonIdea}`, asA);
  check("a group with no launch wallet is told to make one first", noWallet.includes("/groupwallet"), noWallet.slice(0, 120));
  // What /groupwallet would have made. The spend card never opens it.
  await pglite.query("INSERT INTO wallets (scope, scope_id, address, encrypted_secret_key, provider, created_at) VALUES ('group_portal', $1, 'e2e-group-wallet', 'unused', 'pumpportal', NOW())", [String(GROUP_A)]);
  const card = await say(GROUP_ANONYMOUS_BOT, GROUP_A, `/launchgroup ${anonIdea}`, asA);
  check("an anonymous admin can still launch from their own group's wallet", card.includes("Confirm Launch Spend"), card.slice(0, 80));

  const wizard = await say(GROUP_ANONYMOUS_BOT, GROUP_A, "/idea", asA);
  check("the wizard tells an anonymous admin why it can't start", wizard.includes("Remain Anonymous"), wizard);
  // They press Reject as themselves, then write the reason as the group.
  const rejected = await newIdea(U.member, GROUP_A, "pumpfun", "Anon Reject", "ANRJ");
  const prompt = await waitFor(tap(U.admin, GROUP_A, `reject_prompt:${rejected}`), messageTo(GROUP_A, "Reply with the reason"), "the rejection prompt");
  const promptId = prompt.result?.message_id;
  const byOther = calls.length;
  sendText(GROUP_ANONYMOUS_BOT, GROUP_A, "not a reply to it", asA);
  const done = await waitFor(sendText(GROUP_ANONYMOUS_BOT, GROUP_A, "not for us", { ...asA, replyTo: promptId }), messageTo(GROUP_A, `Rejected #${rejected}`), "the anonymous rejection");
  check("an anonymous admin's reply gives the reason for their rejection", done.payload.text.includes("not for us"), done.payload.text);
  check("...and only a reply to the prompt does", !calls.slice(byOther).some((c) => c.method === "sendMessage" && String(c.payload.text).includes("not a reply to it")));
});

await scenario("buttons sent without the message they belong to", async () => {
  let mark = calls.length;
  const noDraft = await press(U.member, GROUP_A, "wizard:cancel", { forged: true });
  check("a wizard button with no draft behind it is refused", noDraft === "No draft in progress. Start with /idea.", noDraft);
  check("...and edits nothing", editsAfter(mark).length === 0, editsAfter(mark).length);

  const question = await waitFor(sendText(U.member, U.member, "/idea"), messageTo(U.member), "the wizard's first question");
  mark = calls.length;
  const elsewhere = await press(U.member, U.member, "wizard:cancel", { messageId: 1 });
  check("a wizard button sent on another message is refused", elsewhere.startsWith("That button isn't part of your current draft"), elsewhere);
  check("...and edits nothing", editsAfter(mark).length === 0, editsAfter(mark).length);
  mark = calls.length;
  const own = await press(U.member, U.member, "wizard:cancel", { messageId: question.result.message_id });
  check("the wizard's own Cancel button still works", own === "Cancelled.", own);
  const closed = await waitFor(mark, (c) => c.method === "editMessageText", "the draft to close");
  check("...and closes the draft", closed.payload.message_id === question.result.message_id && closed.payload.text.includes("Draft cancelled"), closed.payload.text);

  mark = calls.length;
  const claim = await press(U.admin, GROUP_A, `claim_fees:group:${GROUP_A}`, { forged: true });
  check("a fee claim sent without the fee card is refused", claim === BUTTON_NOT_ON_MESSAGE, claim);
  const cancelClaim = await press(U.admin, GROUP_A, `claim_fees_cancel:group:${GROUP_A}`, { forged: true });
  check("...and so is its Cancel", cancelClaim === BUTTON_NOT_ON_MESSAGE, cancelClaim);
  check("...and neither edits the message", editsAfter(mark).length === 0, editsAfter(mark).length);
  const real = await press(U.admin, GROUP_A, `claim_fees:group:${GROUP_A}`);
  check("the fee card's own button still works (dry run)", real === "Dry run: nothing claimed.", real);
});

let localSite;
await scenario("links on idea cards", async () => {
  const ftp = await say(U.creator, GROUP_A, ideaText("pumpfun", "Ftp Link", "FTPL", { extra: "\nWebsite: ftp://example.com/coin" }));
  check("a link that isn't http(s) is refused when the idea comes in", ftp.includes("Links must start with https:// or http://."), ftp.slice(0, 160));
  const mark = calls.length;
  localSite = await newIdea(U.creator, GROUP_A, "robinhood", "Local Site", "LSITE", { extra: "\nWebsite: http://localhost:3000/" });
  const attempts = calls.slice(mark).filter((c) => c.method === "sendMessage" && c.payload.text.includes("Proposal Submitted"));
  const [refused, resent] = attempts;
  check("a card Telegram refuses over one link button is sent again without its links",
    attempts.length === 2 && refused.failed && !resent.failed && linksIn(resent.payload).length === 0,
    attempts.map((c) => `${c.failed ? "refused" : "sent"} with ${linksIn(c.payload).length} links`).join(", "));
  check("...and keeps its other buttons", resent && buttons(resent).includes(`approve:${localSite}`), resent ? buttons(resent).join(" ") : "");
});

let broken;
await scenario("a broken image link can't take the bot down", async () => {
  broken = await newIdea(U.owner, GROUP_A, "robinhood", "Broken Image", "BROKE", { image: `${FAKE}/missing.png` });
  const mark = calls.length;
  const answer = await press(U.admin, GROUP_A, `approve:${broken}`);
  check("Approve on an idea with a broken image link starts as usual", answer === "Approving...", answer);
  const failed = await waitFor(mark, messageTo(GROUP_A, "missing.png"), "the approval to report the broken image");
  check("...reports the broken image in the group", failed.payload.text.includes("404"), failed.payload.text);
  check("...and the bot is still running", (await say(U.member, GROUP_A, "/ping")) === "pong");
  const viaCommand = await say(U.admin, GROUP_A, `/approve ${broken}`);
  check("/approve on it reports the broken image too", viaCommand.includes("404"), viaCommand);
  check("...and the bot is still running", (await say(U.member, GROUP_A, "/ping")) === "pong");
});

await scenario("a group that blocked the bot can't take it down", async () => {
  const mark = sendText(U.stranger, GROUP_MUTED, "/help");
  await waitFor(
    mark,
    (c) => c.method === "sendMessage" && c.failed && Number(c.payload.chat_id) === GROUP_MUTED && c.payload.text.includes("Something went wrong"),
    "the bot to try reporting the failure there"
  );
  await sleep(700);
  check("the bot keeps running after Telegram refuses both its reply and its error report", (await say(U.member, GROUP_A, "/ping")) === "pong");
});

await scenario("image downloads have limits", async () => {
  // Split between two people: each may only have 5 ideas waiting for review.
  const big = await newIdea(U.owner, GROUP_A, "robinhood", "Huge Image", "HUGE", { image: `${FAKE}/big.png` });
  const declared = await newIdea(U.owner, GROUP_A, "robinhood", "Huge Declared", "HUGED", { image: `${FAKE}/declared-big.png` });
  const moved = await newIdea(U.admin, GROUP_A, "robinhood", "Moved Image", "MOVED", { image: `${FAKE}/moved.png` });
  const loop = await newIdea(U.admin, GROUP_A, "robinhood", "Loop Image", "LOOPY", { image: `${FAKE}/loop.png` });
  const slow = await newIdea(U.admin, GROUP_A, "robinhood", "Slow Image", "SLOWW", { image: `${FAKE}/slow.png` });

  const bigReply = await say(U.admin, GROUP_A, `/imagetest ${big}`);
  check("an image that turns out too big is cut off mid-download", bigReply.includes("too large"), bigReply);
  const declaredReply = await say(U.admin, GROUP_A, `/imagetest ${declared}`);
  check("one that says up front it's too big isn't downloaded", declaredReply.includes("too large"), declaredReply);
  const movedReply = await say(U.admin, GROUP_A, `/imagetest ${moved}`);
  check("a redirect to a real image is followed", movedReply.includes("Image fetch OK"), movedReply);
  const loopReply = await say(U.admin, GROUP_A, `/imagetest ${loop}`);
  check("a redirect loop gives up", loopReply.includes("too many redirects"), loopReply);

  const fetched = fetches.length;
  const slowMark = sendText(U.admin, GROUP_A, `/imagetest ${slow}`);
  await until(() => fetches.slice(fetched).includes("/slow.png"), "the bot to start the slow download");
  const pongMark = sendText(U.stranger, GROUP_B, "/ping");
  const pong = await waitFor(pongMark, messageTo(GROUP_B, "pong"), "an answer in another group while the download hangs", 5_000);
  const slowReply = await waitFor(slowMark, messageTo(GROUP_A), "the hung download to give up", 30_000);
  check("other chats get answers while an image download hangs", calls.indexOf(pong) < calls.indexOf(slowReply));
  check("a download that hangs gives up", slowReply.payload.text.includes("longer than"), slowReply.payload.text);
});

await scenario("a group upgrading to a supergroup", async () => {
  const before = pending;
  push({ message: { message_id: ++nextMessageId, date: now(), chat: chat(GROUP_A), from: user(U.owner), migrate_to_chat_id: GROUP_A_SUPER } });
  await sleep(1500);
  const moved = await reviewedIds(U.admin, GROUP_A_SUPER);
  check("the group's ideas follow it to its new chat id", moved.includes(before), moved.join(","));
  const approved = await say(U.admin, GROUP_A_SUPER, `/approve ${before}`);
  check("its admins can still approve them", approved.includes("Approved proposal"), approved);
});

await stopBot(phase1);

const phase2 = await startBot({ ALLOW_GROUP_ADMINS: "false" }, "phase2");
console.log("\nbot restarted (ALLOW_GROUP_ADMINS=false)");
await scenario("with group admins turned off", async () => {
  const phase2Idea = await newIdea(U.creator, GROUP_A_SUPER, "robinhood", "No Admins", "NOADM");
  await refusedCommand("a group admin can't approve even their own group's idea", U.admin, GROUP_A_SUPER, `/approve ${phase2Idea}`, policy.ADMIN_ONLY);
  await refusedCommand("nor can an anonymous admin", GROUP_ANONYMOUS_BOT, GROUP_A_SUPER, `/approve ${phase2Idea}`, policy.ADMIN_ONLY, { senderChat: GROUP_A_SUPER });
  await refusedButton("a group admin can't send the confirm button", U.admin, GROUP_A_SUPER, `confirm_launch:group:${rh}`, policy.ADMIN_ONLY);
  const approved = await say(U.configuredAdmin, GROUP_A_SUPER, `/approve ${phase2Idea}`);
  check("a configured admin still can", approved.includes("Approved proposal"), approved);
  const another = await newIdea(U.creator, U.creator, "pumpfun", "Later Idea", "LATER");
  const reviewed = await reviewedIds(U.configuredAdmin, U.configuredAdmin);
  check("a configured admin still reviews everything", reviewed.includes(another), reviewed.join(","));
});
await stopBot(phase2);

const phase3 = await startBot({ ALLOW_GROUP_ADMINS: "true", ALLOW_PRIVATE_IMAGE_URLS: "false" }, "phase3");
console.log("\nbot restarted (production image rules)");
let ownMachine;
await scenario("image links into the bot's own network", async () => {
  const fetched = fetches.length;
  ownMachine = await newIdea(U.creator, GROUP_A_SUPER, "robinhood", "Local Image", "LOCALI");
  const byName = await newIdea(U.creator, GROUP_A_SUPER, "robinhood", "Named Local", "NAMED", { image: `http://localhost:${TELEGRAM_PORT}/image.png` });
  const metadata = await newIdea(U.creator, GROUP_A_SUPER, "robinhood", "Cloud Metadata", "META", { image: "http://169.254.169.254/latest/meta-data/" });
  for (const [label, id] of [["the bot's own machine", ownMachine], ["localhost by name", byName], ["the cloud metadata address", metadata]]) {
    const reply = await say(U.admin, GROUP_A_SUPER, `/imagetest ${id}`);
    check(`an image link to ${label} is refused`, reply.includes(imageRules.BLOCKED_IMAGE_URL), reply);
  }
  const mark = calls.length;
  const answer = await press(U.admin, GROUP_A_SUPER, `approve:${ownMachine}`);
  await waitFor(mark, messageTo(GROUP_A_SUPER, imageRules.BLOCKED_IMAGE_URL), "the approval to refuse the image link");
  check("Approve refuses it too", answer === "Approving...", answer);
  check("the bot never downloaded any of them", fetches.length === fetched, fetches.slice(fetched).join(","));
});

await scenario("one person can't flood the review queue", async () => {
  for (let i = 1; i <= 5; i++) await newIdea(U.member, GROUP_A_SUPER, "robinhood", `Flood ${i}`, `FLOOD${i}`);
  const sixth = await say(U.member, GROUP_A_SUPER, ideaText("robinhood", "Flood 6", "FLOOD6"));
  check("a sixth idea waiting for review from one person is refused", sixth.includes("You already have 5 ideas waiting for review"), sixth.slice(0, 160));
  const operator = await newIdea(U.configuredAdmin, U.configuredAdmin, "robinhood", "Operator Idea", "OPER");
  check("the bot's configured admins aren't capped", Boolean(operator));
  const mark = sendText(U.configuredAdmin, U.configuredAdmin, "/review");
  await waitFor(mark, messageTo(U.configuredAdmin, "These are the 10 oldest"), "the note under a full /review");
  check("a full /review says there are more", true);
});
await stopBot(phase3);

// ---------- What ended up in the database ----------
console.log("\n--- the database afterwards");
const one = async (sql, params) => (await pglite.query(sql, params)).rows[0];
const jobOf = (id) => one("SELECT status, last_error FROM launch_jobs WHERE id = $1", [id]);
const statusOf = async (id) => (await one("SELECT status FROM proposals WHERE id = $1", [id]))?.status;
const attemptsOn = async (id) => (await one("SELECT COUNT(*)::int AS n FROM launch_attempts WHERE proposal_id = $1", [id])).n;
const refused = [
  [seeded.jobApi, policy.API_LAUNCH_REFUSED, seeded.jobApiIdea],
  [seeded.jobForeign, policy.IDEA_ELSEWHERE, seeded.jobForeignIdea],
  [seeded.jobPersonal, policy.PERSONAL_LAUNCH_REFUSED, seeded.jobPersonalIdea]
];
for (const [jobId, reason, ideaId] of refused) {
  const row = await jobOf(jobId);
  check(`queued job ${jobId} failed for the right reason`, row.status === "failed" && row.last_error === reason, `${row.status}: ${row.last_error}`);
  const attempts = await attemptsOn(ideaId);
  check(`queued job ${jobId} never started a launch attempt`, attempts === 0, attempts);
}
const good = await jobOf(seeded.jobGood);
check("the legitimate queued job completed", good.status !== "failed" && good.status !== "queued", good.status);
const stale = await jobOf(seeded.jobStale);
check("the interrupted job is marked failed with the reason, not requeued", stale.status === "failed" && stale.last_error === INTERRUPTED_LAUNCH_JOB, `${stale.status}: ${stale.last_error}`);
const running = await jobOf(seeded.jobRunning);
check("the job inside its window is still running, untouched", running.status === "running", running.status);
check("neither got a new launch attempt", (await attemptsOn(seeded.staleIdea)) === 0 && (await attemptsOn(seeded.runningIdea)) === 0);
check("the interrupted job's idea is still approved, for its admins to decide", (await statusOf(seeded.staleIdea)) === "approved");
check("the idea whose launch was underway wasn't rejected under it", (await statusOf(seeded.runningIdea)) === "approved");
check("an idea whose image couldn't be fetched stays pending", (await statusOf(broken)) === "pending");
check("so does one whose image points into the bot's network", (await statusOf(ownMachine)) === "pending");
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

// ---------- What the bot logged ----------
const errorLog = path.join(WORK_DIR, "error.jsonl");
const errors = fs.existsSync(errorLog)
  ? fs.readFileSync(errorLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  : [];
// The muted group is the only place this run makes Telegram refuse the bot's replies.
const unexpected = errors.filter(
  (entry) => !EXPECTED_ERRORS.has(entry.event) || (entry.event.startsWith("bot_error") && Number(entry.chatId) !== GROUP_MUTED)
);
console.log(`\nbot error log: ${errors.length} entries, ${unexpected.length} unexpected (logs in ${WORK_DIR})`);
for (const entry of unexpected.slice(0, 12)) console.log(`  ${entry.event}: ${String(entry.error ?? "").slice(0, 200)}`);
check("the bot logged no unexpected errors", unexpected.length === 0, unexpected.map((entry) => entry.event).join(","));
const logged = new Set(errors.map((entry) => entry.event));
for (const event of ["launch_job_interrupted", "approve_failed", "imagetest_failed", "proposal_card_failed", "bot_error_reply_failed"]) {
  check(`the run reached ${event}`, logged.has(event));
}
check("the bot never crashed", crashes.length === 0, crashes.join("; "));

telegram.close();
await database.stop();
await pglite.close();
console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nALL ${passes} PASSED`);
process.exit(failures ? 1 : 0);
