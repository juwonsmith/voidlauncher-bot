// End-to-end run of the real bot (dist/index.js) launching on a local fork of Robinhood Chain with DRY_RUN off.
// anvil forks the live chain, so the run uses Pons' and Bags' real contracts but spends only fork money. Telegram is a
// local fake, Postgres is a throwaway PGlite, Pinata uploads go to the fake, and patch-fetch.cjs refuses every other
// request that would leave this machine. The bot runs from a temp folder, so the repo's .env is never loaded.
//
// Covers: Robinhood wallets; a launch refused for an empty wallet; Pons launches with and without an initial buy; Pons
// fee claims; a personal launch; Bags-on-Robinhood launches (ROBINHOOD_LAUNCHPAD=bags); /launchcheck.
//
// usage: npm run build, then
//   PGTEST_DIR=<folder with @electric-sql/pglite and @electric-sql/pglite-socket installed> node test/e2e/robinhood-fork.mjs
// optional: ROBINHOOD_FORK_URL (default: the public Robinhood Chain RPC), ANVIL (path to anvil)
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPublicClient, defineChain, formatEther, getAddress, http as httpTransport, parseAbi, parseEther, toHex, zeroAddress } from "viem";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOT_DIR = path.resolve(HERE, "..", "..");
const PGTEST_DIR = process.env.PGTEST_DIR;
if (!PGTEST_DIR) throw new Error("Set PGTEST_DIR to a folder with @electric-sql/pglite and @electric-sql/pglite-socket installed.");
const fromPgTest = (entry) => import(pathToFileURL(path.join(PGTEST_DIR, "node_modules", entry)).href);
const { PGlite } = await fromPgTest("@electric-sql/pglite/dist/index.js");
const { PGLiteSocketServer } = await fromPgTest("@electric-sql/pglite-socket/dist/index.js");
const DIST = path.join(BOT_DIR, process.env.E2E_DIST ?? "dist");

const FORK_URL = process.env.ROBINHOOD_FORK_URL ?? "https://rpc.mainnet.chain.robinhood.com";
const PONS_FACTORY = getAddress("0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e");
const PONS_FEE_ESCROW = getAddress("0xd3AFEB2a57f70eF218Aa82451c51B2fb0416Ac9e");
const ANVIL_EXE = path.join(os.homedir(), ".foundry", "bin", process.platform === "win32" ? "anvil.exe" : "anvil");
const ANVIL_BIN = process.env.ANVIL ?? (fs.existsSync(ANVIL_EXE) ? ANVIL_EXE : "anvil");

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-robinhood-fork-"));
const TELEGRAM_PORT = 8491;
const DB_PORT = 5844;
const ANVIL_PORT = 8556;
const ANVIL_URL = `http://127.0.0.1:${ANVIL_PORT}`;
const DEAD_RPC = "http://127.0.0.1:9";
const FAKE = `http://127.0.0.1:${TELEGRAM_PORT}`;
const IMAGE_URL = `${FAKE}/image.png`;

const GROUP = -100888;
const U = { owner: 2000, admin: 2001, creator: 2002, member: 2003, configuredAdmin: 1000 };
const MEMBERS = new Map([
  [
    GROUP,
    new Map([
      [U.owner, "creator"],
      [U.admin, "administrator"],
      [U.creator, "member"],
      [U.member, "member"]
    ])
  ]
]);
const EXPECTED_ERRORS = new Set(["launch_job_failed"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Math.floor(Date.now() / 1000);

let failures = 0;
let passes = 0;
const check = (name, ok, detail = "") => {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${String(detail).replace(/\s+/g, " ").slice(0, 220)})` : ""}`);
};
const plain = (html) => html.replace(/<[^>]+>/g, "").replace(/&#\d+;/g, "").replace(/&amp;/g, "&").trim();
const looksBroken = (text) => /\bundefined\b|\bNaN\b|\[object Object\]/.test(text);

// ---------- Chain ----------
const chain = defineChain({
  id: 4663,
  name: "Robinhood fork",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [ANVIL_URL] } }
});
const pub = createPublicClient({ chain, transport: httpTransport(ANVIL_URL, { timeout: 120_000 }) });
const rpc = (method, params) => pub.request({ method, params });
const ponsAbi = parseAbi([
  "struct LaunchedToken { address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold; uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists; }",
  "function getLaunchedToken(address token) view returns (LaunchedToken)",
  "function quoteFeeBalance() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)"
]);
const read = (address, functionName, args = []) => pub.readContract({ address, abi: ponsAbi, functionName, args });
const ethOf = (address) => pub.getBalance({ address });
const setEth = (address, eth) => rpc("anvil_setBalance", [address, toHex(parseEther(String(eth)))]);

