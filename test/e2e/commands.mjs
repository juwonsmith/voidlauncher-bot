// End-to-end run of the real bot over every command, every inline button and the whole /idea wizard, for every
// launchpad. The bot (dist/index.js, or E2E_DIST) runs against a fake Telegram Bot API and a throwaway in-memory
// Postgres, as a group's owner, admin and members, a stranger with a group of their own, and a configured admin, in DMs
// and in groups. Every message the bot sends is checked: Telegram's HTML rules (the fake refuses bad HTML the way
// Telegram does), no undefined/NaN/null/[object Object], no stack traces or RPC details, no private key anywhere but an
// allowed export in a DM. At the end the bot's error log must hold only the errors this run causes on purpose.
//
// Nothing can reach a chain or an outside service: DRY_RUN stays on, every RPC is a dead local port, and
// commands-guard.cjs refuses every connection that leaves this machine (Telegram's file API and PumpPortal's
// create-wallet are answered by the fake instead). The bot and the seed run from a temp folder, so the repo's .env
// (production settings) is never loaded.
//
// usage: npx tsc --outDir dist-e2e-commands, then
//   PGTEST_DIR=<folder with @electric-sql/pglite and @electric-sql/pglite-socket installed> E2E_DIST=dist-e2e-commands \
//   node test/e2e/commands.mjs
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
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
const DIST = path.join(BOT_DIR, process.env.E2E_DIST ?? "dist");
// A pure module: no config, no .env, no network.
const policy = await import(pathToFileURL(path.join(DIST, "launchPolicy.js")).href);
const botRequire = createRequire(path.join(BOT_DIR, "package.json"));
const nacl = botRequire("tweetnacl");
const bs58 = botRequire("bs58").default ?? botRequire("bs58");

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-commands-"));
const BLOCKED_LOG = path.join(WORK_DIR, "blocked-hosts.log");
const TELEGRAM_PORT = 8291;
const DB_PORT = 5644;
const DEAD_RPC = "http://127.0.0.1:9";
const FAKE = `http://127.0.0.1:${TELEGRAM_PORT}`;
const IMAGE_URL = `${FAKE}/image.png`;
const TOKEN = "123456:E2E-TEST";
const BOT_ID = 999;

// Supergroup ids sit below -1000000000000; basic groups above it.
const GROUP_A = -1000000000111;
const GROUP_B = -1000000000222;
const BASIC = -4001234;
const BASIC_UP = -1000004001234;
const GROUP_A_USERNAME = "e2e_group_a";
const U = { operator: 1000, owner: 2000, admin: 2001, creator: 2002, member: 2003, locked: 2005, stranger: 3000 };
const GROUP_ANONYMOUS_BOT = 1087968824;
const CHANNEL_BOT = 136817688;
const CHANNEL = -1000000000555;
const groupA = new Map([
  [U.owner, "creator"],
  [U.admin, "administrator"],
  [U.creator, "member"],
  [U.member, "member"],
  [U.locked, "member"],
  [BOT_ID, "administrator"]
]);
const basic = new Map([
  [U.owner, "creator"],
  [U.admin, "administrator"],
  [U.member, "member"],
  [BOT_ID, "administrator"]
]);
const MEMBERS = new Map([
  [GROUP_A, groupA],
  [GROUP_B, new Map([[U.stranger, "creator"], [BOT_ID, "member"]])],
  [BASIC, basic],
  [BASIC_UP, basic]
]);
const NAMES = new Map(Object.entries(U).map(([name, id]) => [id, name]));
const who = (id) => NAMES.get(id) ?? (id === GROUP_ANONYMOUS_BOT ? "an anonymous admin" : id === CHANNEL_BOT ? "a channel poster" : String(id));
const CHAT_NAMES = new Map([[GROUP_A, "group A"], [GROUP_B, "the stranger's group B"], [BASIC, "a basic group"], [BASIC_UP, "the upgraded basic group"]]);
const where = (chatId) => (chatId > 0 ? `${who(chatId)}'s DM` : CHAT_NAMES.get(chatId) ?? String(chatId));

const ELYSIUM_FACTORY = "0x9A5b6E0F7a2b7d98b8B55130961ebb45a0Bc13db";
const ELYSIUM_ROUTER = "0x4a0Ac4527dBFC44f9d2E85b9E63b3c211De37cA6";
const PAIR_TOKEN = `0x${crypto.randomBytes(20).toString("hex")}`;
const FEE_WALLET = bs58.encode(nacl.sign.keyPair().publicKey);
// Errors this run causes on purpose. Anything else in the bot's error log fails it.
const EXPECTED_ERRORS = new Set([
  "one_shot_failed", // a one-message launch whose picture Telegram no longer has
  "approve_failed", // an idea whose uploaded image Telegram no longer has
  "group_export_check_failed", // /exportgroupwallet for a chat Telegram doesn't know
  "launch_result_message_failed" // a launch result Telegram keeps refusing, on purpose
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Math.floor(Date.now() / 1000);

// ---------- Output ----------
let failures = 0;
let passes = 0;
// Never print a private key, even a throwaway one.
const redact = (text) =>
  String(text)
    .replace(/(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![1-9A-HJ-NP-Za-km-z])/g, "[key redacted]")
    .replace(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, "[key redacted]")
    .replace(/e2e-api-[0-9a-f]+/g, "[api key redacted]");
const oneLine = (text, max = 240) => redact(String(text ?? "")).replace(/\s*\n\s*/g, " ⏎ ").slice(0, max);
const check = (name, ok, detail = "") => {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== "" && detail !== undefined ? ` (${oneLine(detail)})` : ""}`);
  return ok;
};
const info = (text) => console.log(`INFO ${oneLine(text, 400)}`);
async function scenario(name, run) {
  console.log(`\n--- ${name}`);
  try {
    await run();
  } catch (error) {
    check(`${name}: ran to the end`, false, error.stack ?? error.message);
  }
}

// ---------- Fake Telegram Bot API (also the image host and PumpPortal's create-wallet) ----------
const calls = [];
const taps = [];
const answered = new Set();
let queue = [];
let poll;
let nextUpdateId = 1;
let nextMessageId = 5000;
let nextCallbackId = 1;
let lastAction = "startup";
let pumpPortalDown = false;
/** sendMessage calls to refuse with a 429 first, the way Telegram does when the bot is over its rate limits. */
const rateLimits = [];
const rateLimited = [];
/** Wallets the fake PumpPortal handed out: their keys must only ever reach a group's owner, in a DM. */
const portalWallets = [];

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const ok = (res, result) => send(res, 200, { ok: true, result });
const bad = (res, description) => send(res, 400, { ok: false, error_code: 400, description });
const chat = (id) => {
  const n = Number(id);
  if (n === CHANNEL) return { id: n, type: "channel", title: "A channel" };
  if (MEMBERS.has(n)) {
    return { id: n, type: n === BASIC ? "group" : "supergroup", title: CHAT_NAMES.get(n) ?? `Group ${n}`, ...(n === GROUP_A ? { username: GROUP_A_USERNAME } : {}) };
  }
  // A private chat carries the user's own @username, as in Telegram.
  return { id: n, type: "private", first_name: `User${n}`, username: `user${n}` };
};

function flushPoll() {
  if (!poll) return;
  const pending = queue.filter((update) => update.update_id >= poll.offset);
  if (pending.length === 0) return;
  const { res } = poll;
  poll = undefined;
  ok(res, pending);
}

// A 512x512 PNG header is all the bot's image check reads.
const png = Buffer.alloc(64);
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
png.write("IHDR", 12, "latin1");
png.writeUInt32BE(512, 16);
png.writeUInt32BE(512, 20);

// Telegram's HTML: these tags only, properly nested, every < escaped. A bare & is kept as text by Telegram, so that's
// only flagged by the audit at the end.
const TELEGRAM_TAGS = new Set(["b", "strong", "i", "em", "u", "ins", "s", "strike", "del", "span", "tg-spoiler", "a", "code", "pre", "blockquote", "tg-emoji"]);
function telegramHtmlProblem(text) {
  const open = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "<") continue;
    const close = text.indexOf(">", i);
    if (close === -1) return `Unclosed start tag at byte offset ${i}`;
    const tag = text.slice(i + 1, close);
    if (tag.startsWith("/")) {
      const name = tag.slice(1).trim().toLowerCase();
      const top = open.pop();
      if (top === undefined) return `Unexpected end tag "${name}" at byte offset ${i}`;
      if (top !== name) return `Unmatched end tag at byte offset ${i}, expected "</${top}>", found "</${name}>"`;
    } else {
      const name = (tag.match(/^[A-Za-z0-9-]*/)?.[0] ?? "").toLowerCase();
      if (!TELEGRAM_TAGS.has(name)) return `Unsupported start tag "${name}" at byte offset ${i}`;
      if (name === "a" && !/\bhref\s*=/.test(tag)) return `Tag "a" without href at byte offset ${i}`;
      open.push(name);
    }
    i = close;
  }
  return open.length > 0 ? `Can't find end tag corresponding to start tag "${open.at(-1)}"` : undefined;
}
const visibleText = (payload) =>
  payload.parse_mode === "HTML"
    ? String(payload.text ?? "")
        .replace(/<[^>]*>/g, "")
        .replace(/&(lt|gt|amp|quot|#\d+|#x[0-9a-f]+);/gi, "x")
    : String(payload.text ?? "");
/** What Telegram would refuse a sendMessage or editMessageText over. */
function deliveryProblem(payload) {
  const text = String(payload.text ?? "");
  if (!text.trim()) return "Bad Request: message text is empty";
  if (payload.parse_mode === "HTML") {
    const problem = telegramHtmlProblem(text);
    if (problem) return `Bad Request: can't parse entities: ${problem}`;
  }
  if (visibleText(payload).length > 4096) return "Bad Request: message is too long";
  for (const button of (payload.reply_markup?.inline_keyboard ?? []).flat()) {
    if (button.callback_data !== undefined && Buffer.byteLength(button.callback_data) > 64) return "Bad Request: BUTTON_DATA_INVALID";
    if (button.url !== undefined && (!/^(https?|tg):\/\//i.test(button.url) || button.url.includes("localhost"))) {
      return "Bad Request: BUTTON_URL_INVALID";
    }
  }
  return undefined;
}

function serveFile(route, res) {
  res.on("error", () => undefined);
  // Telegram's file download: /file/bot<token>/photos/<file_id>.png
  const name = route.split("/").pop();
  if (route === "/image.png" || (route.startsWith("/file/") && !name.startsWith("broken"))) {
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(png);
  }
  res.writeHead(404, { "content-type": "text/plain" });
  return res.end("not found");
}

const withPhotos = new Set();
const telegram = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const url = new URL(req.url, FAKE);
  const route = url.pathname;
  if (route.endsWith(".png")) return serveFile(route, res);
  const call = { method: route.split("/").pop(), payload: body ? JSON.parse(body) : {}, cause: lastAction, at: Date.now() };

  if (route === "/pumpportal/create-wallet") {
    call.method = "pumpportal:create-wallet";
    calls.push(call);
    if (pumpPortalDown) return send(res, 500, { error: "down for the test" });
    const keypair = nacl.sign.keyPair();
    const wallet = {
      publicKey: bs58.encode(keypair.publicKey),
      privateKey: bs58.encode(keypair.secretKey),
      apiKey: `e2e-api-${crypto.randomBytes(16).toString("hex")}`
    };
    portalWallets.push(wallet);
    return send(res, 200, wallet);
  }

  const { method, payload } = call;
  if (method !== "getUpdates") calls.push(call);

  const limit = method === "sendMessage" && rateLimits.find((rule) => rule.times > 0 && rule.match.test(payload.text ?? ""));
  if (limit) {
    limit.times -= 1;
    // Telegram didn't take it, so the finders mustn't see it as sent.
    calls.pop();
    rateLimited.push(call);
    return send(res, 429, {
      ok: false,
      error_code: 429,
      description: `Too Many Requests: retry after ${limit.retryAfter}`,
      parameters: { retry_after: limit.retryAfter }
    });
  }

  switch (method) {
    case "getMe":
      return ok(res, { id: BOT_ID, is_bot: true, first_name: "VoidLauncher", username: "VoidLauncherBot" });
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
    case "sendPhoto":
    case "editMessageCaption":
      // A card with a picture: its caption is checked and searched like any message's text.
      payload.text = payload.caption;
    // falls through
    case "sendMessage":
    case "editMessageText": {
      const sends = method === "sendMessage" || method === "sendPhoto";
      const edited = sends ? undefined : withPhotos.has(payload.message_id);
      const problem =
        edited !== undefined && edited !== (method === "editMessageCaption")
          ? `Bad Request: there is no ${edited ? "text" : "caption"} in the message to edit`
          : method === "sendPhoto" && String(payload.photo).startsWith("file-")
            ? "Bad Request: can't use file of type Document as Photo"
            : payload.caption !== undefined && visibleText(payload).length > 1024
              ? "Bad Request: message caption is too long"
              : deliveryProblem(payload);
      if (problem) {
        call.failed = true;
        call.error = problem;
        return bad(res, problem);
      }
      call.result = {
        message_id: sends ? ++nextMessageId : payload.message_id,
        date: now(),
        chat: chat(payload.chat_id),
        text: payload.text,
        ...(payload.reply_markup ? { reply_markup: payload.reply_markup } : {})
      };
      if (method === "sendPhoto") withPhotos.add(call.result.message_id);
      return ok(res, call.result);
    }
    case "answerCallbackQuery": {
      const id = payload.callback_query_id;
      if (answered.has(id)) {
        call.failed = true;
        call.error = "Bad Request: query is too old and response timeout expired or query ID is invalid";
        return bad(res, call.error);
      }
      answered.add(id);
      if ((payload.text ?? "").length > 200) {
        call.failed = true;
        call.error = "Bad Request: MESSAGE_TOO_LONG";
        return bad(res, call.error);
      }
      return ok(res, true);
    }
    case "getChatMember": {
      const members = MEMBERS.get(Number(payload.chat_id));
      if (!members) return bad(res, "Bad Request: chat not found");
      const status = members.get(Number(payload.user_id)) ?? "left";
      const canDelete = Number(payload.user_id) === BOT_ID && status === "administrator" ? { can_delete_messages: true } : {};
      return ok(res, { status, ...canDelete, user: { id: Number(payload.user_id), is_bot: Number(payload.user_id) === BOT_ID, first_name: "User" } });
    }
    case "getChat":
      return MEMBERS.has(Number(payload.chat_id)) ? ok(res, chat(payload.chat_id)) : bad(res, "Bad Request: chat not found");
    case "getFile": {
      const fileId = url.searchParams.get("file_id") ?? payload.file_id ?? "";
      if (fileId.startsWith("gone")) return bad(res, "Bad Request: wrong file_id or the file is temporarily unavailable");
      return ok(res, { file_id: fileId, file_unique_id: `${fileId}-u`, file_size: 64, file_path: `photos/${fileId}.png` });
    }
    default:
      return ok(res, true);
  }
});

// ---------- Updates ----------
const user = (id) => ({ id, is_bot: false, first_name: `User${id}`, username: `user${id}` });
const standIn = (id) =>
  id === GROUP_ANONYMOUS_BOT
    ? { id, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" }
    : { id, is_bot: true, first_name: "Channel", username: "Channel_Bot" };
const botMessage = (chatId, messageId) => ({
  message_id: messageId,
  date: now(),
  chat: chat(chatId),
  from: { id: BOT_ID, is_bot: true, first_name: "VoidLauncher", username: "VoidLauncherBot" },
  text: "the bot's question"
});

function push(update, label) {
  lastAction = label;
  queue.push({ update_id: nextUpdateId++, ...update });
  flushPoll();
}
function message(from, chatId, fields, { replyTo, senderChat } = {}) {
  return {
    message_id: ++nextMessageId,
    date: now(),
    chat: chat(chatId),
    from: senderChat === undefined ? user(from) : standIn(from),
    ...(senderChat === undefined ? {} : { sender_chat: chat(senderChat) }),
    ...(replyTo ? { reply_to_message: botMessage(chatId, replyTo) } : {}),
    ...fields
  };
}
function sendText(from, chatId, text, options = {}) {
  const mark = calls.length;
  const command = text.startsWith("/") ? text.split(/\s+/)[0] : undefined;
  const entities = command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {};
  const firstLine = text.split("\n")[0].slice(0, 90) + (text.includes("\n") ? " (+ more lines)" : "");
  push({ message: message(from, chatId, { text, ...entities }, options) }, `${who(from)} in ${where(chatId)}: "${firstLine}"`);
  return mark;
}
function sendPhoto(from, chatId, { fileId, width = 512, height = 512, size = 40_000, replyTo, caption } = {}) {
  const mark = calls.length;
  const photo = [
    { file_id: `${fileId}-thumb`, file_unique_id: `${fileId}-t`, width: 90, height: 90, file_size: 1_000 },
    { file_id: fileId, file_unique_id: `${fileId}-u`, width, height, file_size: size }
  ];
  push({ message: message(from, chatId, { photo, ...(caption === undefined ? {} : { caption }) }, { replyTo }) }, `${who(from)} in ${where(chatId)}: a ${width}x${height} photo (${size} bytes)`);
  return mark;
}
/** A command in reply to someone's picture. */
function sendReplyToPhoto(from, chatId, text) {
  const mark = calls.length;
  const photo = [{ file_id: "replied-logo", file_unique_id: "rl", width: 512, height: 512, file_size: 40_000 }];
  const replied = { message_id: ++nextMessageId, date: now(), chat: chat(chatId), from: user(from), photo };
  push({ message: message(from, chatId, { text, entities: [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0].length }], reply_to_message: replied }) }, `${who(from)} replies to a picture with "${text.split("\n")[0]}"`);
  return mark;
}
/** A button press. A real one comes from a message showing the button; `forged` sends the data on a message without it. */
function tap(from, chatId, data, { messageId, forged = false } = {}) {
  const mark = calls.length;
  const id = `cb${nextCallbackId++}`;
  const label = `${who(from)} in ${where(chatId)} pressed [${data}]${forged ? " (forged)" : ""}`;
  taps.push({ id, label });
  push(
    {
      callback_query: {
        id,
        from: user(from),
        chat_instance: "e2e",
        data,
        message: {
          message_id: messageId ?? ++nextMessageId,
          date: now(),
          chat: chat(chatId),
          from: { id: BOT_ID, is_bot: true, first_name: "VoidLauncher" },
          text: "card",
          ...(forged ? {} : { reply_markup: { inline_keyboard: [[{ text: "button", callback_data: data }]] } })
        }
      }
    },
    label
  );
  return { mark, id };
}

// ---------- Waiting and checking ----------
async function maybeFind(mark, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = calls.slice(mark).find(predicate);
    if (found || Date.now() >= deadline) return found;
    await sleep(80);
  }
}
async function waitFor(mark, predicate, label, timeoutMs = 20_000) {
  const found = await maybeFind(mark, predicate, timeoutMs);
  if (!found) throw new Error(`timed out waiting for ${label}`);
  return found;
}
const isOut = (c) => ["sendMessage", "editMessageText", "sendPhoto", "editMessageCaption"].includes(c.method);
const inChat = (chatId) => (c) => isOut(c) && Number(c.payload.chat_id) === chatId;
const answerTo = (id) => (c) => c.method === "answerCallbackQuery" && c.payload.callback_query_id === id;
const textOf = (call) => String(call?.payload?.text ?? "");
const matches = (text, matcher) =>
  matcher === undefined ? true : typeof matcher === "string" ? text.includes(matcher) : matcher instanceof RegExp ? matcher.test(text) : Boolean(matcher(text));
