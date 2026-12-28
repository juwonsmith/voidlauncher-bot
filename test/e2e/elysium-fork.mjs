// End-to-end run of the real bot (dist/index.js) launching on a local fork of Elysium with DRY_RUN off.
// anvil forks the live chain, so the run uses the deployed launchpad contracts, the canonical PoolManager and the real
// HYPE/USDC pool, but spends only fork money. Telegram is a local fake, Postgres is a throwaway PGlite, Pinata uploads go
// to the fake, and patch-fetch.cjs refuses every other request that would leave this machine. The bot runs from a temp
// folder, so the repo's .env (production settings) is never loaded.
//
// Covers: Elysium wallets; launch refusals (empty wallet, an initial buy over the 10% cap, a pair with no HYPE pool, a
// garbage pair, a blocked pair, a paused launchpad); launches paired with HYPE, USDC, an earlier launch and a token the
// launchpad has never seen (which the bot registers first); an RPC that fails during a launch, which must never launch or
// swap twice; trading through the router (sniper tax, then normal fees);
// claiming creator fees and holder rewards; a personal launch; /launchcheck.
//
// usage: npm run build, then
//   PGTEST_DIR=<folder with @electric-sql/pglite and @electric-sql/pglite-socket installed> node test/e2e/elysium-fork.mjs
// optional:
//   ELYSIUM_FORK_URL       chain to fork (default: the public Elysium RPC)
//   ELYSIUM_FACTORY/ROUTER deployed launchpad (default: the live deployment)
//   ELYSIUM_CONTRACTS_OUT  the launchpad repo's forge `out/` folder; its MockERC20 and LiquidityHelper builds make the
//                          "token the launchpad has never seen" cases. Without it those cases are skipped, not failed.
//   ANVIL                  path to anvil (default: ~/.foundry/bin/anvil)
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  formatEther,
  getAddress,
  http as httpTransport,
  keccak256,
  parseAbi,
  parseEther,
  toHex,
  zeroAddress
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOT_DIR = path.resolve(HERE, "..", "..");
const PGTEST_DIR = process.env.PGTEST_DIR;
if (!PGTEST_DIR) throw new Error("Set PGTEST_DIR to a folder with @electric-sql/pglite and @electric-sql/pglite-socket installed.");
const fromPgTest = (entry) => import(pathToFileURL(path.join(PGTEST_DIR, "node_modules", entry)).href);
const { PGlite } = await fromPgTest("@electric-sql/pglite/dist/index.js");
const { PGLiteSocketServer } = await fromPgTest("@electric-sql/pglite-socket/dist/index.js");
const DIST = path.join(BOT_DIR, process.env.E2E_DIST ?? "dist");

const FORK_URL = process.env.ELYSIUM_FORK_URL ?? "https://rpc.elysium.kinetiq.xyz";
const FIRST_FACTORY = "0x9A5b6E0F7a2b7d98b8B55130961ebb45a0Bc13db";
const FACTORY = getAddress(process.env.ELYSIUM_FACTORY ?? FIRST_FACTORY);
const ROUTER = getAddress(process.env.ELYSIUM_ROUTER ?? "0x4a0Ac4527dBFC44f9d2E85b9E63b3c211De37cA6");
const POOL_MANAGER = getAddress("0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1");
const USDC = getAddress("0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65");
const CONTRACTS_OUT = process.env.ELYSIUM_CONTRACTS_OUT ?? path.join(os.homedir(), "Desktop", "elysium-pairs", "contracts", "out");
const ANVIL_BIN =
  process.env.ANVIL ??
  (fs.existsSync(path.join(os.homedir(), ".foundry", "bin", process.platform === "win32" ? "anvil.exe" : "anvil"))
    ? path.join(os.homedir(), ".foundry", "bin", process.platform === "win32" ? "anvil.exe" : "anvil")
    : "anvil");

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-elysium-fork-"));
const TELEGRAM_PORT = 8391;
const DB_PORT = 5744;
const ANVIL_PORT = 8546;
const ANVIL_URL = `http://127.0.0.1:${ANVIL_PORT}`;
// The bot reaches the fork through a relay, which can cut the connection the way a real RPC outage does.
const RELAY_PORT = 8547;
const DEAD_RPC = "http://127.0.0.1:9";
const FAKE = `http://127.0.0.1:${TELEGRAM_PORT}`;
const IMAGE_URL = `${FAKE}/image.png`;
// anvil's first well-known dev key. It only ever holds fork money.
const TRADER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

