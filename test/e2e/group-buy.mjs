// End-to-end run of the group first buy: the real bot with DRY_RUN off, against a fake Telegram, a fake Solana RPC, a
// fake Jito, a fake Pinata and a throwaway in-memory Postgres. People turn it on, join, leave and launch with real button
// presses, and every bundle the bot hands to Jito is opened: who pays, who signs, how much, in what order. Then the ways
// it goes wrong: short wallets, a changed coin, a bundle nobody picks up, and the bot being killed halfway.
//
// Nothing can reach a chain or an outside service: commands-guard.cjs refuses every connection that leaves this machine.
// The bot runs from a temp folder, so the repo's .env (production settings) is never loaded.
//
// usage: npx tsc --outDir dist-e2e-commands, then
//   PGTEST_DIR=<folder with @electric-sql/pglite and @electric-sql/pglite-socket> E2E_DIST=dist-e2e-commands node test/e2e/group-buy.mjs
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
if (!process.env.PGTEST_DIR) throw new Error("Set PGTEST_DIR to a folder with @electric-sql/pglite and @electric-sql/pglite-socket installed.");
const PGTEST_DIR = path.resolve(process.env.PGTEST_DIR);
const fromPgTest = (entry) => import(pathToFileURL(path.join(PGTEST_DIR, "node_modules", entry)).href);
const { PGlite } = await fromPgTest("@electric-sql/pglite/dist/index.js");
const { PGLiteSocketServer } = await fromPgTest("@electric-sql/pglite-socket/dist/index.js");
const botRequire = createRequire(path.join(BOT_DIR, "package.json"));
const { Transaction, Keypair, SystemProgram } = botRequire("@solana/web3.js");
const bs58 = botRequire("bs58").default ?? botRequire("bs58");
const pump = botRequire("@pump-fun/pump-sdk");
const PUMP_GLOBAL = JSON.parse(fs.readFileSync(path.join(HERE, "..", "fixtures", "pump-global.json"), "utf8"));

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-group-buy-"));
const PORT = 8297;
const DB_PORT = 5653;
const FAKE = `http://127.0.0.1:${PORT}`;
const BOT_ID = 999;
const GROUP = -1000000000111;
const OTHER_GROUP = -1000000000222;
const U = { owner: 2000, creator: 2002, ada: 2101, bob: 2102, cat: 2103, dan: 2104, stranger: 3000 };
const MEMBERS = new Map([[U.owner, "creator"], [U.creator, "member"], [U.ada, "member"], [U.bob, "member"], [U.cat, "member"], [U.dan, "member"], [BOT_ID, "administrator"]]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const redact = (text) => String(text).replace(/(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{85,90}(?![1-9A-HJ-NP-Za-km-z])/g, "[long value]");
let failures = 0;
let passes = 0;
const check = (name, ok, detail = "") => {
  if (ok) passes += 1;
  else failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || detail === "" ? "" : ` (${redact(typeof detail === "string" ? detail : JSON.stringify(detail)).replace(/\s*\n\s*/g, " / ").slice(0, 500)})`}`);
  return ok;
};

// ---------- The fake chain ----------
const SOL = 1_000_000_000;
const balances = new Map();
const chain = { slot: 50_000, height: 1_000, accounts: new Set(), statuses: new Map(), testFails: undefined, down: false };
const bundles = [];
/** What Jito does with the next bundles: "land", "lose", or "hold" (taken, and nothing happens until the test says so). */
let jito = "land";
let sentAlone = 0;
function landBundle(raw) {
  for (const encoded of raw) {
    const transaction = Transaction.from(Buffer.from(encoded, "base64"));
    chain.statuses.set(bs58.encode(transaction.signature), { slot: chain.slot, confirmations: 1, err: null, confirmationStatus: "confirmed" });
    for (const { programId, keys } of transaction.instructions) {
      if (programId.equals(pump.PUMP_PROGRAM_ID)) for (const key of keys) if (key.isWritable) chain.accounts.add(key.pubkey.toBase58());
    }
  }
}
function rpc({ method, params }) {
  const at = (value) => ({ result: { context: { slot: chain.slot }, value } });
  const account = (address) =>
    address === pump.GLOBAL_PDA.toBase58()
      ? PUMP_GLOBAL
      : balances.has(address) || chain.accounts.has(address)
        ? { lamports: balances.get(address) ?? 1, data: ["", "base64"], owner: "11111111111111111111111111111111", executable: false, rentEpoch: 0 }
        : null;
  switch (method) {
    case "getBalance":
      return at(balances.get(params[0]) ?? 0);
    case "getAccountInfo":
      return at(account(params[0]));
    case "getMultipleAccounts":
      return at(params[0].map(account));
    case "getLatestBlockhash":
      return at({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: chain.height + 150 });
    case "simulateTransaction":
      return at({ err: null, logs: [], unitsConsumed: 180_000, accounts: null, returnData: null });
    case "simulateBundle":
      return at({ summary: "succeeded", transactionResults: [] });
    case "getSignatureStatuses":
      return at(params[0].map((signature) => chain.statuses.get(signature) ?? null));
    case "getEpochInfo":
      return { result: { absoluteSlot: chain.slot, blockHeight: chain.height, epoch: 1, slotIndex: 1, slotsInEpoch: 432_000 } };
    case "sendTransaction": {
      sentAlone += 1;
      landBundle([params[0]]);
      return { result: bs58.encode(Transaction.from(Buffer.from(params[0], "base64")).signature) };
    }
    default:
      return { error: { code: -32601, message: `${method} isn't faked` } };
  }
}

