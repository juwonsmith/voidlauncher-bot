// End-to-end run of the real bot (dist/index.js) for /dexpaid: a group pays DexScreener for a token's profile through
// Bags, from its launch wallet. Telegram, Bags, DexScreener and the Solana RPC are all fakes on 127.0.0.1, and the
// database is a throwaway in-memory Postgres, so DRY_RUN can be off and the real signing path runs without anything
// reaching a chain. The bot runs from a temp folder, so the repo's .env (production settings) is never loaded.
// Plays: refusals, the wizard filled in from the group's own launch, a payment Bags builds with a hidden second
// recipient (never signed), the real payment (signed once, unchanged, reported to Bags), and DexScreener's approval.
//
// usage: npm run build, then
//   PGTEST_DIR=<folder with @electric-sql/pglite and @electric-sql/pglite-socket installed> node test/e2e/dex-paid.mjs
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
const botRequire = createRequire(path.join(BOT_DIR, "package.json"));
const { ComputeBudgetProgram, Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } = botRequire("@solana/web3.js");
const bs58 = botRequire("bs58").default ?? botRequire("bs58");
const nacl = botRequire("tweetnacl");

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-dex-paid-"));
const TELEGRAM_PORT = 8195;
const SERVICES_PORT = 8197;
const DB_PORT = 5548;
const SERVICES = `http://127.0.0.1:${SERVICES_PORT}`;
const BAGS_KEY = "e2e-bags-key";

const GROUP = "-1000000006000";
const U = { owner: 2000, admin: 2001, member: 2003, operator: 1000 };
const MEMBERS = new Map([
  [U.owner, "creator"],
  [U.admin, "administrator"],
  [U.member, "member"]
]);
const newAddress = () => Keypair.generate().publicKey.toBase58();
const TOKEN = { ours: newAddress(), evil: newAddress(), paid: newAddress(), pricey: newAddress() };
const TREASURY = newAddress();
const ATTACKER = newAddress();
const PRICE_USDC = 300;
const LAST_VALID_BLOCK_HEIGHT = 1_000;
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const usdcAccount = (owner) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), TOKEN_PROGRAM.toBuffer(), USDC.toBuffer()], ATA_PROGRAM)[0];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Math.floor(Date.now() / 1000);

let failures = 0;
let passes = 0;
const check = (name, ok, detail = "") => {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${String(detail).split("\n")[0].slice(0, 160)})` : ""}`);
};
const readBody = async (req) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
};
const sendJson = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

// ---------- Fake Telegram Bot API ----------
const calls = [];
let queue = [];
let poll;
let nextUpdateId = 1;
let nextMessageId = 5000;
let nextCallbackId = 1;
const chat = (id) =>
  String(id) === GROUP ? { id: Number(GROUP), type: "supergroup", title: "Our Group" } : { id: Number(id), type: "private", first_name: "User" };

function flushPoll() {
  if (!poll) return;
  const pending = queue.filter((update) => update.update_id >= poll.offset);
  if (pending.length === 0) return;
  const { res } = poll;
  poll = undefined;
  sendJson(res, 200, { ok: true, result: pending });
}

const telegram = http.createServer(async (req, res) => {
  const body = await readBody(req);
  const method = req.url.split("?")[0].split("/").pop();
  const payload = body ? JSON.parse(body) : {};
  const call = { method, payload };
  if (method !== "getUpdates") calls.push(call);
  const ok = (result) => {
    call.result = result;
    sendJson(res, 200, { ok: true, result });
  };

  switch (method) {
    case "getMe":
      return ok({ id: 999, is_bot: true, first_name: "VoidLauncher", username: "VoidLauncherBot" });
    case "getUpdates": {
      const offset = payload.offset ?? 0;
      queue = queue.filter((update) => update.update_id >= offset);
      poll = { res, offset };
      flushPoll();
      setTimeout(() => {
        if (poll?.res === res) {
          poll = undefined;
          sendJson(res, 200, { ok: true, result: [] });
        }
      }, 400);
      return;
    }
    case "sendMessage":
      return ok({ message_id: ++nextMessageId, date: now(), chat: chat(payload.chat_id), text: payload.text });
    case "getChatMember":
      if (String(payload.chat_id) !== GROUP) return sendJson(res, 400, { ok: false, error_code: 400, description: "Bad Request: chat not found" });
      return ok({ status: MEMBERS.get(Number(payload.user_id)) ?? "left", user: { id: Number(payload.user_id), is_bot: false, first_name: "User" } });
    default:
      return ok(true);
  }
});