const GROUP = -100777;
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
// Errors this run causes on purpose (refused launches). Anything else in the bot's error log fails it.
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
  id: 99901,
  name: "Elysium fork",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [ANVIL_URL] } }
});
const pub = createPublicClient({ chain, transport: httpTransport(ANVIL_URL, { timeout: 120_000 }) });
const trader = privateKeyToAccount(TRADER_KEY);
const traderWallet = createWalletClient({ account: trader, chain, transport: httpTransport(ANVIL_URL, { timeout: 120_000 }) });
const rpc = (method, params) => pub.request({ method, params });

const poolKeyType = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";
const factoryAbi = parseAbi([
  "function isLaunch(address) view returns (bool)",
  `function poolKeyOf(address) view returns (${poolKeyType})`,
  "function paused() view returns (bool)",
  "function setPaused(bool)",
  "function registry() view returns (address)",
  "function vault() view returns (address)",
  "function hook() view returns (address)",
  "function owner() view returns (address)",
  "function SUPPLY() view returns (uint256)"
]);
const registryAbi = parseAbi([
  "function statusOf(address) view returns (uint8)",
  "function isAllowed(address) view returns (bool)",
  "function setStatus(address, uint8)",
  "function owner() view returns (address)"
]);
const vaultAbi = parseAbi([
  "function creatorBalance(bytes32) view returns (uint256)",
  "function pendingHolder(address, address[]) view returns (uint256[])",
  "function protocolBalance(address) view returns (uint256)"
]);
const hookAbi = parseAbi(["function currentFeeBps(bytes32, bool) view returns (uint256)"]);
const routerAbi = parseAbi([
  `function swapExactIn(address input, ${poolKeyType}[] path, uint256 amountIn, uint256 minOut, address to, uint256 deadline) payable`
]);
const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function symbol() view returns (string)",
  "function initialize(string, string, uint8)"
]);
const poolManagerAbi = parseAbi([`function initialize(${poolKeyType} key, uint160 sqrtPriceX96) returns (int24)`]);
const helperAbi = parseAbi([`function modify(${poolKeyType} key, int24 lower, int24 upper, int256 liquidity)`]);

const poolIdOf = (key) =>
  keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]
    )
  );
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const hypeOf = (address) => pub.getBalance({ address });
const tokenBalance = (token, address) => read(token, erc20Abi, "balanceOf", [address]);
const setHype = (address, hype) => rpc("anvil_setBalance", [address, toHex(parseEther(String(hype)))]);
async function send(wallet, request) {
  const hash = await wallet.writeContract({ chain, ...request });
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error(`${request.functionName} reverted`);
  return receipt;
}
async function deadline() {
  return (await pub.getBlock()).timestamp + 600n;
}
async function warp(seconds) {
  await rpc("evm_increaseTime", [toHex(seconds)]);
  await rpc("evm_mine", []);
}
/** Runs `fn` as the launchpad's owner on the fork. */
async function asOwner(owner, fn) {
  await rpc("anvil_impersonateAccount", [owner]);
  await setHype(owner, 10);
  try {
    return await fn(createWalletClient({ account: owner, chain, transport: httpTransport(ANVIL_URL, { timeout: 120_000 }) }));
  } finally {
    await rpc("anvil_stopImpersonatingAccount", [owner]);
  }
}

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
/** What Telegram rejects in HTML parse mode: tags that don't close, and a bare "<". */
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
  if (route === "/pinata") return reply(res, 200, { data: { cid: `bafkreie2eforkpin${++pins}` } });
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
  `/idea elysium\nName: ${name}\nSymbol: ${symbol}\nDescription: An Elysium fork test coin.\nImage: ${IMAGE_URL}${extra ? `\n${extra}` : ""}`;