// ---------- The fake Telegram, and everything else over HTTP ----------
const png = Buffer.alloc(64);
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
png.write("IHDR", 12, "latin1");
png.writeUInt32BE(512, 16);
png.writeUInt32BE(512, 20);
const calls = [];
const messages = new Map();
let queue = [];
let poll;
let nextUpdateId = 1;
let nextMessageId = 5000;
let nextCallback = 1;
const now = () => Math.floor(Date.now() / 1000);
const chatOf = (id) => (id < 0 ? { id, type: "supergroup", title: "Group" } : { id, type: "private", first_name: `U${id}` });
const nameOf = (id) => Object.keys(U).find((name) => U[name] === id);
const userOf = (id) => ({ id, is_bot: false, first_name: nameOf(id), username: nameOf(id) });
const flush = () => {
  const pending = poll ? queue.filter((update) => update.update_id >= poll.offset) : [];
  if (pending.length === 0) return;
  const { res } = poll;
  poll = undefined;
  res.end(JSON.stringify({ ok: true, result: pending }));
};
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const route = new URL(req.url, FAKE).pathname;
  if (route.endsWith(".png")) return res.writeHead(200, { "content-type": "image/png" }).end(png);
  res.writeHead(200, { "content-type": "application/json" });
  const reply = (value) => res.end(JSON.stringify(value));
  if (route === "/pinata") return reply({ data: { cid: "bafkreie2efakecidfakecidfakecidfakecidfakecidfakecidfakeci" } });
  if (route === "/rpc") {
    const request = JSON.parse(body);
    if (chain.down) return req.socket.destroy();
    const answer = (one) => ({ jsonrpc: "2.0", id: one.id, ...rpc(one) });
    return reply(Array.isArray(request) ? request.map(answer) : answer(request));
  }
  if (route === "/api/v1/bundles") {
    const [raw] = JSON.parse(body).params;
    bundles.push(raw);
    if (jito === "land") landBundle(raw);
    if (jito === "lose") chain.height += 200;
    return reply({ jsonrpc: "2.0", id: 1, result: `bundle-${bundles.length}` });
  }
  const method = route.split("/").pop();
  const payload = body ? JSON.parse(body) : {};
  if (method !== "getUpdates") calls.push({ method, payload });
  const ok = (result) => reply({ ok: true, result });
  if (method === "getMe") return ok({ id: BOT_ID, is_bot: true, first_name: "VoidLauncher", username: "VoidLauncherBot" });
  if (method === "getUpdates") {
    queue = queue.filter((update) => update.update_id >= (payload.offset ?? 0));
    poll = { res, offset: payload.offset ?? 0 };
    flush();
    setTimeout(() => {
      if (poll?.res !== res) return;
      poll = undefined;
      ok([]);
    }, 300);
    return;
  }
  if (method === "getChatMember") {
    const status = Number(payload.chat_id) === GROUP ? MEMBERS.get(Number(payload.user_id)) ?? "left" : Number(payload.user_id) === U.stranger ? "creator" : "left";
    return ok({ status, user: { id: Number(payload.user_id), is_bot: false, first_name: "x" } });
  }
  if (["sendMessage", "sendPhoto", "editMessageText", "editMessageCaption", "editMessageReplyMarkup"].includes(method)) {
    const id = method.startsWith("send") ? ++nextMessageId : payload.message_id;
    const before = messages.get(id) ?? {};
    const text = payload.text ?? payload.caption ?? before.text;
    messages.set(id, { id, chat: Number(payload.chat_id), text, keyboard: payload.reply_markup?.inline_keyboard ?? [] });
    return ok({ message_id: id, date: now(), chat: chatOf(Number(payload.chat_id)), text });
  }
  if (method === "deleteMessage") messages.delete(payload.message_id);
  return ok(true);
});