const user = (id) => ({ id, is_bot: false, first_name: `User${id}`, username: `user${id}` });
function push(update) {
  queue.push({ update_id: nextUpdateId++, ...update });
  flushPoll();
}
const replyTo = (messageId, chatId) => (messageId ? { reply_to_message: { message_id: messageId, date: now(), chat: chat(chatId), text: "prompt" } } : {});
function sendText(from, chatId, text, replyToId) {
  const mark = calls.length;
  const command = text.startsWith("/") ? text.split(/\s+/)[0] : undefined;
  push({
    message: {
      message_id: ++nextMessageId,
      date: now(),
      chat: chat(chatId),
      from: user(from),
      text,
      ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {}),
      ...replyTo(replyToId, chatId)
    }
  });
  return mark;
}
function sendPhoto(from, chatId, width, height, replyToId) {
  const mark = calls.length;
  push({
    message: {
      message_id: ++nextMessageId,
      date: now(),
      chat: chat(chatId),
      from: user(from),
      photo: [
        { file_id: "small", file_unique_id: "small", width: Math.round(width / 10), height: Math.round(height / 10) },
        { file_id: "big", file_unique_id: "big", width, height }
      ],
      ...replyTo(replyToId, chatId)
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
  c.method === "sendMessage" && String(c.payload.chat_id) === String(chatId) && (!includes || c.payload.text.includes(includes));
const answer = (c) => c.method === "answerCallbackQuery";
/** A command, and the first thing the bot says back in that chat. */
const say = async (from, chatId, text, replyToId) =>
  (await waitFor(sendText(from, chatId, text, replyToId), messageTo(chatId), `a reply to ${text}`)).payload.text;
/** A button press, and the popup it answers with. */
const press = async (from, chatId, data) => (await waitFor(tap(from, chatId, data), answer, `an answer to ${data}`)).payload.text ?? "";
const buttons = (call) => (call.payload.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data).filter(Boolean);
const prompt = async (mark, includes) => waitFor(mark, messageTo(GROUP, includes), includes);

// ---------- Fake Bags, DexScreener and Solana RPC ----------
const bagsCalls = [];
const issued = new Map(); // order UUID -> { token, message: the payment message Bags built, as bytes }
const dexStatus = new Map([[TOKEN.paid, "approved"]]);
const sent = []; // signed transactions the bot sent
const blockhash = bs58.encode(crypto.randomBytes(32));

const priceFor = (token) => (token === TOKEN.pricey ? 500 : PRICE_USDC);
const payUsdc = (payer, owner, dollars) => {
  const data = Buffer.alloc(10);
  data[0] = 12; // TransferChecked
  data.writeBigUInt64LE(BigInt(dollars) * 1_000_000n, 1);
  data[9] = 6;
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: usdcAccount(payer), isSigner: false, isWritable: true },
      { pubkey: USDC, isSigner: false, isWritable: false },
      { pubkey: usdcAccount(owner), isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: false }
    ],
    data
  });
};

// Built like the payment Bags really returns (seen in an unpaid quote on 2026-11-26): a v0 transaction with a compute
// budget, a USDC transfer to Bags' USDC account, and the order id as a memo signed by the payer.
function paymentTransaction(body, orderUUID) {
  const payer = new PublicKey(body.payerWallet);
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 50_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 333_000 }),
    payUsdc(payer, TREASURY, priceFor(body.tokenAddress)),
    new TransactionInstruction({
      programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),
      keys: [{ pubkey: payer, isSigner: true, isWritable: true }],
      data: Buffer.from(orderUUID)
    })
  ];
  // A compromised API could slip in a second recipient; the bot must refuse to sign it.
  if (body.tokenAddress === TOKEN.evil) instructions.push(payUsdc(payer, ATTACKER, 50));
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions }).compileToV0Message();
  return { serialized: new VersionedTransaction(message).serialize(), message: message.serialize() };
}