/** Submits an idea and returns its id, or the bot's refusal. */
async function submit(from, name, symbol, extra) {
  const mark = sendText(from, GROUP, ideaText(name, symbol, extra));
  const answer = await waitFor(mark, messageTo(GROUP), `idea ${name}`);
  const id = Number(answer.payload.text.match(/(?<!&)#(\d+)/)?.[1]);
  return answer.payload.text.includes("Proposal Submitted") && id ? { id, card: answer.payload.text } : { refused: answer.payload.text };
}
async function submitApproved(name, symbol, extra, from = U.creator) {
  const idea = await submit(from, name, symbol, extra);
  if (!idea.id) throw new Error(`idea ${name} was refused: ${plain(idea.refused)}`);
  const approved = await say(U.admin, GROUP, `/approve ${idea.id}`);
  if (!approved.includes("Approved")) throw new Error(`could not approve #${idea.id}: ${plain(approved)}`);
  return idea.id;
}
/**
 * /launchgroup (or /launchme) and the confirm button. Returns the spend card, and either the launch message and the new
 * coin's address, or the refusal (on the card's request or from the job).
 */
async function launch(id, options = {}) {
  const result = await launchOnce(id, options);
  if (result.token && (options.mode ?? "group") === "group") groupCoins.push(result.token);
  return result;
}
async function launchOnce(id, { by = U.admin, mode = "group" } = {}) {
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
    (c) => messageTo(GROUP)(c) && (c.payload.text.includes("Launched ") || /Launch job #\d+ failed|may have launched/.test(c.payload.text)),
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

// ---------- The relay ----------
/** Decides per request: undefined passes the fork's answer on, "drop" answers 503, "unknown" answers a null result. */
let outage = () => undefined;
const relay = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { id, method } = JSON.parse(body);
  // The request reaches the chain either way unless the outage started before it: only the answer gets lost.
  const before = outage(method, "before");
  if (before === "drop") return res.writeHead(503).end();
  const answer = await fetch(ANVIL_URL, { method: "POST", headers: { "content-type": "application/json" }, body });
  const text = await answer.text();
  const after = outage(method, "after");
  if (after === "drop") return res.writeHead(503).end();
  res.writeHead(200, { "content-type": "application/json" });
  res.end(after === "unknown" ? JSON.stringify({ jsonrpc: "2.0", id, result: null }) : text);
});
await new Promise((resolve) => relay.listen(RELAY_PORT, "127.0.0.1", resolve));
const sentBy = (address) => pub.getTransactionCount({ address });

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
  ROBINHOOD_RPC_URL: DEAD_RPC,
  ELYSIUM_RPC_URL: `http://127.0.0.1:${RELAY_PORT}`,
  ELYSIUM_FACTORY: FACTORY,
  ELYSIUM_ROUTER: ROUTER,
  PINATA_JWT: "e2e-not-a-real-key",
  LAUNCH_JOB_MAX_ATTEMPTS: "3",
  LAUNCH_RETRY_DELAY_MS: "1000",
  RATE_LIMIT_MAX_UPDATES: "2000",
  ALLOW_PRIVATE_IMAGE_URLS: "true",
  MAX_IMAGE_BYTES: "100000",
  IMAGE_DOWNLOAD_TIMEOUT_MS: "5000",
  LOG_DIR: WORK_DIR
};
for (const name of ["HEALTHCHECK_PORT", "PUMPFUN_SIGNER_PRIVATE_KEY", "PUMPPORTAL_API_KEY", "BAGS_API_KEY", "DEXSCREENER_API_KEY"]) delete env[name];

console.log(`forking ${FORK_URL} with ${ANVIL_BIN}`);
const anvil = spawn(
  ANVIL_BIN,
  ["--fork-url", FORK_URL, "--port", String(ANVIL_PORT), "--chain-id", "99901", "--retries", "15", "--timeout", "90000", "--silent"],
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
// Elysium is an Arbitrum Orbit chain: its block headers have no blob gas fields, and anvil can't run calls against them.
// One local block gives "latest" a header anvil built itself.
await rpc("evm_mine", []);
console.log(`fork ready at block ${await pub.getBlockNumber()}`);

const pglite = await PGlite.create();
const database = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: "127.0.0.1" });
await database.start();
await new Promise((resolve) => telegram.listen(TELEGRAM_PORT, "127.0.0.1", resolve));

// The fork downloads every storage slot the first time it's read, so the bot's first look at the HYPE/USDC pools takes
// minutes here (about 12 seconds on the real chain). Do that look once before the bot starts.
const warmStart = Date.now();
const warmUp = `
  const { planElysiumLaunch } = await import(process.argv[1]);
  for (let attempt = 1; ; attempt++) {
    try { await planElysiumLaunch({ id: 0, launchpad: "elysium", name: "Warm", symbol: "WARM", pairAsset: "USDC", devBuyEth: 0.1 }); process.exit(0); }
    catch (error) { if (attempt >= 8) { console.error(error.message.slice(0, 300)); process.exit(1); } }
  }`;
await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", warmUp, pathToFileURL(path.join(DIST, "launchpads", "elysium.js")).href], {
    cwd: WORK_DIR,
    env,
    stdio: ["ignore", "ignore", "inherit"]
  });
  children.push(child);
  child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("couldn't load the HYPE/USDC pools into the fork"))));
});
console.log(`fork warmed up in ${Math.round((Date.now() - warmStart) / 1000)} s`);