const describe = (call) => `${call.failed ? `[REFUSED: ${call.error}] ` : ""}${oneLine(textOf(call), 200)}`;
const buttonsOf = (call) => (call?.payload?.reply_markup?.inline_keyboard ?? []).flat().map((button) => button.callback_data).filter(Boolean);
const linksOf = (call) => (call?.payload?.reply_markup?.inline_keyboard ?? []).flat().map((button) => button.url).filter(Boolean);
const idOf = (text) => Number(String(text).match(/(?<!&)#(\d+)/)?.[1]) || undefined;
const addressIn = (call) => textOf(call).match(/Address: <code>([^<]+)<\/code>/)?.[1];
const messageIdOf = (call) => (["sendMessage", "sendPhoto"].includes(call?.method) ? call.result?.message_id : call?.payload?.message_id);

/** After `mark`, a message (or edit) in the chat that matches; one that Telegram refused counts as a failure. */
async function expectAfter(name, mark, chatId, matcher, timeout = 15_000) {
  const hit = await maybeFind(mark, (c) => inChat(chatId)(c) && matches(textOf(c), matcher), timeout);
  if (hit && !hit.failed) {
    check(name, true);
    return hit;
  }
  const seen = calls.slice(mark).filter(inChat(chatId));
  check(name, false, hit ? describe(hit) : seen.length > 0 ? `got: ${seen.slice(0, 3).map(describe).join(" | ")}` : "no reply");
  return hit;
}
const expectReply = (name, from, chatId, text, matcher, options = {}) =>
  expectAfter(name, sendText(from, chatId, text, options), chatId, matcher, options.timeout);
/** The answer a button press gets, by its own query id. */
async function expectAnswer(name, from, chatId, data, matcher, options = {}) {
  const { mark, id } = tap(from, chatId, data, options);
  const answer = await maybeFind(mark, answerTo(id), options.timeout ?? 12_000);
  const text = answer?.payload.text ?? "";
  check(name, Boolean(answer) && !answer.failed && matches(text, matcher), answer ? (answer.failed ? `[REFUSED: ${answer.error}] ${text}` : text || "(empty answer)") : "never answered");
  return { mark, answer, text };
}
async function expectSilence(name, mark, chatId, ms = 2_500) {
  await sleep(ms);
  const said = calls.slice(mark).filter(inChat(chatId));
  check(name, said.length === 0, said.map(describe).join(" | "));
}
async function refused(name, from, chatId, text, expected, options) {
  return expectReply(name, from, chatId, text, (t) => t === expected, options);
}
async function refusedButton(name, from, chatId, data, expected, options) {
  return expectAnswer(name, from, chatId, data, (t) => t === expected, options);
}

const ideaText = (launchpad, name, symbol, { image = IMAGE_URL, description = "A coin idea for the commands run.", fields = {} } = {}) =>
  [
    `/idea ${launchpad}`,
    `Name: ${name}`,
    `Symbol: ${symbol}`,
    `Description: ${description}`,
    ...(image === null ? [] : [`Image: ${image}`]),
    ...Object.entries(fields).map(([key, value]) => `${key}: ${value}`)
  ].join("\n");
async function submitIdea(name, from, chatId, launchpad, ideaName, symbol, options) {
  const call = await expectReply(name, from, chatId, ideaText(launchpad, ideaName, symbol, options), "Proposal Submitted");
  return { id: call && !call.failed ? idOf(textOf(call)) : undefined, call };
}

/** A spend card, then Confirm on it: queued, then the dry run's result. Returns the result message. */
async function launchDry(name, from, chatId, command, mode, id, ideaName, cardMatcher, queuedNotice = "Launch queued") {
  const card = await expectReply(`${name}: the spend card`, from, chatId, command, "Confirm Launch Spend", { timeout: 25_000 });
  if (!card || card.failed) return undefined;
  if (cardMatcher) for (const [label, matcher] of cardMatcher) check(`${name}: the card ${label}`, matches(textOf(card), matcher), textOf(card));
  check(`${name}: the card has Confirm and Cancel`, buttonsOf(card).includes(`confirm_launch:${mode}:${id}`) && buttonsOf(card).includes(`cancel_launch:${id}`), buttonsOf(card).join(" "));
  const { mark, id: queryId } = tap(from, chatId, `confirm_launch:${mode}:${id}`, { messageId: card.result.message_id });
  const answer = await maybeFind(mark, answerTo(queryId), 12_000);
  check(`${name}: Confirm queues a job`, textOf({ payload: answer?.payload }).startsWith("Queued job #"), answer?.payload.text ?? "never answered");
  await expectAfter(`${name}: the queued notice`, mark, chatId, queuedNotice);
  return expectAfter(`${name}: the dry run reports what it would launch`, mark, chatId, `Would launch ${ideaName}`, 30_000);
}

/** Progress notices for an idea's queued jobs since `mark`: one per run of the job. */
const runsSince = (mark, id) => calls.slice(mark).filter((c) => c.method === "sendMessage" && textOf(c).includes(`dry launch job #`) && textOf(c).includes(`for #${id}.`)).length;

// ---------- The wizard ----------
const promptOf = (call) => (call && !call.failed ? { id: messageIdOf(call), call } : undefined);
const nextOut = (mark, chatId, timeout = 12_000) => maybeFind(mark, inChat(chatId), timeout);
function wizardFor(from, chatId) {
  return { from, chatId, prompt: undefined };
}
function judge(name, call, matcher) {
  check(name, Boolean(call) && !call.failed && matches(textOf(call), matcher), call ? describe(call) : "no reply");
}
/** Text as a reply to the wizard's current question. `error`: the question stays where it was. */
async function wizSay(name, w, text, matcher, { error = false, replyTo, timeout } = {}) {
  const mark = sendText(w.from, w.chatId, text, { replyTo: replyTo ?? w.prompt?.id });
  const call = await nextOut(mark, w.chatId, timeout);
  judge(name, call, matcher);
  if (call && !error && !call.failed) w.prompt = promptOf(call);
  return call;
}
async function wizCommand(name, w, text, matcher, { error = false } = {}) {
  const mark = sendText(w.from, w.chatId, text);
  const call = await nextOut(mark, w.chatId);
  judge(name, call, matcher);
  if (call && !error && !call.failed) w.prompt = promptOf(call);
  return call;
}
async function wizPhoto(name, w, photo, matcher, { error = false } = {}) {
  const mark = sendPhoto(w.from, w.chatId, { ...photo, replyTo: w.prompt?.id });
  const call = await nextOut(mark, w.chatId);
  judge(name, call, matcher);
  if (call && !error && !call.failed) w.prompt = promptOf(call);
  return call;
}
/** A button on the wizard's current question: its answer, and the next question (an edit or a new message). */
async function wizPress(name, w, data, answerMatcher, matcher, { error = false, messageId } = {}) {
  const { mark, id } = tap(w.from, w.chatId, data, { messageId: messageId ?? w.prompt?.id });
  const answer = await maybeFind(mark, answerTo(id), 12_000);
  const call = matcher === null ? undefined : await nextOut(mark, w.chatId);
  const answerOk = Boolean(answer) && !answer.failed && matches(answer.payload.text ?? "", answerMatcher);
  const callOk = matcher === null || (Boolean(call) && !call.failed && matches(textOf(call), matcher));
  check(name, answerOk && callOk, `${answer ? `answer: ${answer.payload.text ?? ""}` : "never answered"}${call ? ` | ${describe(call)}` : ""}`);
  if (call && !error && !call.failed) w.prompt = promptOf(call);
  return { answer, call };
}

// ---------- Run ----------
const env = {
  ...process.env,
  BOT_DIR,
  E2E_DIST: process.env.E2E_DIST ?? "dist",
  FAKE_TELEGRAM_ROOT: FAKE,
  E2E_BLOCKED_LOG: BLOCKED_LOG,
  TELEGRAM_BOT_TOKEN: TOKEN,
  ADMIN_TELEGRAM_IDS: String(U.operator),
  ALLOW_GROUP_ADMINS: "true",
  DATABASE_URL: `postgres://postgres@127.0.0.1:${DB_PORT}/postgres`,
  DATABASE_POOL_MAX: "1",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"),
  DRY_RUN: "true",
  SOLANA_RPC_URL: DEAD_RPC,
  ROBINHOOD_RPC_URL: DEAD_RPC,
  ELYSIUM_RPC_URL: DEAD_RPC,
  ELYSIUM_FACTORY,
  ELYSIUM_ROUTER,
  BAGS_API_URL: DEAD_RPC,
  DEXSCREENER_API_URL: DEAD_RPC,
  DEX_ORDERS_ENABLED: "false",
  RATE_LIMIT_MAX_UPDATES: "5000",
  // The image host is this machine, which production refuses.
  ALLOW_PRIVATE_IMAGE_URLS: "true",
  MAX_IMAGE_BYTES: "100000",
  IMAGE_DOWNLOAD_TIMEOUT_MS: "3000",
  CUSTOM_CA_FEES_SOL: "4:0.1,5:0.2",
  GRINDER_API_TOKEN: crypto.randomBytes(16).toString("hex"),
  LOG_DIR: WORK_DIR,
  // For the seed.
  GROUP_A: String(GROUP_A),
  CREATOR: String(U.creator),
  LOCKED_USER: String(U.locked),
  IMAGE_URL
};
for (const name of [
  "HEALTHCHECK_PORT",
  "PUMPFUN_SIGNER_PRIVATE_KEY",
  "PUMPPORTAL_API_KEY",
  "BAGS_API_KEY",
  "PINATA_JWT",
  "WALLET_ENCRYPTION_LEGACY_KEYS",
  "TROJAN_REF_CODE",
  "PUMP_MINT_SUFFIX",
  "BONK_MINT_SUFFIX",
  "BAGS_MINT_SUFFIX",
  "PLATFORM_FEE_SOL",
  "PLATFORM_TREASURY_WALLET",
  "ROBINHOOD_PLATFORM_FEE_ETH",
  "ROBINHOOD_PLATFORM_TREASURY_WALLET",
  "GROUP_DAILY_LAUNCH_LIMIT",
  "USER_DAILY_LAUNCH_LIMIT",
  "RENDER"
]) {
  delete env[name];
}

const pglite = await PGlite.create();
const database = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: "127.0.0.1" });
await database.start();
await new Promise((resolve) => telegram.listen(TELEGRAM_PORT, "127.0.0.1", resolve));

const GUARDS = ["--require", path.join(HERE, "patch-telegram.cjs"), "--require", path.join(HERE, "commands-guard.cjs")];
function runNode(args, extraEnv, logName) {
  const child = spawn(process.execPath, [...GUARDS, ...args], { cwd: WORK_DIR, env: { ...env, ...extraEnv } });
  const log = fs.createWriteStream(path.join(WORK_DIR, logName));
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  return child;
}

const seed = runNode([path.join(HERE, "commands-seed.mjs")], {}, "seed.log");
const seedExit = await new Promise((resolve) => seed.on("exit", resolve));
await sleep(300);
const seedLog = fs.readFileSync(path.join(WORK_DIR, "seed.log"), "utf8").trim();
if (seedExit !== 0) throw new Error(`seed failed: ${seedLog}`);
const seeded = JSON.parse(seedLog.split("\n").pop());
const LAUNCHED = Number(seeded.launched);
console.log(`seeded: launched idea #${LAUNCHED}, a wallet the bot can't decrypt for user ${U.locked}; logs in ${WORK_DIR}`);

const crashes = [];
async function startBot(extraEnv, label) {
  const mark = calls.length;
  queue = [];
  const child = runNode([path.join(DIST, "index.js")], extraEnv, `bot-${label}.log`);
  child.on("exit", (code) => {
    console.log(`bot (${label}) exited with ${code}`);
    if (!child.stopping) crashes.push(`${label}: ${code}`);
  });
  const commands = await waitFor(mark, (c) => c.method === "setMyCommands", "the bot to start", 280_000);
  await sleep(1500);
  return { child, commands };
}
async function stopBot(child) {
  child.stopping = true;
  child.kill();
  await sleep(3000);
}

const A = GROUP_A;
const B = GROUP_B;
const phase1 = await startBot({}, "phase1");
console.log("bot started (DRY_RUN, Elysium on, custom CA on)");

await scenario("startup", async () => {
  const listed = (phase1.commands.payload.commands ?? []).map((c) => c.command);
  check("the command menu is set, with /idea, /customca and /help", ["idea", "customca", "help", "exportmywallet"].every((c) => listed.includes(c)), listed.join(","));
});

// ======================================================================================== small commands
await scenario("help and small commands, in DMs and groups", async () => {
  const places = [
    ["a member in a DM", U.member, U.member],
    ["a member in group A", U.member, A],
    ["a stranger in their own group", U.stranger, B],
    ["the configured admin in a DM", U.operator, U.operator]
  ];
  for (const [label, from, chatId] of places) {
    const start = await expectReply(`/start answers ${label}`, from, chatId, "/start", "VoidLauncher");
    if (label === places[0][0]) check("/start shows the launchpads' links", linksOf(start).length === 5, linksOf(start).join(" "));
    await expectReply(`/help answers ${label}`, from, chatId, "/help", "Power template");
    await expectReply(`/ping answers ${label}`, from, chatId, "/ping", (t) => t === "pong");
    await expectReply(`/commands answers ${label}`, from, chatId, "/commands", "<b>Commands</b>");
    await expectReply(`/customca answers ${label}`, from, chatId, "/customca", "<b>Custom CA</b>");
  }
  await expectReply("/dexpay says Dex paid is off", U.admin, A, "/dexpay", "aren't turned on");
  await expectReply("/dexstatus with no token shows its usage", U.member, A, "/dexstatus", "Usage");
  await expectReply("/dexstatus says DexScreener can't be reached when it can't", U.member, A, `/dexstatus ${FEE_WALLET}`, "couldn't be reached");
  await expectAnswer("an old Dex paid button gets an answer", U.admin, A, `dexpaid:cancel:description:${U.admin}`, "This order has ended");
});

await scenario("group-only commands, sent in a DM", async () => {
  const inGroup = "Use this command inside a Telegram group.";
  for (const command of ["/groupwallet", "/groupbalance", "/rhgroupwallet", "/rhgroupbalance", "/elygroupwallet"]) {
    await refused(`${command} in a DM says to use it in the group`, U.owner, U.owner, command, inGroup);
  }
  await refused("/claimfees in a DM points at the group and /claimmyfees", U.owner, U.owner, "/claimfees", "Use /claimfees inside the group. For your personal wallets, use /claimmyfees.");
  await refused("/launchgroup in a DM says to use it in the group", U.owner, U.owner, "/launchgroup 1", "Use /launchgroup inside the Telegram group.");
  await refused("/deletecheck in a DM says to use it in the group", U.owner, U.owner, "/deletecheck", "Use /deletecheck inside the Telegram group.");
});

// ======================================================================================== wallets
const portalByGroup = new Map();
let groupSol;
let groupEvm;
let memberSol;
let memberEvm;
await scenario("group wallets", async () => {
  await expectReply("/groupbalance before the group has a wallet says how to make one", U.member, A, "/groupbalance", "No group wallet yet");
  await expectReply("/rhgroupbalance before the group has one says how to make one", U.member, A, "/rhgroupbalance", "No Robinhood group wallet yet");
  for (const command of ["/groupwallet", "/rhgroupwallet", "/elygroupwallet"]) {
    await refused(`a plain member can't run ${command}`, U.member, A, command, policy.ADMIN_ONLY);
    await refused(`someone who isn't in the group can't run ${command} there`, U.stranger, A, command, policy.ADMIN_ONLY);
  }
  await refused("someone posting as a channel isn't a group admin", CHANNEL_BOT, A, "/groupwallet", policy.ADMIN_ONLY, { senderChat: CHANNEL });

  pumpPortalDown = true;
  const down = await expectReply("/groupwallet while PumpPortal is down says so, and the bot keeps going", U.stranger, B, "/groupwallet", "PumpPortal wallet creation failed");
  check("...and still shows the EVM wallet", textOf(down).includes("<b>Robinhood Chain</b>") && /Address: <code>0x[0-9a-fA-F]{40}<\/code>/.test(textOf(down)), textOf(down));
  pumpPortalDown = false;
  await expectReply("...and leaves no half-made wallet behind", U.stranger, B, "/groupbalance", "No group wallet yet");

  const created = await expectReply("a group admin creates the group's Solana launch wallet", U.admin, A, "/groupwallet", "Created a new wallet.", { timeout: 25_000 });
  groupSol = addressIn(created);
  portalByGroup.set(A, portalWallets.at(-1));
  check("...which is the wallet PumpPortal made", Boolean(groupSol) && groupSol === portalWallets.at(-1)?.publicKey, groupSol);
  check("...and its balance, which the dead RPC can't give, shows as unavailable", textOf(created).includes("Balance: unavailable right now"), textOf(created));
  check("...with a copy button for the SOL address", (created?.payload.reply_markup?.inline_keyboard ?? []).flat().some((b) => b.copy_text?.text === groupSol));
  const listed = [...textOf(created).matchAll(/Address: <code>([^<]+)<\/code>/g)].map((m) => m[1]);
  groupEvm = listed[1];
  check("...and lists Solana, Robinhood Chain and Elysium together", ["<b>Solana</b>", "<b>Robinhood Chain</b>", "<b>Elysium</b>"].every((n) => textOf(created).includes(n)), textOf(created));
  check("...with one EVM address for Robinhood Chain and Elysium", listed.length === 3 && /^0x[0-9a-fA-F]{40}$/.test(groupEvm ?? "") && listed[2] === groupEvm, listed.join(" "));
  check("...a copy button for it too", (created?.payload.reply_markup?.inline_keyboard ?? []).flat().some((b) => b.copy_text?.text === groupEvm));
  check("...says it made the EVM wallet once, not twice", textOf(created).split("Created a new wallet.").length - 1 === 2, textOf(created));
  check("...and the balances it couldn't read show as unavailable, three times", textOf(created).split("Balance: unavailable right now").length - 1 === 3, textOf(created));
  const again = await expectReply("/groupwallet again shows the same wallet", U.owner, A, "/groupwallet", "Group Launch Wallet", { timeout: 25_000 });
  check("...without making a new one", addressIn(again) === groupSol && !textOf(again).includes("Created a new wallet."), textOf(again));
  const balance = await expectReply("a plain member can check the group's balance", U.member, A, "/groupbalance", "Group Launch Wallet", { timeout: 25_000 });
  check("...of the same wallet, unavailable while the RPC is down", addressIn(balance) === groupSol && textOf(balance).includes("unavailable"), textOf(balance));

  const evm = await expectReply("/rhgroupwallet shows the EVM wallet /groupwallet made", U.owner, A, "/rhgroupwallet", "Robinhood Group Wallet", { timeout: 25_000 });
  check("...the same address, not a new one", addressIn(evm) === groupEvm && !textOf(evm).includes("Created a new wallet."), textOf(evm));
  const evmBalance = await expectReply("a plain member can check it with /rhgroupbalance", U.member, A, "/rhgroupbalance", "Robinhood Group Wallet", { timeout: 25_000 });
  check("...the same address", addressIn(evmBalance) === groupEvm, textOf(evmBalance));
  const ely = await expectReply("/elygroupwallet shows the same EVM wallet for Elysium", U.admin, A, "/elygroupwallet", "Elysium Group Wallet", { timeout: 25_000 });
  check("...the same address", addressIn(ely) === groupEvm, textOf(ely));
  check("...and a balance it couldn't read is shown without the RPC's internals", !/URL:|Request body|Version: viem|127\.0\.0\.1:9(?!\d)/.test(textOf(ely)), textOf(ely).split("Balance:")[1]);

  const operator = await expectReply("the configured admin can make a wallet for a group they aren't in", U.operator, B, "/groupwallet", "Created a new wallet.", { timeout: 25_000 });
  portalByGroup.set(B, portalWallets.at(-1));
  check("...for that group", Boolean(addressIn(operator)) && addressIn(operator) !== groupSol);
  const anon = await expectReply("an anonymous admin of the group sees its wallet", GROUP_ANONYMOUS_BOT, A, "/groupwallet", "Group Launch Wallet", { senderChat: A, timeout: 25_000 });
  check("...the group's own", addressIn(anon) === groupSol);
  await expectReply("an admin makes an EVM wallet in a basic group", U.admin, BASIC, "/rhgroupwallet", "Created a new wallet.", { timeout: 25_000 });
});