// ---------- Fake Telegram Bot API, image host and Pinata ----------
const calls = [];
let queue = [];
let poll;
let nextUpdateId = 1;
let nextMessageId = 5000;
let nextCallbackId = 1;
let pins = 0;
const badHtml = [];

const reply = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const ok = (res, result) => reply(res, 200, { ok: true, result });
const bad = (res, description) => reply(res, 400, { ok: false, error_code: 400, description });
const chatOf = (id) => {
  const n = Number(id);
  return MEMBERS.has(n) ? { id: n, type: "supergroup", title: `Group ${n}` } : { id: n, type: "private", first_name: "User" };
};
function htmlProblem(text) {
  if (typeof text !== "string") return undefined;
  for (const tag of ["b", "i", "u", "s", "code", "pre", "a"]) {
    const opened = (text.match(new RegExp(`<${tag}(\\s[^>]*)?>`, "g")) ?? []).length;
    const closed = (text.match(new RegExp(`</${tag}>`, "g")) ?? []).length;
    if (opened !== closed) return `<${tag}> opened ${opened}, closed ${closed}`;
  }
  return /<(?![/a-z])/i.test(text) ? "a bare <" : undefined;
}

const png = Buffer.alloc(64);
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
png.write("IHDR", 12, "latin1");
png.writeUInt32BE(512, 16);
png.writeUInt32BE(512, 20);

function flushPoll() {
  if (!poll) return;
  const pending = queue.filter((update) => update.update_id >= poll.offset);
  if (pending.length === 0) return;
  const { res } = poll;
  poll = undefined;
  ok(res, pending);
}