const crashes = [];
const bot = spawn(
  process.execPath,
  ["--require", path.join(HERE, "patch-telegram.cjs"), "--require", path.join(HERE, "patch-fetch.cjs"), path.join(DIST, "index.js")],
  { cwd: WORK_DIR, env }
);
children.push(bot);
const botLog = fs.createWriteStream(path.join(WORK_DIR, "bot.log"));
bot.stdout.pipe(botLog);
bot.stderr.pipe(botLog);
bot.on("exit", (code) => {
  if (!bot.stopping) crashes.push(String(code));
});
await waitFor(0, (c) => c.method === "setMyCommands", "the bot to start", 280_000);
await sleep(1500);
console.log(`bot started (DRY_RUN=false, Elysium on the fork; logs in ${WORK_DIR})`);

const registry = await read(FACTORY, factoryAbi, "registry");
const vault = await read(FACTORY, factoryAbi, "vault");
const hook = await read(FACTORY, factoryAbi, "hook");
const supply = await read(FACTORY, factoryAbi, "SUPPLY");
const factoryOwner = await read(FACTORY, factoryAbi, "owner");
const registryOwner = await read(registry, registryAbi, "owner");

let groupWallet;
let hypeCoin;
let hypeKey;
// Every coin the group wallet launched: /claimfees claims all of them at once.
const groupCoins = [];

await scenario("wallets", async () => {
  const group = await walletOf("/elygroupwallet", U.admin, GROUP);
  groupWallet = group.address;
  check("/elygroupwallet shows the group's EVM wallet", Boolean(groupWallet), plain(group.text));
  check("...with its HYPE balance on Elysium", /HYPE/.test(group.text) && !looksBroken(group.text), plain(group.text));
  const again = await walletOf("/elygroupwallet", U.admin, GROUP);
  check("asking again shows the same wallet", again.address === groupWallet, again.address);
  const mine = await walletOf("/elymywallet", U.creator, U.creator);
  check("/elymywallet shows a personal wallet that isn't the group's", mine.address !== groupWallet, mine.address);
});

await scenario("refusals before anything is spent", async () => {
  const id = await submitApproved("Empty Wallet", "EMPTY", "DevBuyHype: 0.1");
  const before = await hypeOf(groupWallet);
  const empty = await launch(id);
  check("an empty group wallet is refused", Boolean(empty.refused) && /needs about 0\.12/.test(plain(empty.refused)), plain(empty.refused ?? empty.done));
  check("...and spends nothing", (await hypeOf(groupWallet)) === before);

  await setHype(groupWallet, 5);
  // 10% of a $5,000 coin costs about $560, so 20 HYPE is over the cap at any HYPE price under ~$250.
  const capId = await submitApproved("Too Big", "TOOBIG", "DevBuyHype: 20");
  const cap = await launch(capId);
  check("an initial buy over 10% of supply is refused", Boolean(cap.refused) && /10% of supply/.test(plain(cap.refused)), plain(cap.refused ?? cap.done));

  const garbage = await submit(U.creator, "Garbage Pair", "GARB", "Pair: notatoken");
  if (garbage.refused) {
    check("a garbage pair is refused when the idea is sent", /Pair must be HYPE, USDC or a token address/.test(plain(garbage.refused)), plain(garbage.refused));
  } else {
    await say(U.admin, GROUP, `/approve ${garbage.id}`);
    const result = await launch(garbage.id);
    check("a garbage pair is refused at launch", Boolean(result.refused) && /Pair must be HYPE, USDC or a token address/.test(plain(result.refused)), plain(result.refused ?? result.done));
  }
});