await scenario("personal wallets", async () => {
  await expectReply("/mybalance before having a wallet says how to make one", U.member, U.member, "/mybalance", "No personal wallet yet");
  await expectReply("/rhmybalance before having one says how to make one", U.member, U.member, "/rhmybalance", "No Robinhood personal wallet yet");
  const created = await expectReply("/mywallet in a DM creates a personal Solana wallet", U.member, U.member, "/mywallet", "Created a new wallet.", { timeout: 25_000 });
  memberSol = addressIn(created);
  check("...a Solana address", /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(memberSol ?? ""), memberSol);
  const inGroup = await expectReply("/mywallet in a group shows the same wallet", U.member, A, "/mywallet", "Personal Launch Wallet", { timeout: 25_000 });
  check("...the same address, not a new one", addressIn(inGroup) === memberSol && !textOf(inGroup).includes("Created"), textOf(inGroup));
  const balance = await expectReply("/mybalance shows it, with the balance unavailable", U.member, U.member, "/mybalance", "Personal Launch Wallet", { timeout: 25_000 });
  check("...the same address", addressIn(balance) === memberSol && textOf(balance).includes("unavailable"), textOf(balance));
  const evm = await expectReply("/rhmywallet in a group creates a personal EVM wallet", U.member, A, "/rhmywallet", "Created a new wallet.", { timeout: 25_000 });
  memberEvm = addressIn(evm);
  const evmBalance = await expectReply("/rhmybalance shows it", U.member, U.member, "/rhmybalance", "Robinhood Personal Wallet", { timeout: 25_000 });
  check("...the same address", addressIn(evmBalance) === memberEvm, textOf(evmBalance));
  for (const [label, chatId] of [["a DM", U.member], ["a group", A]]) {
    const ely = await expectReply(`/elymywallet in ${label} shows the same EVM wallet`, U.member, chatId, "/elymywallet", "Elysium Personal Wallet", { timeout: 25_000 });
    check(`...the same address (${label})`, addressIn(ely) === memberEvm, textOf(ely));
    check(`...and a balance it couldn't read is shown without the RPC's internals (${label})`, !/URL:|Request body|Version: viem|127\.0\.0\.1:9(?!\d)/.test(textOf(ely)), textOf(ely).split("Balance:")[1]);
  }
  for (const command of ["/mywallet", "/mybalance", "/rhmywallet", "/rhmybalance", "/elymywallet", "/claimmyfees"]) {
    await refused(`an anonymous admin can't use ${command}`, GROUP_ANONYMOUS_BOT, A, command, policy.PERSONAL_NEEDS_ACCOUNT, { senderChat: A });
  }
  const locked = await expectReply("a wallet the bot can't decrypt is still shown", U.locked, U.locked, "/mywallet", "Personal Launch Wallet", { timeout: 25_000 });
  check("...with a warning not to deposit", textOf(locked).includes("Don't deposit here yet."), textOf(locked));
  await expectReply("the stranger makes a personal wallet", U.stranger, U.stranger, "/rhmywallet", "Created a new wallet.", { timeout: 25_000 });
});

// ======================================================================================== one-message ideas
let P, K, G, R, E1, E2, E3, EDEF, RJ, DMP, ESC, RB;
await scenario("ideas in one message, every launchpad", async () => {
  const pump = await submitIdea("a Pump.fun idea with every field", U.creator, A, "pumpfun", "Shot Pump", "SPUMP", {
    fields: { Website: "https://example.com/spump", Telegram: "https://t.me/spump", Twitter: "https://x.com/spump", DevBuySol: "0.02", Cashback: "on", FeeShares: "creator" }
  });
  P = pump.id;
  for (const [label, needle] of [["dev buy", "Dev Buy: <b>0.02 SOL</b>"], ["cashback", "Cashback: <b>Enabled</b>"], ["fee share", "Fee Share: <b>Creator 100%</b>"], ["status", "Status: <b>Pending Review</b>"]]) {
    check(`...its card shows the ${label}`, textOf(pump.call).includes(needle), textOf(pump.call));
  }
  check("...and Approve, Cashback, Fees and Reject buttons", [`approve:${P}`, `cashback_toggle:${P}`, `fees_menu:${P}`, `reject_prompt:${P}`].every((b) => buttonsOf(pump.call).includes(b)), buttonsOf(pump.call).join(" "));
  check("...and its links", linksOf(pump.call).length === 4, linksOf(pump.call).join(" "));

  const bonk = await submitIdea("a Bonk idea", U.creator, A, "bonk", "Shot Bonk", "SBONK");
  K = bonk.id;
  check("...its card says Bonk", textOf(bonk.call).includes("Launchpad: <b>Bonk</b>"), textOf(bonk.call));
  const bags = await submitIdea("a Bags idea", U.creator, A, "bags", "Shot Bags", "SBAGS");
  G = bags.id;
  check("...a Bags card has no cashback buttons", !buttonsOf(bags.call).some((b) => b.startsWith("cashback_toggle")), buttonsOf(bags.call).join(" "));
  const hood = await submitIdea("a Robinhood idea", U.creator, A, "robinhood", "Shot Hood", "SHOOD", { fields: { DevBuyEth: "0.005" } });
  R = hood.id;
  check("...its card shows the initial buy in ETH", textOf(hood.call).includes("Initial Buy: <b>0.005 ETH</b>"), textOf(hood.call));
  const ely = await submitIdea("an Elysium idea paired with HYPE, 0% rewards, a 0.2 HYPE buy", U.creator, A, "elysium", "Shot Ely", "SELY", {
    fields: { Pair: "HYPE", HolderRewards: "0%", DevBuyHype: "0.2" }
  });
  E1 = ely.id;
  for (const needle of ["Launchpad: <b>Elysium</b>", "Paired With: <b>HYPE</b>", "Holder Rewards: <b>0%</b>", "Initial Buy: <b>0.2 HYPE</b>"]) {
    check(`...its card shows ${needle.replace(/<\/?b>/g, "")}`, textOf(ely.call).includes(needle), textOf(ely.call));
  }

  const elyError = (fields) => ideaText("elysium", "Bad Ely", "BELY", { fields });
  await expectReply("Elysium: a pair that isn't HYPE, USDC or an address is refused", U.creator, A, elyError({ Pair: "dogecoin" }), "Pair must be HYPE, USDC or a token address.");
  await expectReply("Elysium: 2% holder rewards is refused", U.creator, A, elyError({ HolderRewards: "2%" }), "HolderRewards must be 0%, 1% or 3%.");
  await expectReply("Elysium: holder rewards that aren't a number are refused", U.creator, A, elyError({ HolderRewards: "lots" }), "HolderRewards must be 0%, 1% or 3%.");
  const notNumber = await expectReply("Elysium: a DevBuyHype that isn't a number is refused", U.creator, A, elyError({ DevBuyHype: "abc" }), "Could not process that");
  check("...with an error that names the field, not 'received nan'", !/\bnan\b/i.test(textOf(notNumber).split("<b>VoidLauncher</b>")[0]) && /dev ?buy/i.test(textOf(notNumber).split("<b>VoidLauncher</b>")[0]), textOf(notNumber).split("<b>VoidLauncher</b>")[0]);
  await expectReply("Elysium: a 100 HYPE initial buy is refused", U.creator, A, elyError({ DevBuyHype: "100" }), "Could not process that");
  await expectReply("an unknown launchpad is refused with the list of them", U.creator, A, ideaText("solana", "Bad Pad", "BPAD"), "/idea elysium");
  await expectReply("an idea missing its symbol and description is refused", U.creator, A, "/idea pumpfun\nName: Half An Idea", "Could not process that");
  await expectReply("a website that isn't http(s) is refused", U.creator, A, ideaText("pumpfun", "Ftp Site", "FTPS", { fields: { Website: "ftp://example.com" } }), "Links must start with https:// or http://.");
  await expectReply("an image that isn't a link is refused", U.creator, A, ideaText("pumpfun", "No Image", "NOIMG", { image: "my-logo.png" }), "Image must be a valid URL or Telegram upload.");
  await expectReply("a FeeShares value that isn't a split is refused when the idea is sent", U.admin, A, ideaText("pumpfun", "Bad Fees", "BFEES", { fields: { FeeShares: "half to my friend" } }), (t) => !t.includes("Proposal Submitted"));
  await expectReply("a Cashback value that isn't on/off is refused", U.creator, A, ideaText("pumpfun", "Bad Cash", "BCASH", { fields: { Cashback: "maybe" } }), "Invalid boolean value: maybe");
  const short = await expectReply("a one-letter name is refused", U.creator, A, ideaText("pumpfun", "X", "XSHORT"), "Could not process that");
  info(`a one-letter name is refused with: "${textOf(short).split("<b>VoidLauncher</b>")[0].replace(/<[^>]+>/g, "").trim()}"`);

  const dm = await submitIdea("an idea sent in a DM", U.member, U.member, "pumpfun", "Dm Pump", "DMPUMP");
  DMP = dm.id;
  await maybeFind(dm.call ? calls.indexOf(dm.call) : 0, (c) => inChat(U.member)(c) && textOf(c).includes("reviewed by the bot's operators"), 5_000).then((note) =>
    check("...gets the note on who reviews it", Boolean(note))
  );
  const escaped = await submitIdea("an idea whose name and description hold HTML", U.member, A, "pumpfun", "<i>Cat & Dog</i>", "CATDOG", {
    description: "Tags like <b> and & signs must show as text."
  });
  ESC = escaped.id;
  check("...shows them as text", textOf(escaped.call).includes("&lt;i&gt;Cat &amp; Dog&lt;/i&gt;") && textOf(escaped.call).includes("&lt;b&gt; and &amp; signs"), textOf(escaped.call));
  const stranger = await submitIdea("the stranger's idea in their own group", U.stranger, B, "robinhood", "Group B Hood", "BHOOD");
  RB = stranger.id;
});