const telegram = http.createServer(async (req, res) => {
  const route = req.url.split("?")[0];
  if (route === "/image.png") {
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(png);
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  if (route === "/pinata") return reply(res, 200, { data: { cid: `bafkreie2erobinhoodpin${++pins}` } });
  const method = route.split("/").pop();
  const payload = body ? JSON.parse(body) : {};
  const call = { method, payload };
  if (method !== "getUpdates") calls.push(call);

  const text = payload.text ?? payload.caption;
  if (["sendMessage", "editMessageText", "sendPhoto"].includes(method) && payload.parse_mode === "HTML") {
    const problem = htmlProblem(text);
    if (problem) {
      call.failed = true;
      badHtml.push(`${method}: ${problem}: ${String(text).slice(0, 120)}`);
      return bad(res, `Bad Request: can't parse entities: ${problem}`);
    }
  }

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
    case "sendPhoto":
      call.result = { message_id: ++nextMessageId, date: now(), chat: chatOf(payload.chat_id), text };
      return ok(res, call.result);
    case "editMessageText":
      return ok(res, { message_id: payload.message_id, date: now(), chat: chatOf(payload.chat_id), text });
    case "getChatMember": {
      const members = MEMBERS.get(Number(payload.chat_id));
      if (!members) return bad(res, "Bad Request: chat not found");
      return ok(res, { status: members.get(Number(payload.user_id)) ?? "left", user: { id: Number(payload.user_id), is_bot: false, first_name: "User" } });
    }
    case "getChat":
      return MEMBERS.has(Number(payload.chat_id)) ? ok(res, chatOf(payload.chat_id)) : bad(res, "Bad Request: chat not found");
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
      chat: chatOf(chatId),
      from: user(from),
      text,
      ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {})
    }
  });
  return mark;
}
function tap(from, chatId, data, { messageId } = {}) {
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
        chat: chatOf(chatId),
        text: "card",
        reply_markup: { inline_keyboard: [[{ text: "button", callback_data: data }]] }
      }
    }
  });
  return mark;
}
async function waitFor(mark, predicate, label, timeoutMs = 60_000) {
  const deadlineAt = Date.now() + timeoutMs;
  while (Date.now() < deadlineAt) {
    const found = calls.slice(mark).find(predicate);
    if (found) return found;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const messageTo = (chatId, includes) => (c) =>
  c.method === "sendMessage" && !c.failed && Number(c.payload.chat_id) === chatId && (!includes || c.payload.text.includes(includes));
const buttons = (call) => (call.payload.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data).filter(Boolean);
const say = async (from, chatId, text, timeoutMs) =>
  (await waitFor(sendText(from, chatId, text), messageTo(chatId), `a reply to ${text.split("\n")[0]}`, timeoutMs)).payload.text;

async function scenario(name, run) {
  console.log(`\n--- ${name}`);
  try {
    await run();
  } catch (error) {
    check(name, false, error.message);
  }
}

// ---------- Bot flows ----------
const ideaText = (name, symbol, extra = "") =>
  `/idea robinhood\nName: ${name}\nSymbol: ${symbol}\nDescription: A Robinhood fork test coin.\nImage: ${IMAGE_URL}${extra ? `\n${extra}` : ""}`;
async function submitApproved(name, symbol, extra, from = U.creator) {
  const answer = await waitFor(sendText(from, GROUP, ideaText(name, symbol, extra)), messageTo(GROUP), `idea ${name}`);
  const id = Number(answer.payload.text.match(/(?<!&)#(\d+)/)?.[1]);
  if (!answer.payload.text.includes("Proposal Submitted") || !id) throw new Error(`idea ${name} was refused: ${plain(answer.payload.text)}`);
  const approved = await say(U.admin, GROUP, `/approve ${id}`);
  if (!approved.includes("Approved")) throw new Error(`could not approve #${id}: ${plain(approved)}`);
  return id;
}
async function launch(id, { by = U.admin, mode = "group" } = {}) {
  const command = mode === "group" ? `/launchgroup ${id}` : `/launchme ${id}`;
  const card = await waitFor(
    sendText(by, GROUP, command),
    (c) => messageTo(GROUP)(c) && (c.payload.text.includes("Confirm Launch Spend") || c.payload.text.includes("Could not process")),
    `the spend card for #${id}`,
    180_000
  );
  if (!card.payload.text.includes("Confirm Launch Spend")) return { card: card.payload.text, refused: card.payload.text };
  const go = tap(by, GROUP, `confirm_launch:${mode}:${id}`, { messageId: card.result.message_id });
  const done = await waitFor(
    go,
    (c) => messageTo(GROUP)(c) && (c.payload.text.includes("Launched ") || /Launch job #\d+ failed/.test(c.payload.text)),
    `the launch of #${id}`,
    420_000
  );
  const token = done.payload.text.match(/CA: <code>(0x[0-9a-fA-F]{40})<\/code>/)?.[1];
  return token
    ? { card: card.payload.text, done: done.payload.text, token: getAddress(token) }
    : { card: card.payload.text, refused: done.payload.text };
}
async function walletOf(command, from, chatId) {
  const text = await say(from, chatId, command, 120_000);
  const address = text.match(/0x[0-9a-fA-F]{40}/)?.[0];
  if (!address) throw new Error(`no address in ${command}: ${plain(text)}`);
  return { address: getAddress(address), text };
}
const tokenBalance = (token, owner) => read(token, "balanceOf", [owner]);

// ---------- Run ----------
const env = {
  ...process.env,
  BOT_DIR,
  FAKE_TELEGRAM_ROOT: FAKE,
  FAKE_PINATA_URL: `${FAKE}/pinata`,
  TELEGRAM_BOT_TOKEN: "123456:E2E-TEST",
  ADMIN_TELEGRAM_IDS: String(U.configuredAdmin),
  ALLOW_GROUP_ADMINS: "true",
  DATABASE_URL: `postgres://postgres@127.0.0.1:${DB_PORT}/postgres`,
  DATABASE_POOL_MAX: "1",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"),
  DRY_RUN: "false",
  SOLANA_RPC_URL: DEAD_RPC,
  ROBINHOOD_RPC_URL: ANVIL_URL,
  ELYSIUM_RPC_URL: DEAD_RPC,
  ELYSIUM_FACTORY: "",
  ELYSIUM_ROUTER: "",
  PINATA_JWT: "e2e-not-a-real-key",
  LAUNCH_JOB_MAX_ATTEMPTS: "1",
  RATE_LIMIT_MAX_UPDATES: "2000",
  ALLOW_PRIVATE_IMAGE_URLS: "true",
  MAX_IMAGE_BYTES: "100000",
  IMAGE_DOWNLOAD_TIMEOUT_MS: "5000",
  LOG_DIR: WORK_DIR
};
for (const name of ["HEALTHCHECK_PORT", "PUMPFUN_SIGNER_PRIVATE_KEY", "PUMPPORTAL_API_KEY", "BAGS_API_KEY", "DEXSCREENER_API_KEY", "ROBINHOOD_PLATFORM_TREASURY_WALLET"]) {
  delete env[name];
}

console.log(`forking ${FORK_URL} with ${ANVIL_BIN}`);
const anvil = spawn(
  ANVIL_BIN,
  ["--fork-url", FORK_URL, "--port", String(ANVIL_PORT), "--chain-id", "4663", "--retries", "15", "--timeout", "90000", "--silent"],
  { stdio: ["ignore", "pipe", "pipe"] }
);
// Children don't die with this process on Windows, so a run that throws still takes the fork and the bot down with it.
const children = [anvil];
process.on("exit", () => children.forEach((child) => child.kill()));
const anvilLog = fs.createWriteStream(path.join(WORK_DIR, "anvil.log"));
anvil.stdout.pipe(anvilLog);
anvil.stderr.pipe(anvilLog);
for (let i = 0; ; i++) {
  try {
    await rpc("eth_chainId", []);
    break;
  } catch {
    if (i > 120) throw new Error("anvil did not start");
    await sleep(500);
  }
}
// Robinhood Chain is an Arbitrum Orbit chain: its headers have no blob gas fields, which anvil needs to run calls.
await rpc("evm_mine", []);
console.log(`fork ready at block ${await pub.getBlockNumber()}`);

const pglite = await PGlite.create();
const database = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: "127.0.0.1" });
await database.start();
await new Promise((resolve) => telegram.listen(TELEGRAM_PORT, "127.0.0.1", resolve));

const crashes = [];
async function startBot(extraEnv, label) {
  const mark = calls.length;
  queue = [];
  const child = spawn(
    process.execPath,
    ["--require", path.join(HERE, "patch-telegram.cjs"), "--require", path.join(HERE, "patch-fetch.cjs"), path.join(DIST, "index.js")],
    { cwd: WORK_DIR, env: { ...env, ...extraEnv } }
  );
  children.push(child);
  const log = fs.createWriteStream(path.join(WORK_DIR, `bot-${label}.log`));
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  child.on("exit", (code) => {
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

let bot = await startBot({ ROBINHOOD_LAUNCHPAD: "pons" }, "pons");
console.log(`bot started (DRY_RUN=false, Pons on the Robinhood fork; logs in ${WORK_DIR})`);

let groupWallet;
let ponsCoin;

await scenario("wallets", async () => {
  const group = await walletOf("/rhgroupwallet", U.admin, GROUP);
  groupWallet = group.address;
  check("/rhgroupwallet shows the group's EVM wallet", Boolean(groupWallet), plain(group.text));
  check("...with its ETH balance on Robinhood Chain", /ETH/.test(group.text) && !looksBroken(group.text), plain(group.text));
  const balance = await say(U.admin, GROUP, "/rhgroupbalance", 120_000);
  check("/rhgroupbalance answers", /ETH/.test(balance) && !looksBroken(balance), plain(balance));
  const mine = await walletOf("/rhmywallet", U.creator, U.creator);
  check("/rhmywallet shows a personal wallet that isn't the group's", mine.address !== groupWallet, mine.address);
});

await scenario("an empty wallet is refused", async () => {
  const id = await submitApproved("Empty Hood", "EHOOD", "DevBuyEth: 0.01");
  const result = await launch(id);
  check("an empty group wallet is refused before anything is sent", Boolean(result.refused) && /ETH/.test(plain(result.refused)), plain(result.refused ?? result.done));
});

await scenario("a Pons launch with an initial buy", async () => {
  await setEth(groupWallet, 1);
  // Big enough that its 1% fee is worth more than the gas to claim it (a 0.01 ETH buy's fee isn't).
  const id = await submitApproved("Fork Pons", "FPONS", "DevBuyEth: 0.2");
  const before = await ethOf(groupWallet);
  const result = await launch(id);
  check("the spend card shows the cost", /ETH/.test(result.card) && !looksBroken(result.card), plain(result.card));
  if (!result.token) throw new Error(`launch failed: ${plain(result.refused)}`);
  ponsCoin = result.token;
  check("the bot says it launched on Pons", /Launched Fork Pons \(\$FPONS\) on Pons \(Robinhood Chain\)/.test(result.done), plain(result.done));
  check("the launch message links Blockscout", result.done.includes("robinhoodchain.blockscout.com"), plain(result.done));
  const launched = await read(PONS_FACTORY, "getLaunchedToken", [ponsCoin]);
  check("Pons knows the coin", launched.exists);
  check("the group wallet gets the creator fees", launched.creatorFeeRecipient === groupWallet, launched.creatorFeeRecipient);
  check("the initial buy landed in the group wallet", (await tokenBalance(ponsCoin, groupWallet)) > 0n);
  const spent = before - (await ethOf(groupWallet));
  check("it cost the initial buy, Pons' fee and a little gas", spent > parseEther("0.2") && spent < parseEther("0.21"), formatEther(spent));
});

await scenario("a Pons launch with no initial buy", async () => {
  const id = await submitApproved("Fork Bare", "FBARE", "DevBuyEth: 0");
  const result = await launch(id);
  if (!result.token) throw new Error(`launch failed: ${plain(result.refused)}`);
  check("the bot launches it", /on Pons/.test(result.done), plain(result.done));
  check("the group wallet holds none of it", (await tokenBalance(result.token, groupWallet)) === 0n);
});

await scenario("claiming Pons fees", async () => {
  if (!ponsCoin) throw new Error("no Pons launch to claim from");
  const launched = await read(PONS_FACTORY, "getLaunchedToken", [ponsCoin]);
  const waiting = await read(launched.curve, "quoteFeeBalance");
  const mark = sendText(U.admin, GROUP, "/claimfees");
  const status = await waitFor(
    mark,
    (c) => c.method === "editMessageText" && Number(c.payload.chat_id) === GROUP && !c.payload.text.includes("Checking"),
    "the fee status",
    240_000
  );
  check("/claimfees shows Pons", /Pons/.test(status.payload.text) && !looksBroken(status.payload.text), plain(status.payload.text));
  if (waiting === 0n) {
    check("with no fees yet, there's nothing to claim", !buttons(status).includes(`claim_fees:group:${GROUP}`), buttons(status).join(" "));
    return;
  }
  check("fees from the initial buy are waiting, with a Claim button", buttons(status).includes(`claim_fees:group:${GROUP}`), `${formatEther(waiting)} ETH; ${buttons(status).join(" ")}`);
  const before = await ethOf(groupWallet);
  const result = await waitFor(
    tap(U.admin, GROUP, `claim_fees:group:${GROUP}`),
    (c) => messageTo(GROUP)(c) && !c.payload.text.includes("Checking") && /claim|fees/i.test(c.payload.text),
    "the claim result",
    300_000
  );
  check("the bot reports the claim", !looksBroken(result.payload.text), plain(result.payload.text));
  check("the escrow paid the group wallet", (await read(PONS_FEE_ESCROW, "balanceOf", [groupWallet])) === 0n);
  check("the curve's fees were swept", (await read(launched.curve, "quoteFeeBalance")) === 0n);
  const gained = (await ethOf(groupWallet)) - before;
  check("the group wallet's ETH went up", gained > 0n, formatEther(gained));
});

await scenario("a personal launch", async () => {
  const mine = await walletOf("/rhmywallet", U.creator, U.creator);
  await setEth(mine.address, 1);
  const id = await submitApproved("Fork Hood Mine", "FHMINE", "DevBuyEth: 0.005");
  const result = await launch(id, { by: U.creator, mode: "personal" });
  if (!result.token) throw new Error(`launch failed: ${plain(result.refused)}`);
  check("the idea's creator launches it from their own wallet", (await tokenBalance(result.token, mine.address)) > 0n);
  check("...and the group wallet isn't touched", (await tokenBalance(result.token, groupWallet)) === 0n);
});

await stopBot(bot);
bot = await startBot({ ROBINHOOD_LAUNCHPAD: "bags" }, "bags");
console.log("bot restarted with ROBINHOOD_LAUNCHPAD=bags");

await scenario("a Bags launch on Robinhood Chain", async () => {
  await setEth(groupWallet, 1);
  const id = await submitApproved("Fork Bags Hood", "FBHOOD", "DevBuyEth: 0.005");
  const result = await launch(id);
  if (!result.token) throw new Error(`launch failed: ${plain(result.refused)}`);
  check("the bot says it launched on Robinhood Chain", /Launched Fork Bags Hood \(\$FBHOOD\) on Robinhood Chain\./.test(result.done), plain(result.done));
  check("the initial buy landed in the group wallet", (await tokenBalance(result.token, groupWallet)) > 0n);
});

await scenario("/launchcheck", async () => {
  const text = await say(U.configuredAdmin, U.configuredAdmin, "/launchcheck", 120_000);
  check("/launchcheck reports Robinhood Chain", /Robinhood/.test(text) && !looksBroken(text), plain(text));
});

// ---------- What the bot logged ----------
await stopBot(bot);
const errorLog = path.join(WORK_DIR, "error.jsonl");
const errors = fs.existsSync(errorLog)
  ? fs.readFileSync(errorLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  : [];
const unexpected = errors.filter((entry) => !EXPECTED_ERRORS.has(entry.event));
console.log(`\nbot error log: ${errors.length} entries, ${unexpected.length} unexpected (logs in ${WORK_DIR})`);
for (const entry of unexpected.slice(0, 12)) console.log(`  ${entry.event}: ${String(entry.error ?? "").slice(0, 240)}`);
check("the bot logged no unexpected errors", unexpected.length === 0, unexpected.map((entry) => entry.event).join(","));
check("every message the bot sent was valid Telegram HTML", badHtml.length === 0, badHtml.join(" | "));
const brokenText = calls.filter((c) => ["sendMessage", "editMessageText"].includes(c.method) && looksBroken(String(c.payload.text ?? "")));
check("no message showed undefined, NaN or [object Object]", brokenText.length === 0, brokenText.map((c) => plain(c.payload.text)).join(" | "));
check("the bot never crashed", crashes.length === 0, crashes.join("; "));

anvil.kill();
telegram.close();
await database.stop();
await pglite.close();
console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nALL ${passes} PASSED`);
process.exit(failures ? 1 : 0);