await scenario("a launch paired with HYPE", async () => {
  await setHype(groupWallet, 5);
  const id = await submitApproved("Fork Hype", "FHYPE", "Pair: HYPE\nHolderRewards: 1%\nDevBuyHype: 0.1");
  const before = await hypeOf(groupWallet);
  const result = await launch(id);
  check("the spend card names Elysium, the pair and the start market cap", /Elysium/i.test(plain(result.card)) && /HYPE/.test(result.card) && !looksBroken(result.card), plain(result.card));
  if (!result.token) throw new Error(`launch failed: ${plain(result.refused)}`);
  hypeCoin = result.token;
  check("the bot says it launched, paired with HYPE", /Launched Fork Hype \(\$FHYPE\) on Elysium, paired with HYPE/.test(result.done), plain(result.done));
  check("the launch message links the Elysium explorer", result.done.includes("elysium.kinetiq.xyz"), plain(result.done));
  check("the factory knows the coin", await read(FACTORY, factoryAbi, "isLaunch", [hypeCoin]));
  hypeKey = await read(FACTORY, factoryAbi, "poolKeyOf", [hypeCoin]);
  check("its pool pairs it with native HYPE through the launch hook", hypeKey.currency0 === zeroAddress && hypeKey.hooks === hook, JSON.stringify(hypeKey));
  const devCoins = await tokenBalance(hypeCoin, groupWallet);
  check("the initial buy landed in the group wallet", devCoins > 0n && devCoins <= supply / 10n, formatEther(devCoins));
  const spent = before - (await hypeOf(groupWallet));
  check("it cost the initial buy plus a little gas", spent >= parseEther("0.1") && spent < parseEther("0.12"), formatEther(spent));
  const fee = await read(hook, hookAbi, "currentFeeBps", [poolIdOf(hypeKey), true]);
  check("buys pay the sniper tax right after launch", fee > 180n, `${fee} bps`);
});

await scenario("trading through the router", async () => {
  if (!hypeKey) throw new Error("no HYPE-paired coin to trade");
  const id = poolIdOf(hypeKey);
  await send(traderWallet, {
    address: ROUTER,
    abi: routerAbi,
    functionName: "swapExactIn",
    args: [zeroAddress, [hypeKey], parseEther("0.2"), 0n, trader.address, await deadline()],
    value: parseEther("0.2")
  });
  check("an early buy goes through", (await tokenBalance(hypeCoin, trader.address)) > 0n);
  const creatorAfterSnipe = await read(vault, vaultAbi, "creatorBalance", [id]);
  // Up to 30% of the 0.2 HYPE. The first deployment paid it to the creator; later ones pay it to the protocol.
  const taxed = FACTORY === FIRST_FACTORY ? creatorAfterSnipe : await read(vault, vaultAbi, "protocolBalance", [zeroAddress]);
  check(`the sniper tax goes to the ${FACTORY === FIRST_FACTORY ? "creator" : "protocol"}`, taxed > parseEther("0.004"), formatEther(taxed));

  await warp(61);
  const fee = await read(hook, hookAbi, "currentFeeBps", [id, true]);
  check("after 60 seconds buys pay the normal fee (0.3% + 0.5% + 1%)", fee === 180n, `${fee} bps`);
  await send(traderWallet, {
    address: ROUTER,
    abi: routerAbi,
    functionName: "swapExactIn",
    args: [zeroAddress, [hypeKey], parseEther("1"), 0n, trader.address, await deadline()],
    value: parseEther("1")
  });
  const coins = await tokenBalance(hypeCoin, trader.address);
  await send(traderWallet, { address: hypeCoin, abi: erc20Abi, functionName: "approve", args: [ROUTER, coins] });
  const hypeBefore = await hypeOf(trader.address);
  await send(traderWallet, {
    address: ROUTER,
    abi: routerAbi,
    functionName: "swapExactIn",
    args: [hypeCoin, [hypeKey], coins / 2n, 0n, trader.address, await deadline()]
  });
  check("a sell goes through and pays out HYPE", (await hypeOf(trader.address)) > hypeBefore - parseEther("0.01"));
  const [holderPending] = await read(vault, vaultAbi, "pendingHolder", [groupWallet, [hypeCoin]]);
  check("the group wallet, a holder, has rewards waiting", holderPending > 0n, formatEther(holderPending));
  check("the protocol fee is collecting", (await read(vault, vaultAbi, "protocolBalance", [zeroAddress])) > 0n);
});