const services = http.createServer(async (req, res) => {
  const url = new URL(req.url, SERVICES);
  const raw = await readBody(req);
  const body = raw ? JSON.parse(raw) : {};

  if (url.pathname.startsWith("/bags/")) {
    const route = url.pathname.slice("/bags".length);
    bagsCalls.push({ route, apiKey: req.headers["x-api-key"], body, query: Object.fromEntries(url.searchParams) });
    if (req.headers["x-api-key"] !== BAGS_KEY) return sendJson(res, 401, { success: false, error: "Unauthorized" });
    if (route === "/solana/dexscreener/order-availability") {
      const status = dexStatus.get(url.searchParams.get("tokenAddress"));
      return sendJson(res, 200, { success: true, response: { available: status !== "approved" && status !== "processing" } });
    }
    if (route === "/solana/dexscreener/create-order") {
      const orderUUID = crypto.randomUUID();
      const { serialized, message } = paymentTransaction(body, orderUUID);
      issued.set(orderUUID, { token: body.tokenAddress, message: Buffer.from(message) });
      return sendJson(res, 200, {
        success: true,
        response: {
          orderUUID,
          recipientWallet: TREASURY,
          priceUSDC: priceFor(body.tokenAddress),
          transaction: bs58.encode(serialized),
          lastValidBlockHeight: LAST_VALID_BLOCK_HEIGHT
        }
      });
    }
    if (route === "/solana/dexscreener/submit-payment") {
      const order = issued.get(body.orderUUID);
      if (!order || !sent.some((tx) => tx.signature === body.paymentSignature)) return sendJson(res, 400, { success: false, error: "Invalid order UUID or payment signature" });
      dexStatus.set(order.token, "processing");
      return sendJson(res, 200, { success: true, response: "Payment received" });
    }
    return sendJson(res, 404, { success: false, error: "no such route" });
  }

  if (url.pathname.startsWith("/dex/orders/v1/solana/")) {
    const token = url.pathname.split("/").pop();
    const status = dexStatus.get(token);
    return sendJson(res, 200, {
      orders: status ? [{ chainId: "solana", tokenAddress: token, type: "tokenProfile", status, paymentTimestamp: Date.now() }] : [],
      boosts: []
    });
  }

  if (url.pathname === "/rpc") {
    const reply = (result) => sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result });
    // The group wallet holds 500 USDC and 0.05 SOL for network fees.
    if (body.method === "getBalance") return reply({ context: { slot: 1 }, value: 50_000_000 });
    if (body.method === "getTokenAccountBalance") return reply({ context: { slot: 1 }, value: { amount: "500000000", decimals: 6, uiAmount: 500 } });
    if (body.method === "getBlockHeight") return reply(100);
    if (body.method === "sendTransaction") {
      const bytes = Buffer.from(body.params[0], "base64");
      const tx = VersionedTransaction.deserialize(bytes);
      const message = Buffer.from(tx.message.serialize());
      const signedByPayer = nacl.sign.detached.verify(message, tx.signatures[0], tx.message.staticAccountKeys[0].toBytes());
      const signature = bs58.encode(tx.signatures[0]);
      sent.push({ signature, message, signedByPayer, payer: tx.message.staticAccountKeys[0].toBase58() });
      return reply(signature);
    }
    if (body.method === "getSignatureStatuses") {
      return reply({
        context: { slot: 1 },
        value: body.params[0].map((signature) => (sent.some((tx) => tx.signature === signature) ? { slot: 1, confirmations: null, err: null, confirmationStatus: "confirmed" } : null))
      });
    }
    return sendJson(res, 200, { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: `fake RPC has no ${body.method}` } });
  }

  sendJson(res, 404, { error: "not found" });
});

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
  DRY_RUN: "false",
  DEX_ORDERS_ENABLED: "true",
  DEX_ORDER_POLL_MS: "1000",
  BAGS_API_KEY: BAGS_KEY,
  BAGS_API_URL: `${SERVICES}/bags`,
  DEXSCREENER_API_URL: `${SERVICES}/dex`,
  SOLANA_RPC_URL: `${SERVICES}/rpc`,
  ROBINHOOD_RPC_URL: "http://127.0.0.1:9",
  BALANCE_CHECK_ATTEMPTS: "1",
  RATE_LIMIT_MAX_UPDATES: "2000",
  LOG_DIR: WORK_DIR,
  GROUP,
  ADMIN: String(U.admin),
  TOKEN_OURS: TOKEN.ours
};
for (const name of ["HEALTHCHECK_PORT", "PUMPFUN_SIGNER_PRIVATE_KEY", "PUMPPORTAL_API_KEY", "PINATA_JWT", "GRINDER_API_TOKEN"]) delete env[name];

const pglite = await PGlite.create();
const database = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: "127.0.0.1" });
await database.start();
await new Promise((resolve) => telegram.listen(TELEGRAM_PORT, "127.0.0.1", resolve));
await new Promise((resolve) => services.listen(SERVICES_PORT, "127.0.0.1", resolve));