// ---------- What people do ----------
const push = (update) => {
  queue.push({ update_id: nextUpdateId++, ...update });
  flush();
};
function say(from, chat, text) {
  push({ message: { message_id: ++nextMessageId, date: now(), chat: chatOf(chat), from: userOf(from), text, entities: [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0].length }] } });
}
async function until(what, find, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = await find();
    if (found || Date.now() > deadline) return found || void console.log(`  (gave up waiting for ${what})`);
    await sleep(50);
  }
}
const latest = (chat, matcher) => [...messages.values()].reverse().find((message) => message.chat === chat && matcher.test(message.text ?? ""));
const buttons = (message) => (message?.keyboard ?? []).flat().map((button) => button.callback_data);
/** Presses a button and returns the answer. It comes from the newest message that shows it, unless `forged`. */
async function press(from, data, { forged = false, chat = GROUP } = {}) {
  const shown = [...messages.values()].reverse().find((message) => message.chat === chat && buttons(message).includes(data));
  if (!shown && !forged) return check(`there is a button ${data}`, false) || "no button";
  const id = `cb${nextCallback++}`;
  const keyboard = forged ? [] : shown.keyboard;
  push({ callback_query: { id, from: userOf(from), chat_instance: "e", data, message: { message_id: shown?.id ?? 1, date: now(), chat: chatOf(chat), from: { id: BOT_ID, is_bot: true, first_name: "b" }, text: "x", reply_markup: { inline_keyboard: keyboard } } } });
  const answer = await until(`an answer to ${data}`, () => calls.find((call) => call.method === "answerCallbackQuery" && call.payload.callback_query_id === id));
  return answer?.payload.text ?? "";
}
async function expectPress(name, from, data, matcher, options) {
  const answer = await press(from, data, options);
  return check(name, matcher.test(String(answer)), answer);
}
async function expectMessage(name, chat, matcher, timeout) {
  const message = await until(name, () => latest(chat, matcher), timeout);
  check(name, Boolean(message), message ? "" : [...messages.values()].filter((one) => one.chat === chat).at(-1)?.text);
  return message;
}
async function newCoin(name, symbol) {
  say(U.creator, GROUP, `/launch ${name} $${symbol}\n${FAKE}/image.png`);
  const card = await expectMessage(`$${symbol}: its card is up`, GROUP, new RegExp(`\\$${symbol}</code>[\\s\\S]*READY`));
  return Number(card?.text.match(/·\s+#(\d+)/)?.[1]);
}
const AMOUNTS = { 0.05: 0, 0.1: 1, 0.25: 2, 0.5: 3 };
async function joinAs(who, id, amount, matcher = /You're in with/) {
  await expectPress(`${who} presses Join on #${id}`, U[who], `gb_join:${id}`, /Pick an amount/);
  await expectPress(`${who} picks ${amount} SOL`, U[who], `gb_amt:${id}:${U[who]}:${AMOUNTS[amount]}`, /Check it/);
  return expectPress(`${who} confirms: ${matcher.source}`, U[who], `gb_ok:${id}:${U[who]}:${AMOUNTS[amount]}`, matcher);
}
const board = (id) => latest(GROUP, new RegExp(`GROUP FIRST BUY</b>.*#${id}\\b`));
async function launchMine(id) {
  await expectPress(`the creator presses Launch on #${id}`, U.creator, `launch_me:${id}`, /Confirm spend/);
  const card = await expectMessage(`the spend card of #${id}`, GROUP, new RegExp(`Confirm Launch Spend #${id}\\b`));
  await expectPress(`the creator confirms #${id}`, U.creator, `confirm_launch:personal:${id}`, /Queued job/);
  return card;
}
const members = async (id) => (await lite.query("SELECT user_id::int AS user, status, error, signature, tokens FROM group_buy_members WHERE proposal_id = $1 ORDER BY id", [id])).rows;
const groupBuy = async (id) => (await lite.query("SELECT * FROM group_buys WHERE proposal_id = $1", [id])).rows[0];
const ideaStatus = async (id) => (await lite.query("SELECT status FROM proposals WHERE id = $1", [id])).rows[0]?.status;
const buysIn = (raw) =>
  raw.slice(1).flatMap((encoded) =>
    Transaction.from(Buffer.from(encoded, "base64"))
      .instructions.filter((one) => one.programId.equals(pump.PUMP_PROGRAM_ID))
      .map((one) => ({ user: one.keys[6].pubkey.toBase58(), most: Number(one.data.readBigUInt64LE(16)) }))
  );

// ---------- Start ----------
const env = {
  ...process.env,
  BOT_DIR,
  FAKE_TELEGRAM_ROOT: FAKE,
  FAKE_PINATA_URL: `${FAKE}/pinata`,
  E2E_BLOCKED_LOG: path.join(WORK_DIR, "blocked.log"),
  TELEGRAM_BOT_TOKEN: "123456:E2E-TEST",
  ADMIN_TELEGRAM_IDS: "1",
  ALLOW_GROUP_ADMINS: "true",
  DATABASE_URL: `postgres://postgres@127.0.0.1:${DB_PORT}/postgres`,
  DATABASE_POOL_MAX: "1",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"),
  DRY_RUN: "false",
  SOLANA_RPC_URL: `${FAKE}/rpc`,
  JITO_BLOCK_ENGINE_URL: FAKE,
  GROUP_FIRST_BUY_ENABLED: "true",
  PINATA_JWT: "fake",
  ALLOW_PRIVATE_IMAGE_URLS: "true",
  DEFAULT_DEV_BUY_SOL: "0.05",
  DEFAULT_PUMPFUN_FEE_SHARES: "none",
  LAUNCH_MAX_ATTEMPTS: "2",
  LAUNCH_RETRY_DELAY_MS: "100",
  LAUNCH_CONFIRM_ATTEMPTS: "5",
  LAUNCH_CONFIRM_DELAY_MS: "100",
  LAUNCH_JOB_MAX_ATTEMPTS: "2",
  BALANCE_CHECK_ATTEMPTS: "1",
  RATE_LIMIT_MAX_UPDATES: "5000",
  DEX_ORDERS_ENABLED: "false",
  LOG_DIR: WORK_DIR
};
for (const name of ["HEALTHCHECK_PORT", "PUMPFUN_SIGNER_PRIVATE_KEY", "PUMPPORTAL_API_KEY", "BAGS_API_KEY", "WALLET_ENCRYPTION_LEGACY_KEYS", "PUMP_MINT_SUFFIX", "PLATFORM_FEE_SOL", "PLATFORM_TREASURY_WALLET", "GROUP_DAILY_LAUNCH_LIMIT", "USER_DAILY_LAUNCH_LIMIT", "CUSTOM_CA_FEES_SOL", "RENDER"]) delete env[name];
const lite = await PGlite.create();
let database;
const startDatabase = async () => {
  database = new PGLiteSocketServer({ db: lite, port: DB_PORT, host: "127.0.0.1" });
  await database.start();
};
await startDatabase();
await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));
let starts = 0;
async function startBot(extra = {}) {
  const mark = calls.length;
  const guards = ["patch-telegram.cjs", "commands-guard.cjs", "patch-fetch.cjs"].flatMap((file) => ["--require", path.join(HERE, file)]);
  const child = spawn(process.execPath, [...guards, path.join(BOT_DIR, process.env.E2E_DIST ?? "dist", "index.js")], { cwd: WORK_DIR, env: { ...env, ...extra } });
  const log = fs.createWriteStream(path.join(WORK_DIR, `bot-${++starts}.log`));
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  child.on("exit", (code) => !child.stopping && check(`the bot is still running (it exited with ${code})`, false));
  if (!(await until("the bot to start", () => calls.slice(mark).some((call) => call.method === "setMyCommands"), 120_000))) throw new Error(`no start: see ${WORK_DIR}`);
  await sleep(500);
  return child;
}
/** Killed, not asked to stop: what a crash or a cut-short deploy looks like. */
async function killBot(child) {
  child.stopping = true;
  const gone = new Promise((resolve) => child.on("exit", resolve));
  child.kill("SIGKILL");
  await gone;
  await database.stop();
  await startDatabase();
}
let bot = await startBot();
console.log(`bot started; logs in ${WORK_DIR}`);