await scenario("claiming fees", async () => {
  if (!hypeKey) throw new Error("no launch to claim from");
  const id = poolIdOf(hypeKey);
  // Every coin here is paired with HYPE, so the claim pays out in HYPE.
  let creatorPending = 0n;
  for (const coin of groupCoins) creatorPending += await read(vault, vaultAbi, "creatorBalance", [poolIdOf(await read(FACTORY, factoryAbi, "poolKeyOf", [coin]))]);
  const holderPending = (await read(vault, vaultAbi, "pendingHolder", [groupWallet, groupCoins])).reduce((sum, amount) => sum + amount, 0n);
  const mark = sendText(U.admin, GROUP, "/claimfees");
  const status = await waitFor(
    mark,
    (c) => c.method === "editMessageText" && Number(c.payload.chat_id) === GROUP && !c.payload.text.includes("Checking"),
    "the fee status",
    240_000
  );
  check("/claimfees shows the Elysium fees", /Elysium|HYPE/.test(status.payload.text) && !looksBroken(status.payload.text), plain(status.payload.text));
  check("...with a Claim button", buttons(status).includes(`claim_fees:group:${GROUP}`), buttons(status).join(" "));
  const memberTap = await waitFor(tap(U.member, GROUP, `claim_fees:group:${GROUP}`), (c) => c.method === "answerCallbackQuery", "the member's tap");
  check("a plain member can't claim", memberTap.payload.text === "Admin command only.", memberTap.payload.text);

  const before = await hypeOf(groupWallet);
  const claim = tap(U.admin, GROUP, `claim_fees:group:${GROUP}`);
  const result = await waitFor(
    claim,
    (c) => messageTo(GROUP)(c) && !c.payload.text.includes("Checking") && /claim|fees/i.test(c.payload.text),
    "the claim result",
    300_000
  );
  check("the bot reports the claim", !looksBroken(result.payload.text), plain(result.payload.text));
  const gained = (await hypeOf(groupWallet)) - before;
  check("creator fees were paid out", (await read(vault, vaultAbi, "creatorBalance", [id])) === 0n);
  let creatorLeft = 0n;
  for (const coin of groupCoins) creatorLeft += await read(vault, vaultAbi, "creatorBalance", [poolIdOf(await read(FACTORY, factoryAbi, "poolKeyOf", [coin]))]);
  check("...from every coin the group launched", creatorLeft === 0n, `${groupCoins.length} coins, ${formatEther(creatorLeft)} left`);
  const holderLeft = (await read(vault, vaultAbi, "pendingHolder", [groupWallet, groupCoins])).reduce((sum, amount) => sum + amount, 0n);
  check("holder rewards were paid out", holderLeft === 0n, formatEther(holderLeft));
  check(
    "the group wallet got both, less gas",
    gained > creatorPending + holderPending - parseEther("0.01") && gained <= creatorPending + holderPending,
    `${formatEther(gained)} vs ${formatEther(creatorPending + holderPending)}`
  );
});

await scenario("a launch paired with USDC", async () => {
  await setHype(groupWallet, 5);
  const id = await submitApproved("Fork Dollar", "FUSD", "Pair: USDC\nHolderRewards: 3%\nDevBuyHype: 0.05");
  const result = await launch(id);
  if (!result.token) throw new Error(`launch failed: ${plain(result.refused)}`);
  check("the bot says it launched, paired with USDC", /paired with USDC/.test(result.done), plain(result.done));
  const key = await read(FACTORY, factoryAbi, "poolKeyOf", [result.token]);
  check("its pool pairs it with USDC", [key.currency0, key.currency1].includes(USDC), JSON.stringify(key));
  check("the initial buy landed", (await tokenBalance(result.token, groupWallet)) > 0n);
  check("no USDC was left stranded in the wallet", (await tokenBalance(USDC, groupWallet)) < 10_000n, String(await tokenBalance(USDC, groupWallet)));
});

await scenario("an RPC outage right after the launch is sent", async () => {
  await setHype(groupWallet, 5);
  const id = await submitApproved("Fork Outage", "FOUT", "Pair: HYPE\nDevBuyHype: 0.05");
  const before = await sentBy(groupWallet);
  let cutAt;
  outage = (method, when) => {
    if (method === "eth_sendRawTransaction" && when === "after") cutAt ??= Date.now();
    return cutAt && Date.now() - cutAt < 15_000 ? "drop" : undefined;
  };
  const result = await launch(id);
  outage = () => undefined;
  check("the outage happened", Boolean(cutAt));
  check("the launch is found once the RPC is back", Boolean(result.token), plain(result.done ?? result.refused));
  check("the wallet sent one transaction", (await sentBy(groupWallet)) - before === 1, String((await sentBy(groupWallet)) - before));
});

await scenario("a launch the RPC never confirms", async () => {
  await setHype(groupWallet, 5);
  const id = await submitApproved("Fork Unknown", "FUNK", "Pair: HYPE\nDevBuyHype: 0.05");
  const before = await sentBy(groupWallet);
  outage = (method, when) => (method === "eth_getTransactionReceipt" && when === "after" ? "unknown" : undefined);
  const result = await launch(id);
  outage = () => undefined;
  check("the group is told it may have launched", /may have launched/.test(result.refused ?? ""), plain(result.refused ?? result.done));
  check("...with a link to the transaction", /href="[^"]+\/tx\/0x[0-9a-f]{64}"/.test(result.refused ?? ""));
  await sleep(12_000);
  check("the bot doesn't launch it again", (await sentBy(groupWallet)) - before === 1, String((await sentBy(groupWallet)) - before));
});