function runNode(args, logName) {
  const child = spawn(process.execPath, args, { cwd: WORK_DIR, env });
  const log = fs.createWriteStream(path.join(WORK_DIR, logName));
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  return child;
}

const seed = runNode([path.join(HERE, "dex-paid-seed.mjs")], "seed.log");
const seedExit = await new Promise((resolve) => seed.on("exit", resolve));
await sleep(300);
const seedLog = fs.readFileSync(path.join(WORK_DIR, "seed.log"), "utf8").trim();
if (seedExit !== 0) throw new Error(`seed failed:\n${seedLog}`);
const seeded = JSON.parse(seedLog.split("\n").pop());
console.log("seeded the group wallet and a launched coin");

const startMark = calls.length;
const bot = runNode(["--require", path.join(HERE, "patch-telegram.cjs"), path.join(BOT_DIR, "dist", "index.js")], "bot.log");
bot.on("exit", (code) => console.log(`bot exited with ${code}`));
await waitFor(startMark, (c) => c.method === "setMyCommands", "the bot to start", 280_000);
await sleep(1500);
console.log("bot started (DRY_RUN=false, every endpoint a local fake)");

const setCommands = calls.find((c) => c.method === "setMyCommands");
check("/dexpaid shows up in the command menu once it's turned on", (setCommands?.payload.commands ?? []).some((c) => c.command === "dexpaid"));

await scenario("who can start an order", async () => {
  check("a plain member can't", (await say(U.member, GROUP, `/dexpaid ${TOKEN.ours}`)) === "Admin command only.");
  const dm = await say(U.admin, U.admin, `/dexpaid ${TOKEN.ours}`);
  check("nobody can from a DM: the group's wallet pays", dm.startsWith("Use /dexpaid in your group"), dm);
  const usage = await say(U.admin, GROUP, "/dexpaid not-a-token");
  check("an address that isn't a Solana token gets the usage", usage.startsWith("Usage"), usage);
  const paid = await say(U.admin, GROUP, `/dexpaid ${TOKEN.paid}`);
  check("a token that's already Dex paid is refused", paid.includes("already Dex paid"), paid);
});

let quoteCard;
await scenario("an order for a coin the group launched", async () => {
  let mark = sendText(U.admin, GROUP, `/dexpaid ${TOKEN.ours}`);
  const step1 = await prompt(mark, "Dex paid · 1/4");
  check("the description is filled in from the launch", step1.payload.text.includes("Our community coin") && buttons(step1).includes(`dexpaid:keep:description:${U.admin}`), step1.payload.text);
  check("another admin can't drive someone else's order", (await press(U.owner, GROUP, `dexpaid:keep:description:${U.admin}`)).startsWith("Only the admin who started"));

  mark = tap(U.admin, GROUP, `dexpaid:keep:description:${U.admin}`);
  const step2 = await prompt(mark, "Dex paid · 2/4");
  check("so is the logo", step2.payload.text.includes("ours-logo.png"), step2.payload.text);
  check("an old step's button does nothing", (await press(U.admin, GROUP, `dexpaid:keep:description:${U.admin}`)) === "That step is already done.");

  mark = tap(U.admin, GROUP, `dexpaid:keep:icon:${U.admin}`);
  const step3 = await prompt(mark, "Dex paid · 3/4");
  check("the banner has no launch value to keep", !buttons(step3).some((b) => b.startsWith("dexpaid:keep")), buttons(step3).join(" "));
  const square = await waitFor(sendPhoto(U.admin, GROUP, 800, 800, step3.result.message_id), messageTo(GROUP), "the photo's answer");
  check("a square photo isn't a banner", square.payload.text.includes("has to be 3:1"), square.payload.text);
  // The admin's own message, but not a reply to the bot's question: just chat.
  const chatter = sendText(U.admin, GROUP, "https://example.com/not-an-answer.png");
  await sleep(1500);
  check("ordinary chat isn't taken as an answer", !calls.slice(chatter).some(messageTo(GROUP)));

  mark = sendText(U.admin, GROUP, "https://example.com/ours-banner.png", step3.result.message_id);
  const step4 = await prompt(mark, "Dex paid · 4/4");
  check("the links are filled in from the launch", ["ours.example.com", "x.com/ourscoin", "t.me/ourscoin"].every((link) => step4.payload.text.includes(link)), step4.payload.text);

  mark = tap(U.admin, GROUP, `dexpaid:keep:links:${U.admin}`);
  const review = await prompt(mark, "Dex paid · review");
  check("the review shows the coin and the wallet that pays", review.payload.text.includes("launched here") && review.payload.text.includes(seeded.wallet), review.payload.text);

  mark = tap(U.admin, GROUP, `dexpaid:quote:review:${U.admin}`);
  quoteCard = await prompt(mark, "Dex paid · confirm payment");
  check("the price comes from Bags, paid in USDC", quoteCard.payload.text.includes("$300.00") && quoteCard.payload.text.includes("300.00 USDC"), quoteCard.payload.text);
  const order = bagsCalls.find((c) => c.route === "/solana/dexscreener/create-order");
  check(
    "Bags got the listing as the group set it up",
    order?.apiKey === BAGS_KEY &&
      order.body.tokenAddress === TOKEN.ours &&
      order.body.payerWallet === seeded.wallet &&
      order.body.description === "Our community coin, launched from this group." &&
      order.body.iconImageUrl === "https://example.com/ours-logo.png" &&
      order.body.headerImageUrl === "https://example.com/ours-banner.png" &&
      order.body.payWithSol === false &&
      JSON.stringify(order.body.links) ===
        JSON.stringify([
          { label: "Website", url: "https://ours.example.com" },
          { label: "X", url: "https://x.com/ourscoin" },
          { label: "Telegram", url: "https://t.me/ourscoin" }
        ]),
    JSON.stringify(order?.body ?? {})
  );
  check("nothing was sent to Solana yet", sent.length === 0, sent.length);
});