// ======================================================================================== review and viewing
await scenario("/review and /proposal", async () => {
  const mark = sendText(U.admin, A, "/review");
  await waitFor(mark, inChat(A), "a /review reply");
  await sleep(2000);
  const shown = calls.slice(mark).filter(inChat(A)).flatMap((c) => [...textOf(c).matchAll(/(?<!&)#(\d+)/g)].map((m) => Number(m[1])));
  check("a group admin's /review shows the group's pending ideas", [P, K, G, R, E1, ESC].every((id) => shown.includes(id)), shown.join(","));
  check("...and not another group's or a DM's", ![RB, DMP].some((id) => shown.includes(id)), shown.join(","));
  await refused("a plain member can't /review", U.member, A, "/review", policy.ADMIN_ONLY);
  await refused("a stranger can't /review in a DM", U.stranger, U.stranger, "/review", policy.ADMIN_ONLY);
  const opMark = sendText(U.operator, U.operator, "/review");
  await waitFor(opMark, inChat(U.operator), "the configured admin's /review");
  await sleep(2500);
  const opShown = calls.slice(opMark).filter(inChat(U.operator)).flatMap((c) => [...textOf(c).matchAll(/(?<!&)#(\d+)/g)].map((m) => Number(m[1])));
  check("the configured admin's /review in a DM shows every group's", [P, RB, DMP].every((id) => opShown.includes(id)), opShown.join(","));

  await refused("/proposal with no id shows its usage", U.member, A, "/proposal", "Usage: /proposal <proposal_id>");
  await refused("/proposal with a word for an id shows its usage", U.member, A, "/proposal abc", "Usage: /proposal <proposal_id>");
  await refused("/proposal with an id that doesn't exist says so", U.member, A, "/proposal 999999", "Proposal #999999 not found.");
  const own = await expectReply("anyone in the idea's group can read it", U.member, A, `/proposal ${P}`, "Proposal Details");
  check("...with where its image is stored", textOf(own).includes("Image storage:</b> Public URL"), textOf(own));
  await refused("a stranger can't read it in their group", U.stranger, B, `/proposal ${P}`, policy.IDEA_PRIVATE);
  await refused("a stranger can't read it in a DM", U.stranger, U.stranger, `/proposal ${P}`, policy.IDEA_PRIVATE);
  await expectReply("its creator can read it in a DM", U.creator, U.creator, `/proposal ${P}`, "Proposal Details");
  await expectReply("the configured admin can read it anywhere", U.operator, B, `/proposal ${P}`, "Proposal Details");
});

// ======================================================================================== approving
await scenario("approving", async () => {
  await refused("/approve with no id shows its usage", U.admin, A, "/approve", "Usage: /approve <proposal_id>");
  await refused("/approve with a negative id shows its usage", U.admin, A, "/approve -5", "Usage: /approve <proposal_id>");
  await refused("/approve with an id that doesn't exist says so", U.admin, A, "/approve 999999", "Proposal #999999 not found.");
  await refused("a plain member can't /approve", U.member, A, `/approve ${P}`, policy.ADMIN_ONLY);
  await refused("a stranger can't /approve another group's idea", U.stranger, B, `/approve ${P}`, policy.IDEA_ELSEWHERE);
  await refusedButton("a plain member can't press Approve", U.member, A, `approve:${P}`, policy.ADMIN_ONLY);
  await refusedButton("a stranger can't press Approve on another group's idea", U.stranger, B, `approve:${P}`, policy.IDEA_ELSEWHERE);
  await refusedButton("Approve on an idea that doesn't exist says so", U.admin, A, "approve:999999", "Proposal not found.");

  const approved = await expectReply("a group admin approves a Pump.fun idea", U.admin, A, `/approve ${P}`, "Approved proposal", { timeout: 20_000 });
  check("...and is told its cashback, fee sharing and how to launch", ["Cashback: <b>On</b>", "Fee sharing: <b>Creator 100%</b>", `/launchgroup ${P}`].every((n) => textOf(approved).includes(n)), textOf(approved));
  await expectReply("/approve on an idea that's already approved says so, instead of approving it again", U.admin, A, `/approve ${P}`, (t) => t.includes(`#${P}`) && !t.includes("Approved proposal"), { timeout: 20_000 });

  for (const [label, id, from] of [["Bonk", K, U.admin], ["Bags", G, U.operator], ["Robinhood", R, U.owner], ["Elysium", E1, U.admin]]) {
    const { mark, text } = await expectAnswer(`Approve on the ${label} card answers at once`, from, A, `approve:${id}`, "Approving...");
    const card = await expectAfter(`...then posts the approved ${label} card`, mark, A, `Approved #${id}`, 20_000);
    const buttons = buttonsOf(card);
    // Live personal launches sign Pump.fun and EVM only, so Bonk and Bags cards don't offer Launch Me.
    if (label === "Bags" || label === "Bonk") check(`...a ${label} card offers Launch Group only`, buttons.includes(`launch_group:${id}`) && !buttons.includes(`launch_me:${id}`), buttons.join(" "));
    else check(`...with Launch Group and Launch Me`, buttons.includes(`launch_group:${id}`) && buttons.includes(`launch_me:${id}`), buttons.join(" "));
    check(`...and no Launch API for a group admin`, from === U.operator || !buttons.includes(`launch:${id}`), buttons.join(" ") + text);
  }
  await expectReply("approving the escaped-name idea works", U.admin, A, `/approve ${ESC}`, "Approved proposal", { timeout: 20_000 });
  await expectReply("the stranger approves their own group's idea", U.stranger, B, `/approve ${RB}`, "Approved proposal", { timeout: 20_000 });
  const dm = await expectReply("the configured admin approves an idea sent in a DM", U.operator, U.operator, `/approve ${DMP}`, "Approved proposal", { timeout: 20_000 });
  check("...and is pointed at /launch", textOf(dm).includes(`/launch ${DMP}`), textOf(dm));
  await refused("/approve on an idea that already launched says so", U.admin, A, `/approve ${LAUNCHED}`, `Proposal #${LAUNCHED} has already launched.`, { timeout: 20_000 });
  const { mark } = await expectAnswer("Approve on an idea that already launched answers", U.admin, A, `approve:${LAUNCHED}`, (t) => t.length > 0);
  const after = await maybeFind(mark, inChat(A), 10_000);
  check("...and doesn't post an 'Approved' card for it", !textOf(after).includes(`Approved #${LAUNCHED}`), after ? describe(after) : "nothing posted");
});

// ======================================================================================== more ideas, for launching
await scenario("more Elysium ideas", async () => {
  const usdc = await submitIdea("an Elysium idea paired with USDC, 1% rewards", U.creator, A, "elysium", "Ely Usdc", "EUSDC", { fields: { Pair: "USDC", HolderRewards: "1%" } });
  E2 = usdc.id;
  check("...its card shows USDC and 1%", textOf(usdc.call).includes("Paired With: <b>USDC</b>") && textOf(usdc.call).includes("Holder Rewards: <b>1%</b>"), textOf(usdc.call));
  const token = await submitIdea("an Elysium idea paired with a token address, 3% rewards", U.creator, A, "elysium", "Ely Token", "ETOKEN", { fields: { Pair: PAIR_TOKEN, HolderRewards: "3" } });
  E3 = token.id;
  check("...its card shows the address and 3%", textOf(token.call).includes(PAIR_TOKEN) && textOf(token.call).includes("Holder Rewards: <b>3%</b>"), textOf(token.call));
  const defaults = await submitIdea("an Elysium idea with no pair or rewards", U.creator, A, "elysium", "Ely Default", "EDEF");
  EDEF = defaults.id;
  check("...its card shows the defaults", textOf(defaults.call).includes("Paired With: <b>HYPE</b>") && textOf(defaults.call).includes("Holder Rewards: <b>default (1%)</b>"), textOf(defaults.call));
  RJ = (await submitIdea("an idea to reject", U.creator, A, "robinhood", "Reject Me", "REJME")).id;
  for (const id of [E2, E3]) await expectReply(`approving Elysium idea #${id}`, U.admin, A, `/approve ${id}`, "Approved proposal", { timeout: 20_000 });
});

// ======================================================================================== launching
await scenario("launching every launchpad (DRY_RUN)", async () => {
  await launchDry("Pump.fun from the group wallet", U.admin, A, `/launchgroup ${P}`, "group", P, "Shot Pump", [
    ["shows the dev buy", "Dev buy: <b>0.02 SOL</b>"],
    ["shows cashback and fee sharing", "Fee sharing: <b>Creator 100%</b>"],
    ["shows the wallet minimum", "Required wallet minimum"]
  ]);
  await launchDry("Pump.fun from the creator's own wallet", U.creator, U.creator, `/launchme ${P}`, "personal", P, "Shot Pump", [["says Personal Wallet", "Mode: <b>Personal Wallet</b>"]]);
  await launchDry("Pump.fun through the bot's API wallet", U.operator, U.operator, `/launch ${P}`, "api", P, "Shot Pump", [["says API", "Mode: <b>API</b>"]]);
  await launchDry("Bonk from the group wallet", U.admin, A, `/launchgroup ${K}`, "group", K, "Shot Bonk", [["says Bonk", "Launchpad: <b>bonk</b>"]]);
  await launchDry("Bags from the group wallet", U.admin, A, `/launchgroup ${G}`, "group", G, "Shot Bags");
  await launchDry("Robinhood from the group wallet", U.admin, A, `/launchgroup ${R}`, "group", R, "Shot Hood", [
    ["names Pons", "Robinhood Chain / Pons"],
    ["says the launch fee couldn't be read", "couldn't be read right now"],
    ["shows the initial buy", "Initial buy: <b>0.005 ETH</b>"]
  ]);
  await launchDry("Robinhood from the creator's own wallet", U.creator, A, `/launchme ${R}`, "personal", R, "Shot Hood");
  await launchDry("Elysium (HYPE, 0%) from the group wallet", U.admin, A, `/launchgroup ${E1}`, "group", E1, "Shot Ely", [
    ["names Elysium", "Elysium / Elysium Pairs"],
    ["shows the pair", "Paired with: <b>HYPE</b>"],
    ["shows 0% holder rewards", "Holder rewards: <b>0%</b>"],
    ["shows the initial buy", "Initial buy: <b>0.2 HYPE</b>"],
    ["says the chain couldn't be checked", "Couldn't check the launch yet"],
    ["doesn't leak the RPC's internals", (t) => !/URL:|Request body|Version: viem|127\.0\.0\.1:9(?!\d)/.test(t)]
  ]);
  await launchDry("Elysium (USDC, 1%) from the creator's own wallet", U.creator, U.creator, `/launchme ${E2}`, "personal", E2, "Ely Usdc", [
    ["shows USDC", "Paired with: <b>USDC</b>"],
    ["shows 1%", "Holder rewards: <b>1%</b>"]
  ]);
  await launchDry("Elysium (token address, 3%) from the group wallet", U.owner, A, `/launchgroup ${E3}`, "group", E3, "Ely Token", [
    ["shows the paired token", PAIR_TOKEN],
    ["shows 3%", "Holder rewards: <b>3%</b>"]
  ]);
  await launchDry("the HTML-named idea", U.admin, A, `/launchgroup ${ESC}`, "group", ESC, "&lt;i&gt;Cat &amp; Dog&lt;/i&gt;");
  await launchDry("the stranger's own group's idea", U.stranger, B, `/launchgroup ${RB}`, "group", RB, "Group B Hood");

  // Launches that can never happen live: DRY_RUN reports them as fine.
  for (const [label, from, chatId, command] of [
    ["Launch Me on a Bonk idea (live personal launches are Pump.fun/EVM only)", U.creator, A, `/launchme ${K}`],
    ["Launch Me on a Bags idea (live personal launches are Pump.fun/EVM only)", U.creator, A, `/launchme ${G}`],
    ["an API launch of a Bags idea (live API launches refuse Bags)", U.operator, U.operator, `/launch ${G}`],
    ["an API launch of a Robinhood idea (live API launches refuse EVM)", U.operator, U.operator, `/launch ${R}`],
    ["an API launch of an Elysium idea (live API launches refuse EVM)", U.operator, U.operator, `/launch ${E1}`]
  ]) {
    await expectReply(`${label} is refused up front, not offered a spend card`, from, chatId, command, (t) => !t.includes("Confirm Launch Spend"), { timeout: 20_000 });
  }
  const apiEly = calls.filter((c) => inChat(U.operator)(c) && textOf(c).includes(`Confirm Launch Spend #${E1}`)).at(-1);
  if (apiEly) check("the spend card for an API launch of an Elysium idea doesn't call it a Personal Wallet launch", !textOf(apiEly).includes("Personal Wallet"), textOf(apiEly));

  const pendingCard = await expectReply("/launchgroup on an idea still pending review is refused up front", U.admin, A, `/launchgroup ${EDEF}`, (t) => !t.includes("Confirm Launch Spend"), { timeout: 20_000 });
  if (pendingCard && textOf(pendingCard).includes("Confirm Launch Spend")) {
    await refusedButton("...its Confirm then says it must be approved first", U.admin, A, `confirm_launch:group:${EDEF}`, `Proposal #${EDEF} must be approved first.`, { messageId: pendingCard.result.message_id });
  }
  await expectReply("/launchgroup on an idea that already launched is refused up front", U.admin, A, `/launchgroup ${LAUNCHED}`, (t) => !t.includes("Confirm Launch Spend"), { timeout: 20_000 });
  await refusedButton("Confirm on an idea that already launched says so", U.admin, A, `confirm_launch:group:${LAUNCHED}`, `Proposal #${LAUNCHED} is launched.`);

  await refused("/launch with an id that doesn't exist says so", U.operator, U.operator, "/launch 999999", "Proposal #999999 not found.");
  await refused("/launchgroup with no id shows its usage", U.admin, A, "/launchgroup", "Usage: /launchgroup <proposal_id>");
  await refused("/launchme with no id shows its usage", U.creator, U.creator, "/launchme", "Usage: /launchme <proposal_id>");
  await refused("/launchme with an id that doesn't exist says so", U.creator, U.creator, "/launchme 999999", "Proposal #999999 not found.");
  await refused("a group admin can't /launch from the bot's wallet", U.admin, A, `/launch ${P}`, policy.API_LAUNCH_REFUSED);
  await refused("a plain member can't /launchgroup", U.member, A, `/launchgroup ${P}`, policy.ADMIN_ONLY);
  await refused("a plain member can't /launchme someone else's idea", U.member, A, `/launchme ${P}`, policy.PERSONAL_LAUNCH_REFUSED);
  await refused("the stranger can't /launchgroup another group's idea", U.stranger, B, `/launchgroup ${P}`, policy.IDEA_ELSEWHERE);

  // The launch buttons on approved cards.
  await expectAnswer("Launch Group on a card: a group admin is asked to confirm", U.admin, A, `launch_group:${P}`, "Confirm spend first.");
  await expectAnswer("Launch Me on a card: the creator is asked to confirm", U.creator, A, `launch_me:${P}`, "Confirm spend first.");
  await expectAnswer("Launch API on a card: the configured admin is asked to confirm", U.operator, A, `launch:${P}`, "Confirm spend first.");
  await refusedButton("Launch Group: a plain member is refused", U.member, A, `launch_group:${P}`, policy.ADMIN_ONLY);
  await refusedButton("Launch Group: a stranger is refused", U.stranger, B, `launch_group:${P}`, policy.IDEA_ELSEWHERE);
  await refusedButton("Launch Group: not from a DM", U.operator, U.operator, `launch_group:${P}`, policy.GROUP_LAUNCH_OUTSIDE_GROUP);
  await refusedButton("Launch Me: someone else is refused", U.member, A, `launch_me:${P}`, policy.PERSONAL_LAUNCH_REFUSED);
  await refusedButton("Launch API: a group admin is refused", U.admin, A, `launch:${P}`, policy.API_LAUNCH_REFUSED);
  await refusedButton("Launch Group on an idea that doesn't exist", U.admin, A, "launch_group:999999", "Proposal not found.");
  await refusedButton("Confirm: a plain member is refused", U.member, A, `confirm_launch:group:${P}`, policy.ADMIN_ONLY);
  await refusedButton("Confirm: a stranger is refused", U.stranger, B, `confirm_launch:personal:${P}`, policy.PERSONAL_LAUNCH_REFUSED);
  await refusedButton("Confirm sent without its spend card is refused", U.admin, A, `confirm_launch:group:${P}`, "That button isn't on this message.", { forged: true });

  const card = await expectReply("a spend card to cancel", U.creator, U.creator, `/launchme ${P}`, "Confirm Launch Spend", { timeout: 20_000 });
  await refusedButton("Cancel: a stranger can't cancel it", U.stranger, B, `cancel_launch:${P}`, "Only the idea's creator and its group's admins can cancel this.");
  await refusedButton("Cancel sent without its spend card is refused", U.creator, U.creator, `cancel_launch:${P}`, "That button isn't on this message.", { forged: true });
  const { mark } = await expectAnswer("Cancel: the creator cancels their spend card", U.creator, U.creator, `cancel_launch:${P}`, "Cancelled.", { messageId: card?.result?.message_id });
  await expectAfter("...and is told so", mark, U.creator, `Launch #${P} cancelled.`);
  check("...and the card's buttons go", Boolean(await maybeFind(mark, (c) => c.method === "editMessageReplyMarkup" && c.payload.message_id === card?.result?.message_id, 5_000)));
  await expectAnswer("Cancel: a group admin can cancel a spend card in the group", U.admin, A, `cancel_launch:${P}`, "Cancelled.");
  await refusedButton("Cancel on an idea that doesn't exist", U.admin, A, "cancel_launch:999999", "Proposal not found.");
});

// ======================================================================================== fee settings
await scenario("Telegram rate limits, and launches that went through", async () => {
  const before = rateLimited.length;
  rateLimits.push({ match: /^<b>VoidLauncher<\/b>/, retryAfter: 1, times: 1 });
  await expectReply("a reply Telegram rate-limits is sent again once Telegram allows", U.member, A, "/help", "VoidLauncher", { timeout: 15_000 });
  check("...after Telegram refused it once", rateLimited.length === before + 1, `${rateLimited.length - before} refused`);

  rateLimits.push({ match: /Would launch Shot Pump/, retryAfter: 1, times: 1 });
  const mark = calls.length;
  await launchDry("a launch whose result Telegram rate-limits", U.admin, A, `/launchgroup ${P}`, "group", P, "Shot Pump");
  check("...the result is sent again, and the launch ran once", runsSince(mark, P) === 1, `${runsSince(mark, P)} runs`);

  // A wait longer than the bot will sit out: the result can't be delivered. The launch has still gone through, so the
  // job must not be queued again, which on a live launch would launch a second coin and spend again.
  rateLimits.push({ match: /Would launch Shot Pump/, retryAfter: 120, times: 1 });
  const card = await expectReply("a launch whose result Telegram won't take: the spend card", U.admin, A, `/launchgroup ${P}`, "Confirm Launch Spend", { timeout: 25_000 });
  const lost = calls.length;
  tap(U.admin, A, `confirm_launch:group:${P}`, { messageId: card?.result?.message_id });
  await maybeFind(lost, (c) => c.method === "sendMessage" && textOf(c).includes(`dry launch job #`) && textOf(c).includes(`for #${P}.`), 20_000);
  await sleep(12_000);
  check("...the launch ran once and was not queued again", runsSince(lost, P) === 1, `${runsSince(lost, P)} runs`);
  check("...and no 'failed, will retry' notice for a launch that went through", !calls.slice(lost).some((c) => inChat(A)(c) && textOf(c).includes("failed and will retry")));
});

await scenario("cashback and fee sharing", async () => {
  const settings = await expectReply("/feesettings shows an idea's settings to its group", U.member, A, `/feesettings ${P}`, `Fee Settings #${P}`);
  check("...and when it says to use the buttons below, there are buttons", !textOf(settings).includes("Use the buttons below") || buttonsOf(settings).length > 0, "no buttons on the message");
  await expectReply("/feesettings: the idea's creator, in a DM", U.creator, U.creator, `/feesettings ${P}`, `Fee Settings #${P}`);
  await refused("/feesettings with no id shows its usage", U.member, A, "/feesettings", "Usage: /feesettings <proposal_id>");
  await refused("/feesettings with an id that doesn't exist says so", U.member, A, "/feesettings 999999", "Proposal #999999 not found.");
  await refused("/feesettings: a stranger can't read another group's", U.stranger, B, `/feesettings ${P}`, policy.IDEA_PRIVATE);

  await refused("/cashback with no arguments shows its usage", U.admin, A, "/cashback", "Usage: /cashback <proposal_id> on|off");
  await refused("/cashback without on/off shows its usage", U.admin, A, `/cashback ${P}`, "Usage: /cashback <proposal_id> on|off");
  await refused("/cashback on an id that doesn't exist says so", U.admin, A, "/cashback 999999 on", "Proposal #999999 not found.");
  await refused("/cashback on a Robinhood idea says it's Pump.fun only", U.admin, A, `/cashback ${R} on`, "Cashback only applies to Pump.fun proposals.");
  await expectReply("/cashback with a value that isn't on/off says to use on or off", U.admin, A, `/cashback ${P} maybe`, "Use on or off.");
  await refused("the creator can't change cashback after approval", U.creator, A, `/cashback ${P} off`, "Only the idea's creator (until it's approved, from a DM or its group) and its group's admins can edit this.");
  const off = await expectReply("a group admin turns cashback off", U.admin, A, `/cashback ${P} off`, "Cashback: <b>Off</b>");
  check("...and the settings show it", textOf(off).includes(`Fee Settings #${P}`));

  await refused("/setfees with no arguments shows its usage", U.admin, A, "/setfees", "Usage: /setfees <proposal_id> none|creator|wallet:percent,wallet:percent");
  await refused("/setfees on a Bonk idea says it's Pump.fun only", U.admin, A, `/setfees ${K} creator`, "Fee sharing only applies to Pump.fun proposals.");
  await expectReply("/setfees with shares that don't add up says so", U.admin, A, `/setfees ${P} ${FEE_WALLET}:60,creator:50`, "This adds up to 110%");
  await expectReply("/setfees with a share that isn't a number says so", U.admin, A, `/setfees ${P} creator:lots`, "wallet:percent pairs");
  await expectReply("/setfees with a wallet that isn't one says so", U.admin, A, `/setfees ${P} NotAWallet:100`, "real Solana wallet addresses");
  const split = await expectReply("a group admin sets a 50/50 split", U.admin, A, `/setfees ${P} ${FEE_WALLET}:50,creator:50`, `Fee Settings #${P}`);
  check("...and the settings show it", textOf(split).includes(`${FEE_WALLET.slice(0, 4)}...${FEE_WALLET.slice(-4)}</code> 50% / Creator 50%`), textOf(split));
  await expectReply("...and back to none", U.admin, A, `/setfees ${P} none`, "Fee Share: <b>None</b>");

  const { mark } = await expectAnswer("Cashback button: a group admin toggles it", U.admin, A, `cashback_toggle:${P}`, /Cashback (enabled|disabled)\./);
  await expectAfter("...and the new settings are posted", mark, A, `Fee Settings #${P}`);
  await refusedButton("Cashback button: a plain member can't", U.member, A, `cashback_toggle:${P}`, "Only the idea's creator (until it's approved, from a DM or its group) and its group's admins can edit this.");
  const menu = await expectAnswer("Fees button: a group admin opens the menu", U.admin, A, `fees_menu:${P}`, "Fee settings.");
  const menuCard = await expectAfter("...which comes with its buttons", menu.mark, A, `Fee Settings #${P}`);
  check("...Cashback, None, Creator 100% and Custom Split", [`cashback_toggle:${P}`, `fees_set:${P}:none`, `fees_set:${P}:creator`, `fees_custom_prompt:${P}`].every((b) => buttonsOf(menuCard).includes(b)), buttonsOf(menuCard).join(" "));
  await refusedButton("Fees button: a stranger can't open it", U.stranger, B, `fees_menu:${P}`, "Only the idea's creator (until it's approved, from a DM or its group) and its group's admins can edit this.");
  const creator = await expectAnswer("Creator 100%: a group admin sets it", U.admin, A, `fees_set:${P}:creator`, "Fee settings updated.");
  await expectAfter("...and the settings show it", creator.mark, A, "Fee Share: <b>Creator 100%</b>");
  await expectAnswer("No Fee Sharing: a group admin sets it", U.admin, A, `fees_set:${P}:none`, "Fee settings updated.");
  await expectAnswer("a fee split button with a bad split is refused with the reason", U.admin, A, `fees_set:${P}:NotAWallet`, "wallet:percent pairs");
  await refusedButton("a fee button: a plain member can't", U.member, A, `fees_set:${P}:creator`, "Only the idea's creator (until it's approved, from a DM or its group) and its group's admins can edit this.");
  const custom = await expectAnswer("Custom Split: a group admin is shown how", U.admin, A, `fees_custom_prompt:${P}`, "Send custom split.");
  await expectAfter("...with the /setfees example", custom.mark, A, `/setfees ${P} WALLET1:50,WALLET2:50`);
  await refusedButton("Custom Split: a plain member can't", U.member, A, `fees_custom_prompt:${P}`, "Only the idea's creator (until it's approved, from a DM or its group) and its group's admins can edit this.");
  await refusedButton("a fee button on an idea that doesn't exist", U.admin, A, "fees_menu:999999", "Proposal not found.");

  // The creator, before approval, from their DM: the group hears about it.
  const notice = sendText(U.creator, U.creator, `/setfees ${EDEF} creator`);
  await expectAfter("the creator can't set Pump.fun fee sharing on an Elysium idea", notice, U.creator, "Fee sharing only applies to Pump.fun proposals.");
  const fromDm = sendText(U.member, U.member, `/cashback ${ESC} on`);
  await expectAfter("an admin-approved idea's creator can't change its cashback from a DM", fromDm, U.member, "Only the idea's creator");
});

// ======================================================================================== the wizard
let PWIZ, KWIZ, PWIZ2, RWIZ, EWIZ, EDM, EOWN, OPW;
await scenario("the wizard: Pump.fun in a group, every step", async () => {
  const w = wizardFor(U.creator, A);
  await wizCommand("/idea opens the wizard at the launchpad step", w, "/idea", "Choose Launchpad");
  check("...offering all five launchpads and Cancel", ["pumpfun", "bonk", "bags", "robinhood", "elysium"].every((l) => buttonsOf(w.prompt?.call).includes(`wizard:launchpad:${l}`)) && buttonsOf(w.prompt?.call).includes("wizard:cancel"), buttonsOf(w.prompt?.call).join(" "));
  await refusedButton("someone else pressing a button on it is turned away", U.member, A, "wizard:launchpad:bonk", "No draft in progress. Start with /idea.", { messageId: w.prompt?.id });
  await wizPress("choosing Pump.fun asks for the name", w, "wizard:launchpad:pumpfun", "Selected pumpfun.", "Reply with the coin name");
  check("...as a reply the group can see is for this person", w.prompt?.call.payload.reply_markup?.force_reply === true);
  await expectSilence("a message that doesn't reply to the question is left alone", sendText(U.creator, A, "Wizard Pump"), A);
  await wizSay("a name, as a reply, asks for the ticker", w, "Wizard Pump", "Reply with the ticker");
  await wizSay("a one-letter ticker is refused", w, "x", "Ticker must be 2-10 letters or numbers.", { error: true });
  await wizSay("a ticker with $ is taken without it", w, "$wpump", "Reply with a short description");
  await wizSay("a too-short description is refused", w, "too short", "Description must be 10-500 characters.", { error: true });
  await wizSay("a description asks for the website", w, "A wizard-made Pump.fun coin for the commands run.", "website link");
  await wizSay("a website that isn't a link is refused", w, "not a url", "Send a valid website", { error: true });
  await wizSay("a website asks for the Telegram link", w, "https://example.com/wpump", "Telegram/community link");
  check("...offering this group's own link", buttonsOf(w.prompt?.call).includes("wizard:group_tg"));
  await wizPress("Use this group adds the group's public link", w, "wizard:group_tg", "Group link added.", "Twitter/X link");
  await wizCommand("/skip skips Twitter and asks for the image", w, "/skip", "Reply with an image URL or upload the image");
  await wizCommand("/skip on the image step says it's required", w, "/skip", "This step is required.", { error: true });
  await wizPhoto("a 200x200 photo is refused as too small", w, { fileId: "wpump-small", width: 200, height: 200 }, "Image rejected", { error: true });
  await wizPhoto("a 512x300 photo is refused as not square", w, { fileId: "wpump-wide", width: 512, height: 300 }, "must be square", { error: true });
  await wizPhoto("a photo over the size limit is refused", w, { fileId: "wpump-big", size: 150_000 }, "too large", { error: true });
  await expectSilence("a photo that doesn't reply to the question is left alone", sendPhoto(U.creator, A, { fileId: "wpump-loose" }), A);
  await wizPhoto("a 512x512 photo, as a reply, asks for the dev buy", w, { fileId: "wpump-logo" }, "Choose the initial buy amount");
  check("...offering 0.01, 0.05 and Custom", ["wizard:devbuy:0.01", "wizard:devbuy:0.05", "wizard:devbuy_custom"].every((b) => buttonsOf(w.prompt?.call).includes(b)), buttonsOf(w.prompt?.call).join(" "));
  await wizPress("Custom asks for an amount in SOL", w, "wizard:devbuy_custom", "Send custom amount.", "Send any positive SOL amount");
  await wizSay("a negative amount is refused", w, "-1", "Send a valid SOL amount", { error: true });
  await wizSay("0.03 SOL asks about cashback", w, "0.03", "Pump.fun cashback");
  await wizPress("Cashback On asks about fee sharing", w, "wizard:cashback:on", "Cashback enabled.", "creator-fee sharing");
  await wizPress("Custom Split asks for the recipient's wallet", w, "wizard:fees_custom", "Custom split.", "Send the wallet that should receive");
  await wizSay("a wallet that isn't one is refused", w, "notawallet", "Send a valid fee recipient wallet.", { error: true });
  await wizSay("a real wallet asks for its percent", w, FEE_WALLET, "Choose what percent");
  const percentPrompt = w.prompt;
  const { call: customPrompt } = await wizPress("Custom percent asks for a number", w, "wizard:fees_percent_custom", "Reply with percent.", "Reply with a custom percent from 1 to 99", { error: true });
  const viaPrompt = await wizSay("35, as a reply to that question, is taken", w, "35", "Custom CA (optional)", { replyTo: messageIdOf(customPrompt), timeout: 6_000 });
  if (!viaPrompt) await wizSay("...(35 as a reply to the earlier percent question instead)", w, "35", "Custom CA (optional)", { replyTo: percentPrompt?.id });
  check("...the custom CA step shows the prices", textOf(w.prompt?.call).includes("4 characters: <b>0.1 SOL</b>"), textOf(w.prompt?.call));
  await wizPress("Ends with… asks for the text", w, "wizard:customca:end", "CA will end with your text.", "should <b>end</b> with");
  await wizSay("text a CA can't hold is refused", w, "MOON", "A CA can't contain", { error: true });
  await wizSay("text that would take over the time limit to find is refused", w, "pepe2", "over the 60 min limit", { error: true });
  await wizSay("4-letter text is priced, and the preview shows", w, "pepe", "<b>Preview #0</b>");
  const preview = textOf(w.prompt?.call);
  for (const needle of ["Custom CA: <b>ends with pepe</b> (+0.1 SOL at launch)", "Cashback: <b>Enabled</b>", "Creator 65%", "35%", "Dev Buy: <b>0.03 SOL</b>"]) {
    check(`...the preview shows ${needle.replace(/<\/?b>/g, "")}`, preview.includes(needle), preview);
  }
  check("...with Submit and Cancel", ["wizard:submit", "wizard:cancel"].every((b) => buttonsOf(w.prompt?.call).includes(b)));
  await refusedButton("someone else pressing Submit is turned away", U.admin, A, "wizard:submit", "No draft in progress. Start with /idea.", { messageId: w.prompt?.id });
  const submitted = await wizPress("Submit turns the preview into the idea's card", w, "wizard:submit", "Submitted.", "Proposal Submitted");
  PWIZ = idOf(textOf(submitted.call));
  await expectAfter("...and says the custom CA is being made", submitted.answer ? calls.indexOf(submitted.answer) : 0, A, `Generating custom CA for #${PWIZ}`);
  await expectAnswer("an old wizard button after submitting says to start again", U.creator, A, "wizard:launchpad:pumpfun", "No draft in progress. Start with /idea.", { messageId: w.prompt?.id });
});

await scenario("the wizard: buttons left on answered questions do nothing", async () => {
  const STALE = "That question is already answered. Use the bot's latest message, or /cancel to start over.";
  const w = wizardFor(U.creator, A);
  const stale = (name, prompt, data) => refusedButton(name, U.creator, A, data, STALE, { messageId: prompt?.id });
  const goes = async (name, mark, prompt) =>
    check(name, Boolean(await maybeFind(mark, (c) => c.method === "deleteMessage" && Number(c.payload.message_id) === prompt?.id, 5_000)));

  await wizCommand("/idea", w, "/idea", "Choose Launchpad");
  const launchpad = w.prompt;
  let mark = calls.length;
  await wizPress("Pump.fun", w, "wizard:launchpad:pumpfun", "Selected pumpfun.", "coin name");
  await goes("...and the launchpad buttons go", mark, launchpad);
  await stale("an old launchpad button can't change the launchpad", launchpad, "wizard:launchpad:bonk");
  await wizSay("name", w, "Stale Pump", "ticker");
  await wizSay("ticker", w, "STALE", "short description");
  await wizSay("description", w, "A coin for pressing old wizard buttons.", "website link");

  // Two taps at once: the second must not skip the Telegram question too.
  mark = calls.length;
  tap(U.creator, A, "wizard:skip:website", { messageId: w.prompt?.id });
  tap(U.creator, A, "wizard:skip:website", { messageId: w.prompt?.id });
  await maybeFind(mark, (c) => isOut(c) && textOf(c).includes("Telegram/community link"), 8_000);
  await sleep(2_000);
  check("a double tap on Skip skips one question", !calls.slice(mark).some((c) => isOut(c) && textOf(c).includes("Twitter/X link")));
  await wizPress("Skip Telegram", w, "wizard:skip:telegram", "Skipped.", "Twitter/X link");
  await stale("an old Skip can't skip a later question", w.prompt, "wizard:skip:website");
  await wizPress("Skip Twitter", w, "wizard:skip:twitter", "Skipped.", "image");
  await wizSay("image link", w, IMAGE_URL, "Choose the initial buy amount");
  const devBuy = w.prompt;
  const { call: amount } = await wizPress("Custom dev buy", w, "wizard:devbuy_custom", "Send custom amount.", "Send any positive SOL amount", { error: true });
  await wizSay("0.03", w, "0.03", "Pump.fun cashback", { replyTo: messageIdOf(amount) });
  await stale("an old dev buy button can't skip cashback", devBuy, "wizard:devbuy:0.05");
  await wizPress("Cashback Off", w, "wizard:cashback:off", "Cashback disabled.", "creator-fee sharing");

  const fees = w.prompt;
  mark = calls.length;
  await wizPress("Custom Split", w, "wizard:fees_custom", "Custom split.", "Send the wallet that should receive");
  await goes("...and the fee-sharing buttons go", mark, fees);
  mark = calls.length;
  for (const button of ["fees:none", "fees:creator", "fees_custom"]) await stale(`the old ${button} button can't skip the wallet`, fees, `wizard:${button}`);
  await sleep(1_000);
  check("...and nothing more was asked", !calls.slice(mark).some((c) => inChat(A)(c) && isOut(c)), calls.slice(mark).map(describe).join(" | "));
  await wizSay("the wallet is still what's being asked for", w, FEE_WALLET, "Choose what percent");
  await stale("an old fee button can't skip the percent", fees, "wizard:fees:none");
  await wizPress("20%", w, "wizard:fees_percent:20", "Recipient gets 20%.", "Custom CA (optional)");
  await wizPress("Normal CA", w, "wizard:customca:none", "Normal CA.", "<b>Preview #0</b>");
  const preview = textOf(w.prompt?.call);
  check("...the preview has the answers given, not the old buttons'", preview.includes("Creator 80%") && preview.includes("Dev Buy: <b>0.03 SOL</b>"), preview);
  await wizPress("Cancel", w, "wizard:cancel", "Cancelled.", "Draft cancelled.");
});

await scenario("the wizard: Bonk in a DM, shortcut start, custom CA refused then skipped", async () => {
  const w = wizardFor(U.member, U.member);
  await wizCommand("/idea bonk <name> <ticker> starts at the description", w, "/idea bonk Wizard Bonk WBONK", "Reply with a short description");
  await wizSay("a description asks for the website", w, "A wizard-made Bonk coin for the commands run.", "website link");
  await wizPress("Skip skips the website", w, "wizard:skip:website", "Skipped.", "Telegram/community link");
  await wizPress("Skip skips Telegram", w, "wizard:skip:telegram", "Skipped.", "Twitter/X link");
  await wizPress("Skip skips Twitter", w, "wizard:skip:twitter", "Skipped.", "Reply with an image URL");
  await wizSay("an image that isn't a link is refused", w, "not a link", "Send a valid image link", { error: true });
  await wizSay("an image link asks for the dev buy", w, IMAGE_URL, "Choose the initial buy amount");
  await wizPress("0.05 asks about a custom CA (Bonk has them)", w, "wizard:devbuy:0.05", "Dev buy set.", "Custom CA (optional)");
  await wizPress("Starts with… asks for the text", w, "wizard:customca:start", "CA will start with your text.", "should <b>start</b> with");
  await wizSay("text starting with 1 is refused", w, "1abc", "A CA can't start with 1.", { error: true });
  await wizSay("a slow start like 'zzzz' is refused", w, "zzzz", "Very few CAs start with", { error: true });
  await wizCommand("/skip keeps a normal CA and shows the preview", w, "/skip", "<b>Preview #0</b>");
  check("...without a custom CA", !textOf(w.prompt?.call).includes("Custom CA"), textOf(w.prompt?.call));
  const submitted = await wizPress("Submit", w, "wizard:submit", "Submitted.", "Proposal Submitted");
  KWIZ = idOf(textOf(submitted.call));
  await expectAfter("...and the DM note follows", calls.indexOf(submitted.call), U.member, "reviewed by the bot's operators");
});

await scenario("the wizard: Pump.fun in a DM, a photo, fee split by button", async () => {
  const w = wizardFor(U.member, U.member);
  await wizCommand("/idea pumpfun <name> <ticker>", w, "/idea pumpfun Wizard Two WTWO", "Reply with a short description");
  await wizSay("description", w, "A second wizard-made Pump.fun coin.", "website link");
  await wizCommand("/skip website", w, "/skip", "Telegram/community link");
  await wizCommand("/skip Telegram", w, "/skip", "Twitter/X link");
  await wizCommand("/skip Twitter", w, "/skip", "Reply with an image URL");
  await wizPhoto("a photo in a DM needs no reply", w, { fileId: "wtwo-logo", width: 1024, height: 1024 }, "Choose the initial buy amount");
  await wizCommand("/skip the dev buy (default)", w, "/skip", "Pump.fun cashback");
  await wizPress("Cashback Off", w, "wizard:cashback:off", "Cashback disabled.", "creator-fee sharing");
  await wizPress("Custom Split", w, "wizard:fees_custom", "Custom split.", "Send the wallet");
  await wizSay("the recipient wallet", w, FEE_WALLET, "Choose what percent");
  await wizPress("20%", w, "wizard:fees_percent:20", "Recipient gets 20%.", "Custom CA (optional)");
  await wizPress("Normal CA", w, "wizard:customca:none", "Normal CA.", "<b>Preview #0</b>");
  check("...the preview shows the default dev buy and the 20/80 split", textOf(w.prompt?.call).includes("Dev Buy: <b>default SOL</b>") && textOf(w.prompt?.call).includes("Creator 80%"), textOf(w.prompt?.call));
  const submitted = await wizPress("Submit", w, "wizard:submit", "Submitted.", "Proposal Submitted");
  PWIZ2 = idOf(textOf(submitted.call));
});

await scenario("the wizard: the configured admin's and a group admin's Pump.fun drafts", async () => {
  const op = wizardFor(U.operator, U.operator);
  await wizCommand("the configured admin starts one", op, "/idea pumpfun Op Wizard OPW", "Reply with a short description");
  await wizSay("description", op, "The configured admin's wizard idea.", "website link");
  for (const step of ["website", "Telegram", "Twitter"]) await wizCommand(`/skip ${step}`, op, "/skip", /Telegram|Twitter|image/);
  await wizSay("image link", op, IMAGE_URL, "Choose the initial buy amount");
  await wizPress("0.01", op, "wizard:devbuy:0.01", "Dev buy set.", "Pump.fun cashback");
  await wizPress("Cashback On", op, "wizard:cashback:on", "Cashback enabled.", "creator-fee sharing");
  await wizPress("Creator 100%", op, "wizard:fees:creator", "Fee setting saved.", "Custom CA (optional)");
  await wizPress("Normal CA", op, "wizard:customca:none", "Normal CA.", "Fee Share: <b>Creator 100%</b>");
  const submitted = await wizPress("Submit", op, "wizard:submit", "Submitted.", "Proposal Submitted");
  OPW = idOf(textOf(submitted.call));

  const admin = wizardFor(U.admin, U.admin);
  await wizCommand("a group admin starts one in a DM", admin, "/idea pumpfun Admin Wizard ADW", "Reply with a short description");
  await wizSay("description", admin, "A draft that gets cancelled at the preview.", "website link");
  for (const step of ["website", "Telegram", "Twitter"]) await wizCommand(`/skip ${step}`, admin, "/skip", /Telegram|Twitter|image/);
  await wizSay("image link", admin, IMAGE_URL, "Choose the initial buy amount");
  await wizPress("0.05", admin, "wizard:devbuy:0.05", "Dev buy set.", "Pump.fun cashback");
  await wizPress("Cashback Off", admin, "wizard:cashback:off", "Cashback disabled.", "creator-fee sharing");
  await wizPress("No Fee Sharing", admin, "wizard:fees:none", "Fee setting saved.", "Custom CA (optional)");
  await wizPress("Normal CA", admin, "wizard:customca:none", "Normal CA.", "Fee Share: <b>None</b>");
  await wizPress("Cancel on the preview drops the draft", admin, "wizard:cancel", "Cancelled.", "Draft cancelled.");
});

await scenario("the wizard: Bags in a DM, cancelled", async () => {
  const w = wizardFor(U.stranger, U.stranger);
  await wizCommand("/idea", w, "/idea", "Choose Launchpad");
  await wizPress("Bags asks for the name", w, "wizard:launchpad:bags", "Selected bags.", "Reply with the coin name");
  await wizSay("a one-letter name is refused", w, "B", "Name must be 2-32 characters.", { error: true });
  await wizSay("name", w, "Wizard Bags", "Reply with the ticker");
  await wizSay("ticker", w, "WBAGS", "Reply with a short description");
  await wizSay("description", w, "A Bags draft that never gets submitted.", "website link");
  await wizPress("Skip website", w, "wizard:skip:website", "Skipped.", "Telegram");
  await wizPress("Skip Telegram", w, "wizard:skip:telegram", "Skipped.", "Twitter");
  await wizPress("Skip Twitter", w, "wizard:skip:twitter", "Skipped.", "image");
  await wizPhoto("photo", w, { fileId: "wbags-logo", width: 600, height: 600 }, "Choose the initial buy amount");
  await wizPress("0.01 goes straight to the preview (no custom CA for Bags)", w, "wizard:devbuy:0.01", "Dev buy set.", "<b>Preview #0</b>");
  await wizPress("Cancel", w, "wizard:cancel", "Cancelled.", "Draft cancelled.");
  await refused("/skip with no draft says so", U.stranger, U.stranger, "/skip", "No draft in progress. Start with /idea.");
  await expectSilence("plain text with no draft is left alone", sendText(U.stranger, U.stranger, "hello?"), U.stranger);
  await expectSilence("a photo with no draft is left alone", sendPhoto(U.stranger, U.stranger, { fileId: "loose-photo" }), U.stranger);
});

await scenario("the wizard: Robinhood in the stranger's group", async () => {
  const w = wizardFor(U.stranger, B);
  await wizCommand("/idea robinhood <name> <ticker>", w, "/idea robinhood Wizard Hood WHOOD", "Reply with a short description");
  await wizSay("description", w, "A wizard-made Robinhood coin in group B.", "website link");
  await wizCommand("/skip website", w, "/skip", "Telegram/community link");
  await expectAnswer("Use this group in a group without a public link says so", U.stranger, B, "wizard:group_tg", "This group has no public @username.", { messageId: w.prompt?.id });
  await wizCommand("/skip Telegram", w, "/skip", "Twitter");
  await wizCommand("/skip Twitter", w, "/skip", "image");
  await wizSay("image link, as a reply", w, IMAGE_URL, "Choose the initial buy amount");
  if (buttonsOf(w.prompt?.call).includes("wizard:devbuy:0")) {
    await wizPress("None (no initial buy) goes to the preview", w, "wizard:devbuy:0", "Dev buy set.", "Initial Buy: <b>0 ETH</b>");
  } else {
    await wizPress("0.01 (ETH) goes to the preview", w, "wizard:devbuy:0.01", "Dev buy set.", "Initial Buy: <b>0.01 ETH</b>");
  }
  const submitted = await wizPress("Submit", w, "wizard:submit", "Submitted.", "Proposal Submitted");
  RWIZ = idOf(textOf(submitted.call));
});

await scenario("the wizard: Elysium in a group, every Elysium button", async () => {
  const w = wizardFor(U.member, A);
  await wizCommand("/idea", w, "/idea", "Choose Launchpad");
  await wizPress("Elysium asks for the name", w, "wizard:launchpad:elysium", "Selected elysium.", "Reply with the coin name");
  await wizSay("name", w, "Wizard Ely", "ticker");
  await wizSay("ticker", w, "WELY", "description");
  await wizSay("description", w, "A wizard-made Elysium coin with a custom pair.", "website link");
  await wizPress("Skip website", w, "wizard:skip:website", "Skipped.", "Telegram");
  await wizPress("Skip Telegram", w, "wizard:skip:telegram", "Skipped.", "Twitter");
  await wizPress("Skip Twitter", w, "wizard:skip:twitter", "Skipped.", "image");
  await wizPhoto("photo, as a reply", w, { fileId: "wely-logo" }, "Choose the initial buy amount");
  check("...the dev buy buttons are in HYPE", ["wizard:devbuy:0.1", "wizard:devbuy:0.5"].every((b) => buttonsOf(w.prompt?.call).includes(b)) && textOf({ payload: { text: JSON.stringify(w.prompt?.call.payload.reply_markup) } }).includes("HYPE"));
  const chatter = sendText(U.member, A, "gm everyone");
  const consumed = await maybeFind(chatter, inChat(A), 3_000);
  info(`in a group, at the dev buy step, a plain message that isn't a reply ("gm everyone") gets: ${consumed ? `"${oneLine(textOf(consumed), 100)}"` : "no answer"}`);
  await wizPress("0.5 HYPE asks what to pair with", w, "wizard:devbuy:0.5", "Dev buy set.", "What should this coin be paired with?");
  check("...offering HYPE, USDC and Other token", ["wizard:pair:HYPE", "wizard:pair:USDC", "wizard:pair_custom"].every((b) => buttonsOf(w.prompt?.call).includes(b)), buttonsOf(w.prompt?.call).join(" "));
  await wizPress("Other token asks for its address", w, "wizard:pair_custom", "Send the token address.", "Reply with the token address on Elysium");
  await wizSay("something that isn't an address is refused", w, "garbage", "Send HYPE, USDC or a token address (0x...).", { error: true });
  await wizSay("a token address asks about holder rewards", w, PAIR_TOKEN, "What share of every buy and sell goes to holders?");
  check("...offering 0%, 1% and 3%", ["wizard:rewards:0", "wizard:rewards:100", "wizard:rewards:300"].every((b) => buttonsOf(w.prompt?.call).includes(b)), buttonsOf(w.prompt?.call).join(" "));
  await wizSay("2% as text is refused", w, "2%", "Holder rewards must be 0%, 1% or 3%.", { error: true });
  await wizPress("3% shows the preview", w, "wizard:rewards:300", "Holder rewards 3%.", "<b>Preview #0</b>");
  for (const needle of [`Paired With: <b>${PAIR_TOKEN}</b>`, "Holder Rewards: <b>3%</b>", "Initial Buy: <b>0.5 HYPE</b>"]) {
    check(`...the preview shows ${needle.replace(/<\/?b>/g, "")}`, textOf(w.prompt?.call).includes(needle), textOf(w.prompt?.call));
  }
  const submitted = await wizPress("Submit", w, "wizard:submit", "Submitted.", "Proposal Submitted");
  EWIZ = idOf(textOf(submitted.call));
});

await scenario("the wizard: Elysium in a DM, typed answers", async () => {
  const w = wizardFor(U.creator, U.creator);
  await wizCommand("/idea elysium <name> <ticker>", w, "/idea elysium Wizard Dm WDM", "Reply with a short description");
  await wizSay("description", w, "An Elysium coin typed out in a DM.", "website link");
  await wizCommand("/skip website", w, "/skip", "Telegram/community link");
  const offered = buttonsOf(w.prompt?.call).includes("wizard:group_tg");
  const pressed = offered ? await expectAnswer("Use this group, in a DM", U.creator, U.creator, "wizard:group_tg", (t) => t.length > 0, { messageId: w.prompt?.id }) : undefined;
  check("in a DM, 'Use this group' doesn't put the user's own profile in as the community link", !offered || pressed?.text !== "Group link added.", pressed ? `offered in a DM; pressing it answered "${pressed.text}"` : "");
  if (pressed?.text === "Group link added.") {
    const edit = await nextOut(pressed.mark, U.creator);
    w.prompt = promptOf(edit);
  } else {
    await wizCommand("/skip Telegram", w, "/skip", "Twitter");
  }
  await wizCommand("/skip Twitter", w, "/skip", "image");
  await wizSay("image link", w, IMAGE_URL, "Choose the initial buy amount");
  await wizPress("Custom asks for an amount in HYPE", w, "wizard:devbuy_custom", "Send custom amount.", "HYPE amount");
  await wizSay("0.25", w, "0.25", "What should this coin be paired with?");
  await wizSay("'usdc' typed", w, "usdc", "What share of every buy and sell");
  await wizSay("'1%' typed", w, "1%", "<b>Preview #0</b>");
  for (const needle of ["Paired With: <b>USDC</b>", "Holder Rewards: <b>1%</b>", "Initial Buy: <b>0.25 HYPE</b>"]) {
    check(`...the preview shows ${needle.replace(/<\/?b>/g, "")}`, textOf(w.prompt?.call).includes(needle), textOf(w.prompt?.call));
  }
  const submitted = await wizPress("Submit", w, "wizard:submit", "Submitted.", "Proposal Submitted");
  EDM = idOf(textOf(submitted.call));
});

await scenario("the wizard: Elysium in a DM with HYPE and 0% by button", async () => {
  const w = wizardFor(U.owner, U.owner);
  await wizCommand("/idea", w, "/idea", "Choose Launchpad");
  await wizPress("Elysium", w, "wizard:launchpad:elysium", "Selected elysium.", "coin name");
  await wizSay("name", w, "Wizard Own", "ticker");
  await wizSay("ticker", w, "WOWN", "description");
  await wizSay("description", w, "An Elysium coin whose uploaded image is gone.", "website link");
  for (const step of ["website", "Telegram", "Twitter"]) await wizCommand(`/skip ${step}`, w, "/skip", /Telegram|Twitter|image/);
  await wizPhoto("photo", w, { fileId: "gone-own-logo" }, "Choose the initial buy amount");
  await wizCommand("/skip the dev buy", w, "/skip", "What should this coin be paired with?");
  await wizCommand("/skip on the pair step says it's required", w, "/skip", "This step is required.", { error: true });
  await wizPress("HYPE", w, "wizard:pair:HYPE", "Paired with HYPE.", "What share of every buy and sell");
  await wizPress("0%", w, "wizard:rewards:0", "Holder rewards 0%.", "<b>Preview #0</b>");
  check("...the preview shows HYPE, 0% and the default buy", ["Paired With: <b>HYPE</b>", "Holder Rewards: <b>0%</b>", "Initial Buy: <b>default HYPE</b>"].every((n) => textOf(w.prompt?.call).includes(n)), textOf(w.prompt?.call));
  const submitted = await wizPress("Submit", w, "wizard:submit", "Submitted.", "Proposal Submitted");
  EOWN = idOf(textOf(submitted.call));
});

await scenario("the wizard: /cancel, and a ticker from the shortcut that isn't valid", async () => {
  const w = wizardFor(U.owner, A);
  await wizCommand("/idea in the group", w, "/idea", "Choose Launchpad");
  const launchpadPrompt = w.prompt;
  await wizPress("Robinhood", w, "wizard:launchpad:robinhood", "Selected robinhood.", "coin name");
  await refused("/cancel drops the draft", U.owner, A, "/cancel", "Draft cancelled.");
  await expectSilence("a reply to the old question is then left alone", sendText(U.owner, A, "Too Late", { replyTo: w.prompt?.id }), A);
  await refusedButton("the old launchpad button says to start again", U.owner, A, "wizard:launchpad:bonk", "No draft in progress. Start with /idea.", { messageId: launchpadPrompt?.id });

  const bad = wizardFor(U.stranger, U.stranger);
  await wizCommand("/idea robinhood Bad Ticker X-Y: the ticker is checked up front", bad, "/idea robinhood Bad Ticker X-Y", "Ticker must be 2-10 letters or numbers");
  if (textOf(bad.prompt?.call).includes("Reply with a short description")) {
    await wizSay("description", bad, "A draft whose ticker came from the shortcut.", "website link");
    for (const step of ["website", "Telegram", "Twitter"]) await wizCommand(`/skip ${step}`, bad, "/skip", /Telegram|Twitter|image/);
    await wizSay("image link", bad, IMAGE_URL, "Choose the initial buy amount");
    const { answer, call } = await wizPress("...at the preview the draft can still be fixed or explains itself", bad, "wizard:devbuy:0.01", "Dev buy set.", (t) => !t.includes("Something went wrong"), { error: true });
    info(`a shortcut ticker "X-Y" ends at the preview with answer "${answer?.payload.text ?? "none"}"${answer?.failed ? ` [REFUSED: ${answer.error}]` : ""} and message "${oneLine(textOf(call), 160)}"`);
    await refused("/cancel gets out of it", U.stranger, U.stranger, "/cancel", "Draft cancelled.");
  }
});

// ======================================================================================== approving wizard ideas
await scenario("approving wizard ideas, with uploaded images", async () => {
  const { mark } = await expectAnswer("Approve on a wizard idea with an uploaded photo", U.admin, A, `approve:${PWIZ}`, "Approving...");
  const card = await expectAfter("...fetches the photo from Telegram and approves it", mark, A, `Approved #${PWIZ}`, 20_000);
  check("...the card shows the custom CA", textOf(card).includes("Custom CA: <b>ends with pepe</b>"), textOf(card));
  await expectReply("/imagetest on it reads the upload", U.admin, A, `/imagetest ${PWIZ}`, "Image fetch OK", { timeout: 20_000 });
  const details = await expectReply("/proposal on it says the image is a Telegram upload", U.member, A, `/proposal ${PWIZ}`, "Proposal Details");
  check("...Telegram upload", textOf(details).includes("Image storage:</b> Telegram upload"), textOf(details));
  await expectReply("/approve on the group's Elysium wizard idea", U.admin, A, `/approve ${EWIZ}`, "Approved proposal", { timeout: 20_000 });
  await expectReply("the stranger approves their wizard idea", U.stranger, B, `/approve ${RWIZ}`, "Approved proposal", { timeout: 20_000 });
  await expectReply("the configured admin approves a DM wizard idea (Elysium, USDC)", U.operator, U.operator, `/approve ${EDM}`, "Approved proposal", { timeout: 20_000 });
  await expectReply("an uploaded image Telegram no longer has fails approval, and says why", U.operator, U.operator, `/approve ${EOWN}`, "Could not download image", { timeout: 25_000 });
  await launchDry("a group launch of an idea whose custom CA isn't ready yet", U.admin, A, `/launchgroup ${PWIZ}`, "group", PWIZ, "Wizard Pump", [
    ["shows the custom CA and its state", "Custom CA: <b>end with pepe</b> (still being generated)"],
    ["shows its fee", "Custom CA fee: <b>0.1 SOL</b>"]
  ]);
  await launchDry("the Elysium wizard idea, from its creator's wallet in the group", U.member, A, `/launchme ${EWIZ}`, "personal", EWIZ, "Wizard Ely", [["shows the 3% rewards", "Holder rewards: <b>3%</b>"]]);
});

// ======================================================================================== rejecting
await scenario("rejecting", async () => {
  await refused("/reject with no arguments shows its usage", U.admin, A, "/reject", "Usage: /reject <proposal_id> <reason>");
  await refused("/reject without a reason shows its usage", U.admin, A, `/reject ${RJ}`, "Usage: /reject <proposal_id> <reason>");
  await refused("/reject with a word for an id shows its usage", U.admin, A, "/reject abc spam", "Usage: /reject <proposal_id> <reason>");
  await refused("/reject on an id that doesn't exist says so", U.admin, A, "/reject 999999 spam", "Proposal #999999 not found.");
  await refused("a plain member can't /reject", U.member, A, `/reject ${RJ} spam`, policy.ADMIN_ONLY);
  await refused("a group admin can't reject an idea sent in a DM", U.admin, A, `/reject ${KWIZ} spam`, policy.IDEA_ELSEWHERE);
  await expectReply("the configured admin rejects an idea sent in a DM, from their DM", U.operator, U.operator, `/reject ${KWIZ} not this week`, `Rejected proposal #${KWIZ}`);
  await refused("an idea that already launched can't be rejected", U.admin, A, `/reject ${LAUNCHED} too late`, `Proposal #${LAUNCHED} is launched, so it can't be rejected.`);
  await refusedButton("Reject button: a plain member can't", U.member, A, `reject_prompt:${RJ}`, policy.ADMIN_ONLY);
  await refusedButton("Reject button: a stranger can't on another group's idea", U.stranger, B, `reject_prompt:${RJ}`, policy.IDEA_ELSEWHERE);
  await refusedButton("Reject button on an idea that doesn't exist", U.admin, A, "reject_prompt:999999", "Proposal not found.");
  const { mark } = await expectAnswer("Reject button: a group admin is asked for a reason", U.admin, A, `reject_prompt:${RJ}`, "Send rejection reason.");
  const prompt = await expectAfter("...as a question to reply to", mark, A, `Reject #${RJ}`);
  await expectSilence("a message that doesn't reply to it is left alone", sendText(U.admin, A, "not the reason"), A);
  await expectReply("a one-letter reason is refused", U.admin, A, "x", "Rejection reason must be 2-300 characters.", { replyTo: messageIdOf(prompt) });
  const rejected = await expectReply("a reason with HTML in it rejects the idea", U.admin, A, "<b>bad</b> & reasons", `Rejected #${RJ}`, { replyTo: messageIdOf(prompt) });
  check("...and shows the reason as text", textOf(rejected).includes("&lt;b&gt;bad&lt;/b&gt; &amp; reasons"), textOf(rejected));
  await refusedButton("Reject button on a rejected idea says so", U.admin, A, `reject_prompt:${RJ}`, "Proposal is rejected.");
  await refused("/reject twice says it's already rejected", U.admin, A, `/reject ${RJ} again`, `Proposal #${RJ} is already rejected.`);
  await expectReply("/approve on a rejected idea says so", U.admin, A, `/approve ${RJ}`, (t) => t.startsWith(`Proposal #${RJ} was rejected`), { timeout: 20_000 });
  await refusedButton("Confirm on a rejected idea says so", U.admin, A, `confirm_launch:group:${RJ}`, `Proposal #${RJ} is rejected.`);
  const approveTap = await expectAnswer("Approve on a rejected idea's old card answers", U.admin, A, `approve:${RJ}`, (t) => t.length > 0);
  const after = await maybeFind(approveTap.mark, inChat(A), 10_000);
  check("...and doesn't post an 'Approved' card for a rejected idea", !textOf(after).includes(`Approved #${RJ}`), after ? describe(after) : "nothing posted");
  const viaCommand = await expectReply("/reject by command works too", U.stranger, B, `/reject ${RWIZ} changed my mind`, `Rejected proposal #${RWIZ}`);
  check("...with the reason", textOf(viaCommand).includes("changed my mind"));
});

// ======================================================================================== fee claims
await scenario("creator fees", async () => {
  await refused("a plain member can't /claimfees", U.member, A, "/claimfees", policy.ADMIN_ONLY);
  const mark = sendText(U.admin, A, "/claimfees");
  await expectAfter("a group admin's /claimfees says it's checking", mark, A, "Checking creator fees");
  const card = await expectAfter("...then shows the group's wallets, saying the chains couldn't be checked", mark, A, "Creator fees for this group", 45_000);
  check("...one line per chain (Solana, Robinhood Chain, Elysium)", ["Solana", "Robinhood Chain", "Elysium"].every((c) => textOf(card).includes(`<b>${c}</b>`)), textOf(card));
  check("...and no Claim button when nothing could be read", buttonsOf(card).length === 0, buttonsOf(card).join(" "));
  const mine = sendText(U.member, U.member, "/claimmyfees");
  await expectAfter("/claimmyfees shows a member's own wallets", mine, U.member, "Your creator fees", 45_000);
  const none = sendText(U.operator, U.operator, "/claimmyfees");
  await expectAfter("/claimmyfees for someone with no wallets says so", none, U.operator, "You don't have any launch wallets yet.", 45_000);

  const claim = await expectAnswer("Claim fees: a group admin (dry run)", U.admin, A, `claim_fees:group:${A}`, "Dry run: nothing claimed.");
  await expectAfter("...and says nothing was claimed", claim.mark, A, "Dry run is on, so no fees were claimed.");
  await refusedButton("Claim fees: a plain member can't", U.member, A, `claim_fees:group:${A}`, policy.ADMIN_ONLY);
  await refusedButton("Claim fees: a stranger can't claim group A's from their own group", U.stranger, B, `claim_fees:group:${A}`, policy.ADMIN_ONLY);
  await expectAnswer("Claim fees: a member claims their own (dry run)", U.member, U.member, `claim_fees:user:${U.member}`, "Dry run: nothing claimed.");
  await refusedButton("Claim fees: nobody claims someone else's", U.stranger, U.stranger, `claim_fees:user:${U.member}`, "Only the wallet's owner can claim these fees.");
  await refusedButton("Claim fees sent without the fee card is refused", U.admin, A, `claim_fees:group:${A}`, "That button isn't on this message.", { forged: true });
  const cancel = await expectAnswer("Cancel on the fee card: a group admin", U.admin, A, `claim_fees_cancel:group:${A}`, "Cancelled.");
  await expectAfter("...and the card says so", cancel.mark, A, "Fee claim cancelled.");
  await refusedButton("Cancel on the fee card: a plain member can't", U.member, A, `claim_fees_cancel:group:${A}`, "Only whoever can claim these fees can cancel.");
});

// ======================================================================================== operator and admin tools
await scenario("operator and admin tools", async () => {
  await refused("/launchcheck: a plain member can't", U.member, A, "/launchcheck", policy.ADMIN_ONLY);
  await refused("/launchcheck: nobody but a configured admin in a DM", U.stranger, U.stranger, "/launchcheck", policy.ADMIN_ONLY);
  const group = await expectReply("/launchcheck: a group admin sees the group's readiness", U.admin, A, "/launchcheck", "Launch Readiness", { timeout: 25_000 });
  check("...with both group wallets and Elysium on", textOf(group).includes(groupSol) && textOf(group).includes(groupEvm) && textOf(group).includes("Elysium launchpad: <b>on</b>"), textOf(group));
  const operator = await expectReply("/launchcheck: the configured admin sees the credentials", U.operator, U.operator, "/launchcheck", "Pump.fun SDK signer: <b>MISSING</b>");
  check("...and the custom CA prices", textOf(operator).includes("4 chars 0.1 SOL"), textOf(operator));

  await refused("/status: a group admin can't", U.admin, A, "/status", policy.CONFIGURED_ADMIN_ONLY);
  const status = await expectReply("/status: the configured admin", U.operator, U.operator, "/status", "Bot Status");
  check("...lists the dry-run launch jobs", textOf(status).includes("Recent Launch Jobs") && /Job \d+ #\d+ group: <b>success<\/b>/.test(textOf(status)), textOf(status));
  await refused("/vanityclean: a group admin can't", U.admin, A, "/vanityclean", policy.CONFIGURED_ADMIN_ONLY);
  await refused("/vanityclean: the configured admin, with no suffix set", U.operator, U.operator, "/vanityclean", "No PUMP_MINT_SUFFIX configured.");

  await refused("/imagetest: a plain member can't", U.member, A, `/imagetest ${P}`, "Admin command only.");
  await refused("/imagetest with no id shows its usage", U.admin, A, "/imagetest", "Usage: /imagetest <proposal_id>");
  await refused("/imagetest with an id that doesn't exist", U.admin, A, "/imagetest 999999", "Proposal #999999 not found.");
  await expectReply("/imagetest: a group admin on the group's idea", U.admin, A, `/imagetest ${P}`, "Image fetch OK", { timeout: 20_000 });
  await expectReply("/imagetest: the configured admin, in a DM", U.operator, U.operator, `/imagetest ${DMP}`, "Image fetch OK", { timeout: 20_000 });

  await refused("/txcheck: a plain member can't", U.member, A, "/txcheck abc", "Admin command only.");
  await refused("/txcheck with no signature shows its usage", U.admin, A, "/txcheck", "Usage: /txcheck <signature> [mint_or_ca]");
  await expectReply("/txcheck while the RPC is down says so", U.admin, A, "/txcheck 5abc", "Could not process that", { timeout: 25_000 });
  await expectReply("/txcheck with a CA, from the configured admin's DM", U.operator, U.operator, `/txcheck <b>sig</b> ${FEE_WALLET}`, "Could not process that", { timeout: 25_000 });

  await refused("/localprobe: a group admin can't", U.admin, A, `/localprobe ${P}`, policy.CONFIGURED_ADMIN_ONLY);
  await refused("/localprobe with no id shows its usage", U.operator, U.operator, "/localprobe", "Usage: /localprobe <proposal_id> [group|me] [amount_sol]");
  await refused("/localprobe with a zero amount", U.operator, U.operator, `/localprobe ${P} me 0`, "Amount must be a positive SOL number, like 0.0001.");
  await refused("/localprobe with an amount that isn't a number", U.operator, U.operator, `/localprobe ${P} me abc`, "Amount must be a positive SOL number, like 0.0001.");
  await refused("/localprobe with an id that doesn't exist", U.operator, U.operator, "/localprobe 999999", "Proposal #999999 not found.");
  await expectReply("/localprobe in group A uses the group's launch wallet", U.operator, A, `/localprobe ${P}`, (t) => !t.includes("Wallet not found"), { timeout: 25_000 });
  await expectReply("the configured admin makes a personal wallet", U.operator, U.operator, "/mywallet", "Personal Launch Wallet", { timeout: 25_000 });
  const own = await expectReply("/localprobe me with no Pinata key says what's missing", U.operator, U.operator, `/localprobe ${P} me`, "PINATA_JWT", { timeout: 25_000 });
  info(`/localprobe with DRY_RUN on and no PINATA_JWT replies: "${oneLine(textOf(own), 160)}"`);

  await refused("/deletecheck: a plain member can't", U.member, A, "/deletecheck", "Admin command only.");
  const deleteA = await expectReply("/deletecheck: a group admin, where the bot may delete", U.admin, A, "/deletecheck", "<b>Delete Check</b>");
  check("...says it can", textOf(deleteA).includes("Delete permission: <b>yes</b>"), textOf(deleteA));
  const deleteB = await expectReply("/deletecheck: in a group where the bot is a plain member", U.stranger, B, "/deletecheck", "<b>Delete Check</b>");
  check("...says it can't, and how to fix it", textOf(deleteB).includes("Delete permission: <b>no</b>") && textOf(deleteB).includes("Enable admin permission"), textOf(deleteB));

  await refused("/migrategroup: a group admin can't", U.admin, A, "/migrategroup", policy.CONFIGURED_ADMIN_ONLY);
  await refused("/migrategroup: the configured admin, in a group", U.operator, A, "/migrategroup", "Use /migrategroup in a DM with the bot.");
  await expectReply("/migrategroup with ids that aren't group ids shows its usage", U.operator, U.operator, "/migrategroup abc def", "Usage: <code>/migrategroup");
  await expectReply("/migrategroup alone checks the basic groups that hold wallets", U.operator, U.operator, "/migrategroup", "Checked 1 basic groups that hold wallets", { timeout: 20_000 });
});

// ======================================================================================== a basic group becoming a supergroup
await scenario("a basic group becoming a supergroup", async () => {
  const before = await expectReply("the basic group's EVM wallet", U.member, BASIC, "/rhgroupbalance", "Robinhood Group Wallet", { timeout: 25_000 });
  push({ message: { message_id: ++nextMessageId, date: now(), chat: chat(BASIC), from: user(U.owner), migrate_to_chat_id: BASIC_UP } }, "Telegram: the basic group became a supergroup (migrate_to_chat_id)");
  push({ message: { message_id: ++nextMessageId, date: now(), chat: chat(BASIC_UP), from: user(U.owner), migrate_from_chat_id: BASIC } }, "Telegram: the supergroup's first message (migrate_from_chat_id)");
  await sleep(2000);
  const after = await expectReply("...follows it to its new chat id", U.member, BASIC_UP, "/rhgroupbalance", "Robinhood Group Wallet", { timeout: 25_000 });
  check("...the same wallet", Boolean(addressIn(before)) && addressIn(after) === addressIn(before), `${addressIn(before)} -> ${addressIn(after)}`);
  check("...and a clean move posts nothing in the group", !calls.some((c) => inChat(BASIC_UP)(c) && textOf(c).includes("Wallets from before")));
});

// ======================================================================================== exports
await scenario("exporting wallet keys", async () => {
  const keyShaped = (text) =>
    /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{85,90}(?![1-9A-HJ-NP-Za-km-z])/.test(text) || /0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/.test(text);
  for (const [command, from] of [["/exportmywallet", U.member], ["/exportgroupwallet", U.owner]]) {
    const reply = await refused(`${command} in a group is refused`, from, A, command, "Wallet export is only available in DM with the bot.");
    check(`...and sends no key there`, !keyShaped(textOf(reply)));
  }
  await refused("/exportmywallet with no wallets says how to make one", U.admin, U.admin, "/exportmywallet", "You don't have a personal wallet yet. Create one with /mywallet or /rhmywallet.");
  const mine = await expectReply("/exportmywallet in a DM", U.member, U.member, "/exportmywallet", "Your personal wallets");
  check("...sends the member's Solana and EVM keys (key-shaped strings present)", /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{85,90}(?![1-9A-HJ-NP-Za-km-z])/.test(textOf(mine)) && /0x[0-9a-fA-F]{64}/.test(textOf(mine)));
  check("...for the member's own addresses", textOf(mine).includes(memberSol) && textOf(mine).includes(memberEvm));
  const locked = await expectReply("/exportmywallet for a wallet the bot can't decrypt", U.locked, U.locked, "/exportmywallet", "Your personal wallets");
  check("...says so and sends no key", textOf(locked).includes("can't unlock this wallet's key") && !keyShaped(textOf(locked)));

  const picker = await expectReply("/exportgroupwallet: the group's owner gets a picker", U.owner, U.owner, "/exportgroupwallet", "Select a group wallet to export:");
  check("...listing the groups they own (A and the upgraded basic group), not B", buttonsOf(picker).includes(`export_group:${A}`) && buttonsOf(picker).includes(`export_group:${BASIC_UP}`) && !buttonsOf(picker).includes(`export_group:${B}`), buttonsOf(picker).join(" "));
  const { mark } = await expectAnswer("the owner presses group A", U.owner, U.owner, `export_group:${A}`, "Exporting...");
  const exported = await expectAfter("...and gets its wallets", mark, U.owner, `Group wallets for ${A}`);
  const portal = portalByGroup.get(A);
  check("...the Solana key is the one PumpPortal made for the group", Boolean(portal) && textOf(exported).includes(portal.privateKey));
  check("...plus the EVM key", /0x[0-9a-fA-F]{64}/.test(textOf(exported)) && textOf(exported).includes(groupEvm));
  check("...but not the PumpPortal API key (configured admins only)", Boolean(portal) && !textOf(exported).includes(portal.apiKey) && !textOf(exported).includes("PumpPortal API key"));
  await refused("/exportgroupwallet: a group admin who isn't the owner has nothing to export", U.admin, U.admin, "/exportgroupwallet", "There's no group wallet you can export. A group's owner can export its wallets here, as long as the bot is still in the group.");
  for (const [label, from] of [["a group admin", U.admin], ["a plain member", U.member], ["the configured admin", U.operator]]) {
    const reply = await refused(`/exportgroupwallet <A>: ${label} can't`, from, from, `/exportgroupwallet ${A}`, "Only the group's owner can export its wallets, and the bot has to be in the group to check that.");
    check("...and gets no key", !keyShaped(textOf(reply)));
  }
  await refused("/exportgroupwallet with an id that isn't a chat", U.owner, U.owner, "/exportgroupwallet notachat", "Only the group's owner can export its wallets, and the bot has to be in the group to check that.");
  const inGroup = await expectAnswer("the export button pressed in a group says DM only", U.owner, A, `export_group:${A}`, "DM only.");
  await expectSilence("...and sends nothing there", inGroup.mark, A, 1_500);
  const member = await expectAnswer("the export button pressed by a member, in their DM", U.member, U.member, `export_group:${A}`, "Exporting...");
  const memberReply = await expectAfter("...is refused", member.mark, U.member, "Only the group's owner can export");
  check("...with no key", !keyShaped(textOf(memberReply)));
  const other = await expectAnswer("the owner of A pressing group B's export", U.owner, U.owner, `export_group:${B}`, "Exporting...");
  await expectAfter("...is refused", other.mark, U.owner, "Only the group's owner can export");
  const strangerOwn = await expectReply("the stranger exports their own group's wallet by id", U.stranger, U.stranger, `/exportgroupwallet ${B}`, `Group wallets for ${B}`);
  check("...with its key", Boolean(portalByGroup.get(B)) && textOf(strangerOwn).includes(portalByGroup.get(B).privateKey));
  const upgraded = await expectReply("the owner exports the upgraded basic group's wallet by its old id", U.owner, U.owner, `/exportgroupwallet ${BASIC}`, `Group wallets for ${BASIC_UP}`);
  check("...which is its new id's EVM wallet", /0x[0-9a-fA-F]{64}/.test(textOf(upgraded)));
});

await scenario("the wizard: a name without a launchpad, and an image sent as a file", async () => {
  const w = wizardFor(U.stranger, U.stranger);
  await wizCommand("/idea with only a name and ticker asks for the launchpad", w, "/idea Void Cat VCAT", "Choose Launchpad");
  await wizPress("...and keeps the name and ticker", w, "wizard:launchpad:bags", "Selected bags.", "Reply with a short description");
  await wizSay("description", w, "A draft with its picture sent as a file.", "website link");
  await wizPress("Skip website", w, "wizard:skip:website", "Skipped.", "Telegram");
  await wizPress("Skip Telegram", w, "wizard:skip:telegram", "Skipped.", "Twitter");
  await wizPress("Skip Twitter", w, "wizard:skip:twitter", "Skipped.", "image");
  const file = async (name, fields, matcher, error) => {
    const document = { file_id: "wfile", file_unique_id: "wfile-u", file_size: 40_000, ...fields };
    const mark = calls.length;
    push({ message: message(w.from, w.chatId, { document }) }, `${who(w.from)}: a ${fields.mime_type} file`);
    const call = await nextOut(mark, w.chatId);
    judge(name, call, matcher);
    if (call && !error) w.prompt = promptOf(call);
  };
  await file("a PDF is refused", { mime_type: "application/pdf" }, "isn't a PNG, JPG, WebP or GIF", true);
  await file("an image file over the size limit is refused", { mime_type: "image/png", file_size: 9_000_000 }, "too large", true);
  await file("an image file is taken", { mime_type: "image/png" }, "Choose the initial buy amount");
  await wizSay("an amount that isn't plain is refused", w, "0x10", "Send a valid SOL amount", { error: true });
  await wizSay("0.02 goes to the preview, with the name from the command", w, "0.02", (t) => t.includes("Void Cat") && t.includes("VCAT"));
  await wizPress("Cancel", w, "wizard:cancel", "Cancelled.", "Draft cancelled.");
});

await scenario("/retryfees and pasted ideas", async () => {
  await refused("/retryfees with no id shows its usage", U.admin, A, "/retryfees", "Usage: /retryfees <proposal_id>");
  await refused("/retryfees on an idea that hasn't launched", U.admin, A, `/retryfees ${P}`, `Proposal #${P} hasn't launched, so there's nothing to set up yet.`);
  await refused("/retryfees on a Bonk idea", U.admin, A, `/retryfees ${K}`, "Fee sharing only applies to Pump.fun coins.");
  await expectReply("/retryfees from another group is refused", U.stranger, B, `/retryfees ${P}`, (t) => !t.includes("hasn't launched"));
  const pasted = "/idea pumpfun\nName: Paste Coin\nSymbol: PASTE\nDescription: A pasted coin for the commands run.";
  await expectReply("a pasted idea without an image is refused", U.member, A, pasted, "needs an image");
  await expectReply("a pasted idea with a misspelt field says which", U.member, A, `${pasted}\nWebiste: https://example.com\nImage: ${IMAGE_URL}`, "Webiste");
});

// ======================================================================================== buttons from nowhere
await scenario("buttons pressed by the wrong people or sent without their message", async () => {
  await refusedButton("a wizard button with no draft", U.member, A, "wizard:submit", "No draft in progress. Start with /idea.", { forged: true });
  await refusedButton("a wizard button with no draft, in a DM", U.member, U.member, "wizard:pair:HYPE", "No draft in progress. Start with /idea.");
  await expectAnswer("an export button with no wallets behind it, in a DM", U.member, U.member, "export_group:-1000000009999", "Exporting...");
  const unknown = tap(U.member, A, "no_such_button:1");
  const answer = await maybeFind(unknown.mark, answerTo(unknown.id), 5_000);
  info(`a button whose data no handler knows ("no_such_button:1") ${answer ? `is answered: "${answer.payload.text ?? ""}"` : "is never answered, so the client spins until it times out"}`);
  taps.pop(); // reported above, not by the audit
});

// ======================================================================================== one-message launches
await scenario("launching in one message", async () => {
  const launch = (from, chatId, caption, photo = {}) => sendPhoto(from, chatId, { fileId: "shot-logo", ...photo, caption });
  const card = async (name, mark, chatId, matcher = "READY") => {
    const call = await expectAfter(name, mark, chatId, matcher, 20_000);
    return { call, id: idOf(textOf(call)), messageId: call?.result?.message_id, buttons: buttonsOf(call) };
  };
  const row = async (id) => (await pglite.query("SELECT * FROM proposals WHERE id = $1", [id])).rows[0];

  await expectReply("/launch on its own explains itself", U.member, A, "/launch", "ONE-MESSAGE LAUNCH");
  await expectReply("a launch without a picture asks for one", U.member, A, "/launch Void Cat $VCAT", "Add the coin's picture");
  await expectAfter("an unclear ticker is refused", launch(U.member, A, "/launch Void Cat"), A, "Put the ticker after the name");
  await expectAfter("a picture that's too small is refused", launch(U.member, A, "/launch Void Cat $VCAT", { width: 100, height: 100 }), A, "too small");
  await expectAfter("a picture Telegram no longer has leaves no idea behind", launch(U.member, A, "/launch Gone Cat $GCAT", { fileId: "gone-logo" }), A, "Could not process that");
  check("...none at all", (await pglite.query("SELECT id FROM proposals WHERE name = 'Gone Cat'")).rows.length === 0, JSON.stringify((await pglite.query("SELECT id, name, image, status, chat_id FROM proposals WHERE name = 'Gone Cat'")).rows));
  await expectSilence("another bot's /launch is left alone", launch(U.member, A, "/launch@SomeOtherBot Void Cat $VCAT"), A, 1_500);
  await expectAfter("Bonk in a DM points at the group", launch(U.member, U.member, "/launch bonk Void Cat $VCAT"), U.member, "launch from a group's wallet");

  // A member, paying for it themself: no admin anywhere.
  const own = await card("a member's picture and caption become a card", launch(U.member, A, "/launch Void Cat $VCAT buy:0.02"), A);
  check("...with the coin's picture", own.call?.payload.photo === "shot-logo", own.call?.method);
  check("...waiting for approval, as far as the group's wallet goes", (await row(own.id))?.status === "pending" && own.buttons.includes(`approve:${own.id}`) && !own.buttons.includes(`launch_group:${own.id}`), own.buttons.join(" "));
  await refusedButton("another member can't launch it from their wallet", U.creator, A, `launch_me:${own.id}`, policy.PERSONAL_LAUNCH_REFUSED, { messageId: own.messageId });
  await refusedButton("nor can an admin skip its approval", U.operator, A, `launch_me:${own.id}`, `Proposal #${own.id} must be approved first.`, { messageId: own.messageId });
  await refusedButton("its creator can't use the group's wallet", U.member, A, `launch_group:${own.id}`, policy.ADMIN_ONLY, { messageId: own.messageId });
  await refusedButton("...nor confirm a group launch", U.member, A, `confirm_launch:group:${own.id}`, policy.ADMIN_ONLY);
  await refusedButton("...nor approve it", U.member, A, `approve:${own.id}`, policy.ADMIN_ONLY, { messageId: own.messageId });
  await refusedButton("an admin can't confirm a group launch nobody approved", U.admin, A, `confirm_launch:group:${own.id}`, `Proposal #${own.id} must be approved first.`);
  const toggled = await expectAnswer("cashback can be switched on the card", U.member, A, `cashback_toggle:${own.id}`, /^Cashback (en|dis)abled\.$/, { messageId: own.messageId });
  const edited = await maybeFind(toggled.mark, (c) => c.method === "editMessageCaption" && c.payload.message_id === own.messageId, 5_000);
  check("...which updates in place", Boolean(edited) && !edited.failed, edited?.error);

  const pressed = await expectAnswer("My Wallet goes straight to the spend card", U.member, A, `launch_me:${own.id}`, "Confirm spend first.", { messageId: own.messageId });
  const spend = await expectAfter("...which says whose wallet pays", pressed.mark, A, (t) => t.includes(`Confirm Launch Spend #${own.id}`) && t.includes("Paying wallet:") && t.includes("Dev buy: <b>0.02 SOL</b>"), 25_000);
  await refusedButton("nobody else can confirm it", U.admin, A, `confirm_launch:personal:${own.id}`, policy.PERSONAL_LAUNCH_REFUSED, { messageId: spend?.result?.message_id });
  const confirmed = await expectAnswer("its creator confirms, with no approval", U.member, A, `confirm_launch:personal:${own.id}`, /^Queued job #/, { messageId: spend?.result?.message_id });
  await expectAfter("the dry run reports what it would launch", confirmed.mark, A, "Would launch Void Cat", 30_000);
  const stages = calls.slice(confirmed.mark).filter((c) => c.method === "editMessageCaption" && c.payload.message_id === own.messageId).map((c) => textOf(c).match(/[▰▱]{4} {2}([A-Z ]+)/)?.[1]);
  check("the card went from queued to launching to done", stages.join(" > ") === "QUEUED > LAUNCHING > TEST RUN DONE", stages.join(" > "));
  const extra = calls.slice(confirmed.mark).filter((c) => c.method === "sendMessage" && inChat(A)(c) && /Launch queued|Running queued/.test(textOf(c)));
  check("...instead of a message for each step", extra.length === 0, extra.map(describe).join(" | "));

  // An admin approving it still opens the group's wallet.
  const approved = await expectAnswer("an admin approves it on the card", U.admin, A, `approve:${own.id}`, "Approving...", { messageId: own.messageId });
  const opened = await maybeFind(approved.mark, (c) => c.method === "editMessageCaption" && buttonsOf(c).includes(`launch_group:${own.id}`), 15_000);
  check("...and the card offers the group's wallet", Boolean(opened) && !opened.failed, opened?.error);

  // An admin's own message is its approval.
  const admins = await card("an admin's launch, as a reply to a picture with everything in it", sendReplyToPhoto(U.admin, A, "/launch bonk Admin Cat $ACAT\nA cat with admin rights.\nx.com/acat t.me/acat https://acat.xyz\nbuy: 0.05"), A);
  const stored = await row(admins.id);
  check("...is approved as it's sent", stored?.status === "approved" && Number(stored?.approved_by) === U.admin && admins.buttons.includes(`launch_group:${admins.id}`), admins.buttons.join(" "));
  check("...has all of it", stored?.launchpad === "bonk" && stored?.description === "A cat with admin rights." && stored?.twitter === "https://x.com/acat" && stored?.telegram === "https://t.me/acat" && stored?.website === "https://acat.xyz" && Number(stored?.dev_buy_sol) === 0.05, JSON.stringify(stored));
  check("...and doesn't offer a personal Bonk launch", !admins.buttons.includes(`launch_me:${admins.id}`), admins.buttons.join(" "));
  const hide = (from, to) => pglite.query("UPDATE wallets SET scope_id = $2 WHERE scope_id = $1", [from, to]);
  await hide(String(A), "hidden");
  await expectReply("a group with no wallet yet is told how to make one", U.admin, A, `/launchgroup ${admins.id}`, "Make one with /groupwallet");
  await expectReply("...and making it is all it takes", U.admin, A, "/groupwallet", "Address:");
  await launchDry("the admin's coin from the group wallet", U.admin, A, `/launchgroup ${admins.id}`, "group", admins.id, "Admin Cat", undefined, "QUEUED");
  await pglite.query("DELETE FROM wallets WHERE scope_id = $1", [String(A)]);
  await hide("hidden", String(A));

  // A rejection still stops a launch that needs no approval.
  const stoppedCard = await card("a stranger launches in a DM", launch(U.stranger, U.stranger, "/launch robinhood Dm Cat $DMCAT"), U.stranger);
  check("...with only their own wallet on offer", stoppedCard.buttons.includes(`launch_me:${stoppedCard.id}`) && !stoppedCard.buttons.some((b) => /^(approve|launch_group)/.test(b)), stoppedCard.buttons.join(" "));
  await expectReply("an operator rejects it", U.operator, U.operator, `/reject ${stoppedCard.id} not this one`, "Rejected proposal");
  await refusedButton("...and it can't be launched any more", U.stranger, U.stranger, `launch_me:${stoppedCard.id}`, `Proposal #${stoppedCard.id} was rejected.`, { messageId: stoppedCard.messageId });
  await refusedButton("...not even with an old Confirm", U.stranger, U.stranger, `confirm_launch:personal:${stoppedCard.id}`, `Proposal #${stoppedCard.id} is rejected.`);

  // Discard, and a picture sent as a file.
  const asFile = calls.length;
  push({ message: message(U.member, A, { document: { file_id: "file-logo", file_unique_id: "fl", file_size: 40_000, mime_type: "image/png" }, caption: "/launch Typo Cta $TYPO" }) }, "a one-message launch with its picture as a file");
  const typo = await maybeFind(asFile, (c) => c.method === "sendMessage" && inChat(A)(c) && textOf(c).includes("READY"), 20_000);
  check("a picture sent as a file gets a card without the picture", Boolean(typo) && !typo.failed, calls.slice(asFile).filter(inChat(A)).map(describe).join(" | "));
  const typoId = idOf(textOf(typo));
  calls.filter((c) => c.method === "sendPhoto" && c.failed && c.payload.photo === "file-logo").forEach((c) => (c.failed = false)); // refused on purpose
  await refusedButton("someone else can't discard it", U.creator, A, `launch_discard:${typoId}`, "Only its creator or an admin can discard this.", { messageId: typo?.result?.message_id });
  const discarded = await expectAnswer("its creator discards it", U.member, A, `launch_discard:${typoId}`, "Discarded.", { messageId: typo?.result?.message_id });
  await expectAfter("...and the card says so", discarded.mark, A, "DISCARDED");
  check("...and it's out of the review list", (await row(typoId))?.status === "rejected");

  // The same rule on an ordinary /idea.
  const plain = await submitIdea("a member's /idea", U.member, A, "pumpfun", "Plain Cat", "PLCAT");
  check("...offers Launch Me before approval", buttonsOf(plain.call).includes(`launch_me:${plain.id}`), buttonsOf(plain.call).join(" "));
  await launchDry("an /idea nobody approved, from its creator's wallet", U.member, A, `/launchme ${plain.id}`, "personal", plain.id, "Plain Cat", [["says who pays", "Paying wallet:"]]);
});

await stopBot(phase1.child);

// ======================================================================================== phase 2: Elysium and custom CAs off
const phase2 = await startBot({ ELYSIUM_FACTORY: "", ELYSIUM_ROUTER: "", CUSTOM_CA_FEES_SOL: "" }, "phase2");
console.log("\nbot restarted (Elysium off, custom CA off)");
await scenario("with Elysium and custom CAs turned off", async () => {
  const listed = (phase2.commands.payload.commands ?? []).map((c) => c.command);
  check("the command menu drops /customca", !listed.includes("customca"), listed.join(","));
  await refused("/customca says it's not available", U.member, U.member, "/customca", "Custom CAs are not available right now.");
  const w = wizardFor(U.admin, U.admin);
  await wizCommand("/idea", w, "/idea", "Choose Launchpad");
  check("...offers no Elysium button", !buttonsOf(w.prompt?.call).includes("wizard:launchpad:elysium"), buttonsOf(w.prompt?.call).join(" "));
  await refused("/cancel", U.admin, U.admin, "/cancel", "Draft cancelled.");
  await expectReply("an Elysium idea in one message is refused while Elysium is off", U.admin, A, ideaText("elysium", "Off Ely", "OFFELY"), (t) => !t.includes("Proposal Submitted"));
  await expectReply("the /idea elysium shortcut is refused while Elysium is off", U.admin, U.admin, "/idea elysium Off Shortcut OFFS", (t) => !t.includes("Reply with a short description"));
  await refused("/cancel with nothing to cancel says so", U.admin, U.admin, "/cancel", "No active draft to cancel.");
  const check2 = await expectReply("/launchcheck says Elysium is off", U.operator, U.operator, "/launchcheck", "Elysium launchpad: <b>off");
  check("...and no Elysium defaults line", !textOf(check2).includes("Elysium defaults"));
  const pumpWizard = wizardFor(U.creator, U.creator);
  await wizCommand("a Pump.fun draft", pumpWizard, "/idea pumpfun Off Custom OFFC", "description");
  await wizSay("description", pumpWizard, "No custom CA step when it's off.", "website");
  for (const step of ["website", "Telegram", "Twitter"]) await wizCommand(`/skip ${step}`, pumpWizard, "/skip", /Telegram|Twitter|image/);
  await wizSay("image", pumpWizard, IMAGE_URL, "initial buy");
  await wizPress("0.01", pumpWizard, "wizard:devbuy:0.01", "Dev buy set.", "cashback");
  await wizPress("Cashback Off", pumpWizard, "wizard:cashback:off", "Cashback disabled.", "fee sharing");
  await wizPress("No Fee Sharing goes straight to the preview", pumpWizard, "wizard:fees:none", "Fee setting saved.", "<b>Preview #0</b>");
  await wizPress("Cancel", pumpWizard, "wizard:cancel", "Cancelled.", "Draft cancelled.");
  await expectReply("an approved Elysium idea gets no spend card while Elysium is off, and is told why", U.admin, A, `/launchgroup ${E1}`, (t) => t.includes("Elysium launches are off") && !t.includes("Confirm Launch Spend"), { timeout: 25_000 });
});
await stopBot(phase2.child);

// ======================================================================================== the database afterwards
console.log("\n--- the database afterwards");
const one = async (sql, params) => (await pglite.query(sql, params)).rows[0];
const idea = (id) => one("SELECT * FROM proposals WHERE id = $1", [id]);
const pwiz = await idea(PWIZ);
check("the group wizard's Pump.fun idea has everything it was given",
  pwiz?.telegram === `https://t.me/${GROUP_A_USERNAME}` && pwiz?.image === "telegram:wpump-logo" && Number(pwiz?.dev_buy_sol) === 0.03 && pwiz?.pumpfun_cashback === true &&
    pwiz?.pumpfun_fee_shares === `${FEE_WALLET}:3500,creator:6500` && pwiz?.custom_ca_pattern === "pepe" && pwiz?.custom_ca_position === "end" && Number(pwiz?.custom_ca_fee_sol) === 0.1 && pwiz?.chat_id === String(A),
  JSON.stringify({ ...pwiz, description: undefined }));
const ewiz = await idea(EWIZ);
check("the group wizard's Elysium idea: token pair, 3%, 0.5 HYPE", ewiz?.pair_asset === PAIR_TOKEN && Number(ewiz?.holder_reward_bps) === 300 && Number(ewiz?.dev_buy_eth) === 0.5 && ewiz?.image === "telegram:wely-logo", JSON.stringify(ewiz));
const edm = await idea(EDM);
check("the DM wizard's Elysium idea: USDC, 1%, 0.25 HYPE", edm?.pair_asset === "USDC" && Number(edm?.holder_reward_bps) === 100 && Number(edm?.dev_buy_eth) === 0.25 && edm?.chat_id === String(U.creator), JSON.stringify(edm));
const eown = await idea(EOWN);
check("the HYPE/0% wizard idea: HYPE, 0, default buy, still pending (its image is gone)", eown?.pair_asset === "HYPE" && Number(eown?.holder_reward_bps) === 0 && eown?.dev_buy_eth === null && eown?.status === "pending", JSON.stringify(eown));
const kwiz = await idea(KWIZ);
check("the Bonk wizard idea: 0.05 SOL, no custom CA", Number(kwiz?.dev_buy_sol) === 0.05 && kwiz?.custom_ca_pattern === null, JSON.stringify(kwiz));
const pwiz2 = await idea(PWIZ2);
check("the DM Pump.fun wizard idea: 20/80 split, cashback off", pwiz2?.pumpfun_fee_shares === `${FEE_WALLET}:2000,creator:8000` && pwiz2?.pumpfun_cashback === false, JSON.stringify(pwiz2));
const opw = await idea(OPW);
check("the configured admin's wizard idea: Creator 100%, cashback on", opw?.pumpfun_fee_shares === "creator:10000" && opw?.pumpfun_cashback === true, JSON.stringify(opw));
const e1 = await idea(E1);
check("the one-message Elysium idea: HYPE, 0%, 0.2 HYPE", e1?.pair_asset === "HYPE" && Number(e1?.holder_reward_bps) === 0 && Number(e1?.dev_buy_eth) === 0.2, JSON.stringify(e1));
const e3 = await idea(E3);
check("the one-message token-paired idea: its address and 3%", e3?.pair_asset === PAIR_TOKEN && Number(e3?.holder_reward_bps) === 300, JSON.stringify(e3));
const rj = await idea(RJ);
check("the rejected idea keeps its reason as typed", rj?.status === "rejected" && rj?.rejection_reason === "<b>bad</b> & reasons", JSON.stringify(rj));
const cancelled = await pglite.query("SELECT id, name FROM proposals WHERE name IN ('Wizard Bags', 'Admin Wizard', 'Too Late', 'Off Custom')");
check("cancelled drafts never became ideas", cancelled.rows.length === 0, JSON.stringify(cancelled.rows));
const offEly = await pglite.query("SELECT id FROM proposals WHERE name IN ('Off Ely', 'Off Shortcut')");
check("no Elysium idea was accepted while Elysium was off", offEly.rows.length === 0, JSON.stringify(offEly.rows));
check("launches stayed dry: no idea was marked launched", (await one("SELECT COUNT(*)::int AS n FROM proposals WHERE status = 'launched' AND id <> $1", [LAUNCHED])).n === 0);
const failedJobs = await pglite.query("SELECT id, proposal_id, mode, last_error FROM launch_jobs WHERE status <> 'success'");
check("every queued dry-run job finished", failedJobs.rows.length === 0, JSON.stringify(failedJobs.rows));
const order = await one("SELECT status FROM custom_ca_orders WHERE proposal_id = $1", [PWIZ]);
check("the custom CA order is waiting for the grinder", order?.status === "pending", JSON.stringify(order));

// ======================================================================================== every message the bot sent
console.log("\n--- every message the bot sent");
const SOLANA_SECRET = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{85,90}(?![1-9A-HJ-NP-Za-km-z])/;
const EVM_SECRET = /0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/;
const LEAK = /\n\s+at [^\n]+:\d+:\d+|node_modules|file:\/\/\/|Request body:|Raw Call Arguments|Version: viem|viem@\d|Docs: https:\/\/viem|URL: https?:\/\/|127\.0\.0\.1:9(?!\d)/;
/** Whether a message may carry private keys: an export, in a DM, to someone who may have it. */
function exportAllowed(call) {
  const text = textOf(call);
  const to = Number(call.payload.chat_id);
  if (to < 0) return false;
  if (text.startsWith("<b>Your personal wallets</b>")) return true;
  const group = text.match(/^<b>Group wallets for (-?\d+)<\/b>/)?.[1];
  return group !== undefined && MEMBERS.get(Number(group))?.get(to) === "creator";
}
const problems = new Map();
const flag = (kind, call, detail) => {
  const key = `${kind}|${call.cause}`;
  if (!problems.has(key)) problems.set(key, { kind, cause: call.cause, detail: detail ?? describe(call) });
};
for (const call of calls) {
  const answer = call.method === "answerCallbackQuery";
  if (!answer && !isOut(call)) continue;
  const text = textOf(call);
  if (call.failed) flag(answer ? "Telegram refused a button answer" : "Telegram refused a message", call, `${call.error} :: ${oneLine(text, 160)}`);
  if (text.includes("Something went wrong. Check the bot logs.")) flag("a handler threw, and the user got the generic error", call);
  const visible = visibleText(call.payload);
  if (/\bundefined\b|\[object Object\]|\bnull\b|\bNaN\b|\bnan\b/.test(visible)) flag("a value shows as undefined/NaN/null/[object Object]", call);
  if (LEAK.test(text)) flag("internal error details (stack, viem request, RPC URL) shown to users", call);
  if (text.includes(TOKEN) || text.includes("E2E-TEST")) flag("the bot token is shown", call, "(token redacted)");
  if (call.payload.parse_mode === "HTML" && /&(?!(?:lt|gt|amp|quot|#\d+|#x[0-9a-fA-F]+);)/.test(text)) flag("an unescaped & in an HTML message", call);
  if (!answer && !call.payload.parse_mode && /<\/?(b|i|code|pre|a)\b[^>]*>|&(lt|gt|amp|quot|#\d+);/.test(text)) flag("HTML sent without parse_mode, so the tags show as text", call);
  const secrets = portalWallets.flatMap((wallet) => [wallet.privateKey, wallet.apiKey]);
  if ((SOLANA_SECRET.test(text) || EVM_SECRET.test(text) || secrets.some((secret) => text.includes(secret))) && (answer || !exportAllowed(call))) {
    flag("a private key was sent where it shouldn't be", call, `to chat ${call.payload.chat_id} (text withheld)`);
  }
  if (!answer && text.includes("PumpPortal API key") && Number(call.payload.chat_id) !== U.operator) flag("a PumpPortal API key went to someone who isn't a configured admin", call, `to chat ${call.payload.chat_id}`);
}
for (const pressed of taps) {
  if (!calls.some(answerTo(pressed.id))) problems.set(`unanswered|${pressed.label}`, { kind: "a button press was never answered", cause: pressed.label, detail: "" });
}
for (const { kind, cause, detail } of problems.values()) check(`${kind} — after: ${cause}`, false, detail);
check(`the bot's ${calls.filter(isOut).length} messages and ${calls.filter((c) => c.method === "answerCallbackQuery").length} button answers were audited`, true);

// ======================================================================================== what the bot logged
const errorLog = path.join(WORK_DIR, "error.jsonl");
const errors = fs.existsSync(errorLog)
  ? fs.readFileSync(errorLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  : [];
const unexpected = errors.filter((entry) => !EXPECTED_ERRORS.has(entry.event));
console.log(`\nbot error log: ${errors.length} entries, ${unexpected.length} unexpected (logs in ${WORK_DIR})`);
for (const entry of unexpected.slice(0, 15)) console.log(`  ${entry.event}: ${oneLine(entry.error ?? "", 200)} ${entry.chatId ? `(chat ${entry.chatId})` : ""}`);
check("the bot logged no unexpected errors", unexpected.length === 0, [...new Set(unexpected.map((entry) => entry.event))].join(","));
check("the run reached approve_failed (an uploaded image Telegram no longer has)", errors.some((entry) => entry.event === "approve_failed"));
check("the bot never crashed", crashes.length === 0, crashes.join("; "));
const blocked = fs.existsSync(BLOCKED_LOG) ? [...new Set(fs.readFileSync(BLOCKED_LOG, "utf8").trim().split("\n").filter(Boolean))] : [];
info(`outside hosts the bot tried to reach (all refused by the guard): ${blocked.length ? blocked.join(", ") : "none"}`);

telegram.close();
await database.stop();
await pglite.close();
console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nALL ${passes} PASSED`);
process.exit(failures ? 1 : 0);