await scenario("an RPC outage after the HYPE swap", async () => {
  await setHype(groupWallet, 5);
  const id = await submitApproved("Fork Swap", "FSWP", "Pair: USDC\nDevBuyHype: 0.05");
  const before = await sentBy(groupWallet);
  let swapped = false;
  outage = (method, when) => {
    if (swapped) return "drop";
    if (method === "eth_getTransactionReceipt" && when === "after") swapped = true;
    return undefined;
  };
  const result = await launch(id);
  outage = () => undefined;
  // On a slow run the outage starts before the swap's receipt is there, and then the bot says it couldn't confirm it.
  check(
    "the group is told about the swap",
    /stopped after the bot swapped 0\.05 HYPE for USDC|swap before it was sent but couldn't be confirmed/.test(plain(result.refused ?? "")),
    plain(result.refused ?? result.done)
  );
  await sleep(12_000);
  check("the bot doesn't swap again", (await sentBy(groupWallet)) - before === 1, String((await sentBy(groupWallet)) - before));
});

await scenario("a launch paired with an earlier launch", async () => {
  if (!hypeCoin) throw new Error("no earlier launch");
  await setHype(groupWallet, 5);
  const id = await submitApproved("Fork Child", "FKID", `Pair: ${hypeCoin}\nHolderRewards: 0%\nDevBuyHype: 0.02`);
  const result = await launch(id);
  if (!result.token) throw new Error(`launch failed: ${plain(result.refused)}`);
  check("the bot says it launched, paired with the earlier coin", /paired with FHYPE/.test(result.done), plain(result.done));
  const key = await read(FACTORY, factoryAbi, "poolKeyOf", [result.token]);
  check("its pool pairs it with the earlier coin", [key.currency0, key.currency1].includes(hypeCoin), JSON.stringify(key));
  check("the initial buy landed", (await tokenBalance(result.token, groupWallet)) > 0n);
});

const artifact = (file, name) => {
  const full = path.join(CONTRACTS_OUT, file, `${name}.json`);
  if (!fs.existsSync(full)) return undefined;
  const json = JSON.parse(fs.readFileSync(full, "utf8"));
  return { abi: json.abi, bytecode: json.bytecode.object };
};
const mockToken = artifact("MockERC20.sol", "MockERC20");
const liquidityHelper = artifact("Fixture.sol", "LiquidityHelper");
async function deploy(art, args) {
  const hash = await traderWallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args });
  return getAddress((await pub.waitForTransactionReceipt({ hash, timeout: 120_000 })).contractAddress);
}
/** forge-std's MockERC20 has no public mint, so new tokens get their supply written straight into storage. */
async function newToken(name, symbol, holder, amount) {
  const token = await deploy(mockToken, []);
  await send(traderWallet, { address: token, abi: erc20Abi, functionName: "initialize", args: [name, symbol, 18] });
  // Layout: _name 0, _symbol 1, _decimals 2, _totalSupply 3, _balanceOf 4.
  const balanceSlot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [holder, 4n]));
  await rpc("anvil_setStorageAt", [token, toHex(3, { size: 32 }), toHex(amount, { size: 32 })]);
  await rpc("anvil_setStorageAt", [token, balanceSlot, toHex(amount, { size: 32 })]);
  if ((await tokenBalance(token, holder)) !== amount) throw new Error(`set up: could not give ${symbol} a supply`);
  return token;
}