await scenario("paying", async () => {
  const pay = buttons(quoteCard).find((b) => b.startsWith("dexpaid:pay:"));
  check("a member can't press Pay", (await press(U.member, GROUP, pay)).startsWith("Only the admin who started"));
  check("nor can another admin", (await press(U.owner, GROUP, pay)).startsWith("Only the admin who started"));

  const mark = tap(U.admin, GROUP, pay);
  const paid = await prompt(mark, "Paid for Dex paid");
  check("the group hears it's paid, with the transaction", paid.payload.text.includes("300.00 USDC") && paid.payload.text.includes("solscan.io/tx/"), paid.payload.text);
  const [tx] = sent;
  const issuedOrder = [...issued.entries()].find(([, order]) => order.token === TOKEN.ours);
  check("exactly one transaction went out, signed by the group wallet", sent.length === 1 && tx.signedByPayer && tx.payer === seeded.wallet, sent.length);
  check("the bot signed Bags' transaction without changing it", tx && issuedOrder && Buffer.compare(tx.message, issuedOrder[1].message) === 0);
  const submit = bagsCalls.find((c) => c.route === "/solana/dexscreener/submit-payment");
  check("Bags was told about the payment", submit?.body.orderUUID === issuedOrder?.[0] && submit?.body.paymentSignature === tx?.signature, JSON.stringify(submit?.body ?? {}));
  check("pressing Pay again does nothing", (await press(U.admin, GROUP, pay)).startsWith("This price is no longer valid"));

  const liveMark = calls.length;
  dexStatus.set(TOKEN.ours, "approved");
  const live = await waitFor(liveMark, messageTo(GROUP, "Dex paid!"), "the approval notice", 20_000);
  check("the group hears when DexScreener approves it", live.payload.text.includes(`dexscreener.com/solana/${TOKEN.ours}`), live.payload.text);
  const status = await say(U.member, GROUP, `/dexstatus ${TOKEN.ours}`);
  check("/dexstatus shows it, with the group's own order", status.includes("approved its profile") && status.includes("This bot's order: <b>approved</b>"), status);
  const again = await say(U.admin, GROUP, `/dexpaid ${TOKEN.ours}`);
  check("and nobody can pay for it twice", again.includes("already Dex paid"), again);
});