const wallets = {};
for (const who of ["creator", "ada", "bob", "cat", "dan"]) {
  say(U[who], U[who], "/mywallet");
  const message = await until(`${who}'s wallet`, () => latest(U[who], /Address: <code>/));
  wallets[who] = message.text.match(/Address: <code>([^<]+)<\/code>/)[1];
  balances.set(wallets[who], who === "dan" ? 0.01 * SOL : 2 * SOL);
}

// ---------- 1. On, in, out, launched ----------
console.log("\n--- turning it on, joining, leaving, launching");
const cat = await newCoin("Void Cat", "VCAT");
check("the card offers it, off", buttons(latest(GROUP, /\$VCAT/)).includes(`gb_open:${cat}`));
await expectPress("a member can't turn it on", U.ada, `gb_open:${cat}`, /Only the coin's creator or a group admin/);
await expectPress("it can't be joined while it's off", U.ada, `gb_join:${cat}`, /is off/, { forged: true });
await expectPress("the creator turns it on", U.creator, `gb_open:${cat}`, /is on/);
await expectMessage("the list is posted", GROUP, new RegExp(`GROUP FIRST BUY</b>.*#${cat}[\\s\\S]*0 of 8 places`));
await expectPress("the creator can't join their own coin", U.creator, `gb_join:${cat}`, /You're the coin's creator/);
await expectPress("someone who isn't in the group can't join", U.stranger, `gb_join:${cat}`, /Only members of this group/);
await expectPress("nor from another group", U.stranger, `gb_join:${cat}`, /from the group the coin came from/, { forged: true, chat: OTHER_GROUP });
await expectPress("ada joins: the amounts", U.ada, `gb_join:${cat}`, /Pick an amount/);
await expectPress("bob can't pick for ada", U.bob, `gb_amt:${cat}:${U.ada}:1`, /for someone else/);
await expectPress("ada picks 0.1", U.ada, `gb_amt:${cat}:${U.ada}:1`, /Check it/);
const terms = await expectMessage("ada sees what it costs", GROUP, /check your buy of \$VCAT/);
check("...the amount, the place, the most, her own wallet, the risk", [/0\.1 SOL/, /You go <b>2nd<\/b>/, /0\.103 SOL/, new RegExp(wallets.ada), /lose most of their value/, /aren't charged/].every((part) => part.test(terms.text)), terms.text);
await expectPress("bob can't confirm for ada", U.bob, `gb_ok:${cat}:${U.ada}:1`, /for someone else/);
await expectPress("a made-up confirm does nothing", U.ada, `gb_ok:${cat}:${U.ada}:1`, /isn't on this message/, { forged: true });
await expectPress("ada confirms", U.ada, `gb_ok:${cat}:${U.ada}:1`, /You're in with 0\.1 SOL, 2nd/);
await expectPress("ada can't join twice", U.ada, `gb_join:${cat}`, /already in/);
await joinAs("bob", cat, 0.25);
await joinAs("cat", cat, 0.05);
await joinAs("dan", cat, 0.05, /Add 0\.0465 SOL/);
await expectPress("bob leaves", U.bob, `gb_leave:${cat}`, /You're out/);
await expectPress("bob can't leave twice", U.bob, `gb_leave:${cat}`, /haven't joined/);
await joinAs("bob", cat, 0.5);
await until("the list", () => /3 of 8 places/.test(board(cat)?.text));
check("the list is in order, and bob is last after coming back", /1\. Coin's first buy[\s\S]*2\. @ada[\s\S]*3\. @cat[\s\S]*4\. @bob[\s\S]*3 of 8 places/.test(board(cat).text), board(cat).text);
check("the coin's card says how many joined", /GROUP BUY\s+3 joined/.test(latest(GROUP, /FIRST BUY\s+0\.05/)?.text));
const spend = await launchMine(cat);
check("the spend card lists everyone who buys", /Group first buy: 3 members[\s\S]*2\. @ada[\s\S]*3\. @cat[\s\S]*4\. @bob[\s\S]*tip/.test(spend?.text), spend?.text);
await expectMessage("it's live, and says what the group bought", GROUP, /Group first buy: <b>3 members, [\d.]+% of supply<\/b>, each in their own wallet/, 30_000);
check("one bundle went to Jito, and nothing went out alone", bundles.length === 1 && sentAlone === 0, { bundles: bundles.length, sentAlone });
check("it holds the launch and two transactions of buys", bundles[0]?.length === 3, bundles[0]?.length);
check("each buy is from the member's own wallet, in order, with the most they agreed to", JSON.stringify(buysIn(bundles[0])) === JSON.stringify([{ user: wallets.ada, most: 103_000_000 }, { user: wallets.cat, most: 51_500_000 }, { user: wallets.bob, most: 515_000_000 }]), buysIn(bundles[0]));
const feesOf = (encoded) =>
  Transaction.from(Buffer.from(encoded, "base64"))
    .instructions.filter((one) => one.programId.equals(pump.PUMP_PROGRAM_ID) && one.data.subarray(0, 8).toString("hex") === "66063d1201daebea")
    .map((one) => `${one.keys[1].pubkey.toBase58()} ${one.keys.at(-1).pubkey.toBase58()}`);
check("every buy pays Pump.fun's fees to the accounts of the launch's own buy", new Set(bundles[0].flatMap(feesOf)).size === 1 && bundles[0].flatMap(feesOf).length === 4, bundles[0].map(feesOf));
const last = Transaction.from(Buffer.from(bundles[0].at(-1), "base64"));
check("the creator pays the fee and the tip", last.feePayer.toBase58() === wallets.creator && last.instructions.at(-1).programId.equals(SystemProgram.programId) && last.instructions.at(-1).keys[0].pubkey.toBase58() === wallets.creator);
await until("the results", async () => (await groupBuy(cat)).status === "done");
check("every result is saved", (await members(cat)).every((member) => member.status === "bought" && member.signature && Number(member.tokens) > 0), await members(cat));
await until("the list's result", () => /each in their own wallet/.test(board(cat)?.text));
check("the list shows the result and has no buttons left", /each in their own wallet/.test(board(cat).text) && buttons(board(cat)).length === 0, board(cat).text);

// ---------- 2. Things change before the launch ----------
console.log("\n--- a changed coin, promised money, and a wallet that empties");
balances.set(wallets.ada, 0.2 * SOL);
const dog = await newCoin("Void Dog", "VDOG");
const fox = await newCoin("Void Fox", "VFOX");
await expectPress("a group admin can turn it on too", U.owner, `gb_open:${dog}`, /is on/);
await expectPress("on for the other coin", U.creator, `gb_open:${fox}`, /is on/);
await joinAs("ada", dog, 0.1);
await joinAs("ada", fox, 0.1, /Your other group first buys count too/);
await joinAs("cat", dog, 0.1);
say(U.creator, GROUP, `/setfees ${dog} creator`);
await expectMessage("changing the coin cancels every join, and says so", GROUP, /\$VDOG changed, so its group first buy starts over[\s\S]*@ada, @cat/);
check("...in the database too", (await members(dog)).every((member) => member.status === "cancelled"), await members(dog));
await joinAs("ada", dog, 0.1);
await joinAs("cat", dog, 0.1);
balances.set(wallets.ada, 0.05 * SOL);
await launchMine(dog);
await expectMessage("ada's wallet is short at launch: left out, and cat still buys", GROUP, /Group first buy: <b>1 member,[\s\S]*Left out: @ada\. Their wallet is short of SOL/, 30_000);
check("only cat is in the bundle", JSON.stringify(buysIn(bundles.at(-1)).map((buy) => buy.user)) === JSON.stringify([wallets.cat]), buysIn(bundles.at(-1)));
await expectPress("turning it off", U.owner, `gb_off:${fox}`, /off/);
check("a coin with it off launches the usual way", (await groupBuy(fox)).status === "off");
const alone = sentAlone;
await launchMine(fox);
await expectMessage("$VFOX is live", GROUP, /Launched|VFOX[\s\S]*LIVE/, 30_000);
await until("$VFOX to be recorded", async () => (await ideaStatus(fox)) === "launched");
check("...without Jito", sentAlone > alone && (await ideaStatus(fox)) === "launched", { alone, sentAlone });

// ---------- 3. Nobody picks the bundle up ----------
console.log("\n--- a bundle nobody picks up");
balances.set(wallets.ada, 2 * SOL);
const owl = await newCoin("Void Owl", "VOWL");
await expectPress("on", U.creator, `gb_open:${owl}`, /is on/);
await joinAs("ada", owl, 0.05);
await joinAs("bob", owl, 0.05);
jito = "lose";
const sentBefore = bundles.length;
const aloneBefore = sentAlone;
await launchMine(owl);
const stopped = await expectMessage("it stops and says nobody was charged", GROUP, /didn't get picked up after 2 tries[\s\S]*nobody was charged/, 40_000);
check("two different bundles were tried, and the coin wasn't launched without the group", bundles.length >= sentBefore + 2 && sentAlone === aloneBefore && (await ideaStatus(owl)) !== "launched", { bundles: bundles.length - sentBefore, sentAlone });
check("everyone is still in line", (await groupBuy(owl)).status === "open" && (await members(owl)).every((member) => member.status === "joined"), await members(owl));
check("the message offers to try again or launch alone", buttons(stopped).includes(`launch_me:${owl}`) && buttons(stopped).includes(`gb_solo:personal:${owl}`), buttons(stopped));
await expectPress("a member can't decide to launch without the group", U.ada, `gb_solo:personal:${owl}`, /./);
check("...so they're all still in", (await members(owl)).every((member) => member.status === "joined"));
await expectPress("the creator can", U.creator, `gb_solo:personal:${owl}`, /Confirm spend/);
await until("everyone out", async () => (await members(owl)).every((member) => member.status === "cancelled"));
check("everyone is out first", (await members(owl)).every((member) => member.status === "cancelled") && (await groupBuy(owl)).status === "off", await members(owl));

// ---------- 4. Killed halfway ----------
console.log("\n--- the bot is killed after sending");
const bat = await newCoin("Void Bat", "VBAT");
await expectPress("on", U.creator, `gb_open:${bat}`, /is on/);
await joinAs("ada", bat, 0.05);
await joinAs("bob", bat, 0.05);
const elk = await newCoin("Void Elk", "VELK");
await expectPress("on for the second coin", U.creator, `gb_open:${elk}`, /is on/);
await joinAs("cat", elk, 0.05);
jito = "hold";
for (const [id, name] of [[bat, "VBAT"], [elk, "VELK"]]) {
  const mark = bundles.length;
  await launchMine(id);
  await until(`${name}'s bundle`, () => bundles.length > mark, 30_000);
  check(`$${name}: what was sent is saved`, (await groupBuy(id)).status === "sent" && (await members(id)).every((member) => member.status === "sent" && member.signature), await groupBuy(id));
  const raw = bundles.at(-1);
  await killBot(bot);
  // The first one did land while the bot was gone; the second one never does.
  if (id === bat) landBundle(raw);
  const count = bundles.length;
  // Three minutes without a sign of life in the real world.
  await lite.query("UPDATE launch_jobs SET started_at = NOW() - INTERVAL '20 minutes', heartbeat_at = NOW() - INTERVAL '20 minutes' WHERE status = 'running'");
  if (id === elk) chain.height += 200;
  bot = await startBot();
  if (id === bat) {
    await expectMessage("back again, the bot finds out that $VBAT did launch", GROUP, /Checked: Void Bat \(\$VBAT\) did launch[\s\S]*Group first buy: <b>2 members/, 30_000);
    check("...and records it", (await ideaStatus(bat)) === "launched" && (await groupBuy(bat)).status === "done" && (await members(bat)).every((member) => member.status === "bought"), await members(bat));
  } else {
    await expectMessage("back again, the bot finds out that $VELK did not", GROUP, /Checked: \$VELK \(#\d+\) did not launch[\s\S]*Nobody in the group first buy was charged/, 30_000);
    check("...so cat is back in line", (await groupBuy(elk)).status === "open" && (await members(elk))[0].status === "joined" && (await ideaStatus(elk)) !== "launched", await members(elk));
  }
  check(`$${name}: nothing was sent again by itself`, bundles.length === count, bundles.length - count);
}
jito = "land";
await expectPress("the creator launches $VELK again", U.creator, `launch_me:${elk}`, /Confirm spend/);
await until("a new spend card", () => buttons(latest(GROUP, new RegExp(`Confirm Launch Spend #${elk}\\b`))).length > 0);
check("the new spend card has no warning left", !/may have gone through/.test(latest(GROUP, new RegExp(`Confirm Launch Spend #${elk}\\b`)).text));
await expectPress("...and confirms", U.creator, `confirm_launch:personal:${elk}`, /Queued job/);
await until("$VELK to launch", async () => (await groupBuy(elk)).status === "done", 30_000);
check("this time it's live, with cat", (await ideaStatus(elk)) === "launched" && (await members(elk))[0].status === "bought", await members(elk));

// ---------- 5. Switched off ----------
console.log("\n--- the feature is switched off while people are in");
const yak = await newCoin("Void Yak", "VYAK");
await expectPress("on", U.creator, `gb_open:${yak}`, /is on/);
await joinAs("cat", yak, 0.05);
await killBot(bot);
bot = await startBot({ GROUP_FIRST_BUY_ENABLED: "false" });
await expectPress("joining is refused", U.ada, `gb_join:${yak}`, /switched off/);
await expectPress("launching", U.creator, `launch_me:${yak}`, /Confirm spend/);
const blocked = await expectMessage("...says why it can't go ahead instead of leaving cat out quietly", GROUP, /switched off on this bot/);
check("...and offers to launch without the group", buttons(blocked).includes(`gb_solo:personal:${yak}`), buttons(blocked));
say(U.creator, GROUP, `/launch Void Bee $VBEE\n${FAKE}/image.png`);
const plain = await expectMessage("a new coin's card", GROUP, /\$VBEE/);
check("...has no group first buy button", !buttons(plain).some((data) => data?.startsWith("gb_")), buttons(plain));

// ---------- 6. Only for some groups ----------
console.log("\n--- a trial in another group");
await killBot(bot);
bot = await startBot({ GROUP_FIRST_BUY_CHAT_IDS: `${OTHER_GROUP}, -5` });
say(U.creator, GROUP, `/launch Void Ant $VANT\n${FAKE}/image.png`);
const ant = await expectMessage("a new coin's card in a group that isn't on the list", GROUP, /\$VANT/);
check("...has no group first buy button", !buttons(ant).some((data) => data?.startsWith("gb_")), buttons(ant));
await expectPress("...and a made-up press is refused", U.creator, `gb_open:${Number(ant.text.match(/·\s+#(\d+)/)?.[1])}`, /aren't available in this group/, { forged: true });

// ---------- Everything the bot said and logged ----------
console.log("\n--- what the bot said and logged");
const said = calls.filter((call) => call.payload.text || call.payload.caption).map((call) => ({ method: call.method, text: call.payload.text ?? call.payload.caption }));
check("no message shows undefined, NaN or an object", !said.some(({ text }) => /\bundefined\b|\bNaN\b|\[object/.test(text)), said.find(({ text }) => /\bundefined\b|\bNaN\b|\[object/.test(text))?.text);
check("no private key was sent or logged", ![...said.map(({ text }) => text), ...fs.readdirSync(WORK_DIR).map((file) => fs.readFileSync(path.join(WORK_DIR, file), "utf8"))].some((text) =>
  (text.match(/(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{85,90}(?![1-9A-HJ-NP-Za-km-z])/g) ?? []).some((value) => {
    // Signatures look like keys. A key's second half is the public key of its first.
    try {
      Keypair.fromSecretKey(bs58.decode(value));
      return true;
    } catch {
      return false;
    }
  })
));
check("no button answer is too long for Telegram", !said.some(({ method, text }) => method === "answerCallbackQuery" && text.length > 200));
const errorLog = path.join(WORK_DIR, "error.jsonl");
const errors = fs.existsSync(errorLog) ? fs.readFileSync(errorLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
// The bundle nobody picked up, and the two launches that were killed halfway.
const unexpected = errors.filter(({ event }) => !["launch_job_failed", "launch_job_interrupted"].includes(event));
check("the bot logged no unexpected errors", unexpected.length === 0, unexpected.slice(0, 5));
bot.stopping = true;
bot.kill("SIGKILL");
server.close();
await database.stop();
console.log(failures ? `\n${failures} FAILED, ${passes} passed (logs in ${WORK_DIR})` : `\nALL ${passes} PASSED`);
process.exit(failures ? 1 : 0);