let freshToken;
if (!mockToken || !liquidityHelper) {
  console.log(`\n--- tokens the launchpad has never seen: SKIPPED (no forge build at ${CONTRACTS_OUT})`);
} else {
  await scenario("a token the launchpad has never seen", async () => {
    const helper = await deploy(liquidityHelper, [POOL_MANAGER]);
    freshToken = await newToken("Fork Pair", "FPAIR", helper, parseEther("1000000"));
    const fund = await traderWallet.sendTransaction({ to: helper, value: parseEther("100") });
    await pub.waitForTransactionReceipt({ hash: fund });
    const key = { currency0: zeroAddress, currency1: freshToken, fee: 3000, tickSpacing: 60, hooks: zeroAddress };
    // 1,000 FPAIR per HYPE.
    const sqrtPriceX96 = BigInt(Math.floor(Math.sqrt(1000) * 2 ** 48)) * 2n ** 48n;
    await send(traderWallet, { address: POOL_MANAGER, abi: poolManagerAbi, functionName: "initialize", args: [key, sqrtPriceX96] });
    await send(traderWallet, { address: helper, abi: helperAbi, functionName: "modify", args: [key, -887220, 887220, 10n ** 21n] });
    check("set up: a new token with a plain HYPE pool", (await read(registry, registryAbi, "statusOf", [freshToken])) === 0);

    await setHype(groupWallet, 5);
    const id = await submitApproved("Fork Fresh", "FFRESH", `Pair: ${freshToken}\nDevBuyHype: 0`);
    const result = await launch(id);
    if (!result.token) throw new Error(`launch failed: ${plain(result.refused)}`);
    check("the bot registers the new token and launches against it", /paired with FPAIR/.test(result.done), plain(result.done));
    check("the registry now allows it", (await read(registry, registryAbi, "statusOf", [freshToken])) === 1);
    const launchedKey = await read(FACTORY, factoryAbi, "poolKeyOf", [result.token]);
    check("its pool pairs it with the new token", [launchedKey.currency0, launchedKey.currency1].includes(freshToken), JSON.stringify(launchedKey));
    check("with no initial buy, the group wallet holds none of the coin", (await tokenBalance(result.token, groupWallet)) === 0n);

    const lonely = await newToken("Lonely", "LONELY", trader.address, parseEther("1000"));
    const lonelyId = await submitApproved("Fork Lonely", "FLONE", `Pair: ${lonely}`);
    const refused = await launch(lonelyId);
    check("a token with no HYPE pool is refused with the reason", Boolean(refused.refused) && /No HYPE\/LONELY Uniswap v4 pool/.test(plain(refused.refused)), plain(refused.refused ?? refused.done));
  });

  await scenario("a blocked pair", async () => {
    if (!freshToken) throw new Error("no token to block");
    await asOwner(registryOwner, (wallet) => send(wallet, { address: registry, abi: registryAbi, functionName: "setStatus", args: [freshToken, 3] }));
    const id = await submitApproved("Fork Blocked", "FBLOCK", `Pair: ${freshToken}\nDevBuyHype: 0.01`);
    const result = await launch(id);
    check("a pair the admin blocked is refused", Boolean(result.refused) && /blocked as a paired asset/.test(plain(result.refused)), plain(result.refused ?? result.done));
    await asOwner(registryOwner, (wallet) => send(wallet, { address: registry, abi: registryAbi, functionName: "setStatus", args: [freshToken, 1] }));
  });
}

await scenario("a paused launchpad", async () => {
  const id = await submitApproved("Fork Paused", "FPAUSE", "DevBuyHype: 0.01");
  await asOwner(factoryOwner, (wallet) => send(wallet, { address: FACTORY, abi: factoryAbi, functionName: "setPaused", args: [true] }));
  try {
    const result = await launch(id);
    check("launches are refused while the launchpad is paused", Boolean(result.refused) && /paused/.test(plain(result.refused)), plain(result.refused ?? result.done));
  } finally {
    await asOwner(factoryOwner, (wallet) => send(wallet, { address: FACTORY, abi: factoryAbi, functionName: "setPaused", args: [false] }));
  }
  const retry = await launch(id);
  check("...and work again once it's unpaused", Boolean(retry.token), plain(retry.refused ?? retry.done));
});

await scenario("a personal launch", async () => {
  const mine = await walletOf("/elymywallet", U.creator, U.creator);
  await setHype(mine.address, 1);
  const id = await submitApproved("Fork Mine", "FMINE", "DevBuyHype: 0.03");
  const result = await launch(id, { by: U.creator, mode: "personal" });
  if (!result.token) throw new Error(`launch failed: ${plain(result.refused)}`);
  check("the idea's creator launches it from their own wallet", (await tokenBalance(result.token, mine.address)) > 0n);
  check("...and the group wallet isn't touched", (await tokenBalance(result.token, groupWallet)) === 0n);
});

await scenario("/launchcheck", async () => {
  const text = await say(U.configuredAdmin, U.configuredAdmin, "/launchcheck", 120_000);
  check("/launchcheck reports Elysium", /Elysium/.test(text) && !looksBroken(text), plain(text));
});

// ---------- What the bot logged ----------
bot.stopping = true;
bot.kill();
await sleep(2000);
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