await scenario("a payment that would pay someone else too", async () => {
  let mark = sendText(U.admin, GROUP, `/dexpaid ${TOKEN.evil}`);
  const step1 = await prompt(mark, "Dex paid · 1/4");
  check("a coin from elsewhere starts empty", !buttons(step1).some((b) => b.startsWith("dexpaid:keep")), buttons(step1).join(" "));
  const tooShort = await say(U.admin, GROUP, "short", step1.result.message_id);
  check("a description that's too short is refused", tooShort.includes("has to be 10-1000 characters"), tooShort);
  mark = sendText(U.admin, GROUP, "A coin from somewhere else entirely.", step1.result.message_id);
  const step2 = await prompt(mark, "Dex paid · 2/4");
  mark = sendText(U.admin, GROUP, "https://example.com/evil-logo.png", step2.result.message_id);
  const step3 = await prompt(mark, "Dex paid · 3/4");
  mark = sendText(U.admin, GROUP, "https://example.com/evil-banner.png", step3.result.message_id);
  await prompt(mark, "Dex paid · 4/4");
  mark = tap(U.admin, GROUP, `dexpaid:skip:links:${U.admin}`);
  await prompt(mark, "Dex paid · review");
  const before = sent.length;
  mark = tap(U.admin, GROUP, `dexpaid:quote:review:${U.admin}`);
  const refusal = await prompt(mark, "nothing was signed");
  check(
    "the bot refuses to sign it, and says why",
    refusal.payload.text.includes(usdcAccount(ATTACKER).toBase58()) && refusal.payload.text.includes("isn't Bags' USDC account"),
    refusal.payload.text
  );
  check("no Pay button was ever shown", !calls.slice(mark).some((c) => buttons(c).some((b) => b.startsWith("dexpaid:pay:"))));
  check("and nothing went to Solana", sent.length === before, sent.length);
});

await scenario("a price over the bot's limit", async () => {
  let mark = sendText(U.admin, GROUP, `/dexpaid ${TOKEN.pricey}`);
  const step1 = await prompt(mark, "Dex paid · 1/4");
  mark = sendText(U.admin, GROUP, "A coin whose listing costs more than usual.", step1.result.message_id);
  const step2 = await prompt(mark, "Dex paid · 2/4");
  mark = sendText(U.admin, GROUP, "https://example.com/pricey-logo.png", step2.result.message_id);
  const step3 = await prompt(mark, "Dex paid · 3/4");
  mark = sendText(U.admin, GROUP, "https://example.com/pricey-banner.png", step3.result.message_id);
  await prompt(mark, "Dex paid · 4/4");
  mark = tap(U.admin, GROUP, `dexpaid:skip:links:${U.admin}`);
  await prompt(mark, "Dex paid · review");
  const before = sent.length;
  mark = tap(U.admin, GROUP, `dexpaid:quote:review:${U.admin}`);
  const refusal = await prompt(mark, "nothing was signed");
  check("a $500 quote is refused against the $350 limit", refusal.payload.text.includes("$500.00") && refusal.payload.text.includes("DEX_ORDER_MAX_USDC"), refusal.payload.text);
  check("with no Pay button and nothing sent", !calls.slice(mark).some((c) => buttons(c).some((b) => b.startsWith("dexpaid:pay:"))) && sent.length === before);
});

bot.kill();
await sleep(3000);

// ---------- What ended up in the database ----------
console.log("\n--- the database afterwards");
const orders = (
  await pglite.query("SELECT token_address, status, signature, lamports::text AS lamports, usdc::text AS usdc, recipient_address, chat_id FROM dex_orders ORDER BY id")
).rows;
check("one order was recorded", orders.length === 1, orders.length);
const [row] = orders;
check(
  "it's the group's, approved, with what was paid and to whom",
  row?.token_address === TOKEN.ours &&
    row.status === "approved" &&
    row.signature === sent[0]?.signature &&
    row.usdc === String(PRICE_USDC * 1_000_000) &&
    row.lamports === "0" &&
    row.recipient_address === TREASURY &&
    row.chat_id === GROUP,
  JSON.stringify(row ?? {})
);
const audits = (await pglite.query("SELECT action FROM audit_logs WHERE action = 'dex_order_signed'")).rows;
check("signing it is in the audit log", audits.length === 1, audits.length);

// The refused payment is reported in the chat and logged as an error, on purpose.
const errorLog = path.join(WORK_DIR, "error.jsonl");
const errors = fs.existsSync(errorLog)
  ? fs.readFileSync(errorLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  : [];
const unexpected = errors.filter((entry) => !(entry.event === "dex_order_quote_failed" && String(entry.error).includes("nothing was signed")));
console.log(`\nbot error log: ${errors.length} entries, ${unexpected.length} unexpected (logs in ${WORK_DIR})`);
for (const entry of unexpected.slice(0, 12)) console.log(`  ${entry.event}: ${String(entry.error ?? "").slice(0, 200)}`);
check("the bot logged no unexpected errors", unexpected.length === 0, unexpected.length);

telegram.close();
services.close();
await database.stop();
await pglite.close();
console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nALL ${passes} PASSED`);
process.exit(failures ? 1 : 0);
