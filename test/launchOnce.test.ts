// A launch that went out is never sent again by the bot itself, whatever goes wrong while it waits for confirmation.
// Everything outside this process is a fake: the network, the RPCs and the database.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { after, beforeEach, test } from "node:test";
import { Keypair, SendTransactionError, type Connection } from "@solana/web3.js";
import bs58 from "bs58";
import pg from "pg";
import { createPublicClient, createWalletClient, custom, defineChain, keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Proposal } from "../src/types.js";

// The settings module reads .env from the working directory, and the repo's .env is production.
process.chdir(os.tmpdir());
const RPC = "https://solana.fake";
Object.assign(process.env, {
  TELEGRAM_BOT_TOKEN: "1:fake",
  ADMIN_TELEGRAM_IDS: "1",
  DATABASE_URL: "postgres://fake:fake@127.0.0.1:1/fake",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
  DRY_RUN: "false",
  SOLANA_RPC_URL: RPC,
  BONK_MINT_SUFFIX: "a",
  ALLOW_PRIVATE_IMAGE_URLS: "true",
  LAUNCH_MAX_ATTEMPTS: "3",
  LAUNCH_RETRY_DELAY_MS: "1",
  LAUNCH_CONFIRM_ATTEMPTS: "4",
  LAUNCH_CONFIRM_DELAY_MS: "1"
});

// ---------- Fakes ----------
let databaseDown = false;
let mintUpdates: string[] = [];
function vanityMint() {
  let keypair = Keypair.generate();
  while (!keypair.publicKey.toBase58().endsWith("a")) keypair = Keypair.generate();
  return {
    id: 1,
    suffix: "a",
    address: keypair.publicKey.toBase58(),
    secret_key_base58: bs58.encode(keypair.secretKey),
    status: "reserved",
    created_at: new Date()
  };
}
let mint = vanityMint();
const query = async (sql: unknown) => {
  const text = typeof sql === "string" ? sql : "";
  if (/SELECT \* FROM vanity_mints/.test(text)) return { rows: [(mint = vanityMint())], rowCount: 1 };
  if (/UPDATE vanity_mints/.test(text)) {
    const change = /status = '(\w+)'/.exec(text)?.[1] ?? "?";
    if (change !== "reserved" && databaseDown) throw new Error("Connection terminated due to connection timeout");
    mintUpdates.push(change);
    return { rows: [mint], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
};
Object.assign(pg.Pool.prototype, { query, connect: async () => ({ query, release() {} }) });

const png = Buffer.alloc(64);
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
png.write("IHDR", 12, "latin1");
png.writeUInt32BE(512, 16);
png.writeUInt32BE(512, 20);
const images = http.createServer((_req, res) => res.writeHead(200, { "content-type": "image/png" }).end(png));
await new Promise<void>((resolve) => images.listen(0, "127.0.0.1", resolve));
after(() => images.close());

let creates: string[] = [];
let answerCreate: (attempt: number) => Response = () => Response.json({ signature: "sig" });
let answerRpc: (method: string, call: number) => unknown = () => null;
let rpcCalls = 0;
const rpcDown = () => {
  throw new TypeError("fetch failed");
};
const landed = (method: string) => (method === "getSignatureStatuses" ? { value: [{ confirmationStatus: "confirmed", err: null }] } : null);
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.includes("letsbonk22")) return new Response("https://ipfs.fake/x");
  if (url.startsWith("https://pumpportal.fun/api/trade?")) {
    creates.push((JSON.parse(String(init?.body)) as { mint: string }).mint);
    return answerCreate(creates.length);
  }
  if (url.startsWith(RPC)) {
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    return Response.json({ jsonrpc: "2.0", id: 1, result: answerRpc(method, ++rpcCalls) });
  }
  throw new Error(`unexpected request to ${new URL(url).host}`);
};

const { launchWithPumpPortalApiKey } = await import("../src/launchpads/pumpportal.js");
const { broadcastSolanaLaunch, confirmSolanaLaunch } = await import("../src/launchpads/solanaLaunch.js");
const { sendEvmLaunch } = await import("../src/launchpads/evmLaunch.js");
const { LaunchSentError, LaunchStoppedError, isRetryableLaunchJobError, recordingFailure } = await import("../src/launchErrors.js");

beforeEach(() => {
  creates = [];
  mintUpdates = [];
  rpcCalls = 0;
  databaseDown = false;
  answerCreate = () => Response.json({ signature: "sig" });
  answerRpc = landed;
});

const proposal = () =>
  ({
    id: 7,
    launchpad: "bonk",
    name: "Void Cat",
    symbol: "VCAT",
    description: "A cat.",
    image: `http://127.0.0.1:${(images.address() as AddressInfo).port}/a.png`,
    devBuySol: 0.5,
    status: "approved"
  }) as unknown as Proposal;
const launchBonk = () => launchWithPumpPortalApiKey(proposal(), "fake-key");
const failure = async (run: Promise<unknown>): Promise<Error> => run.then(() => assert.fail("should have failed"), (error) => error);

/** The launch may have landed: sent once, never queued again, and the message says where to look. */
function assertMaybeLaunched(error: Error, link: RegExp): void {
  assert.ok(error instanceof LaunchSentError, `${error.name}: ${error.message}`);
  assert.match(error.explorerUrl, link);
  assert.equal(isRetryableLaunchJobError(error), false);
}

// ---------- Bonk (PumpPortal signs and sends) ----------
test("bonk: the RPC goes down after the launch", async () => {
  answerRpc = rpcDown;
  assertMaybeLaunched(await failure(launchBonk()), /solscan\.io\/tx\/sig$/);
  assert.equal(creates.length, 1);
  assert.deepEqual(mintUpdates, ["reserved", "used"]);
});

test("bonk: the RPC never finds the launch", async () => {
  answerRpc = () => null;
  assertMaybeLaunched(await failure(launchBonk()), /solscan\.io\/tx\/sig$/);
  assert.equal(creates.length, 1);
});

test("bonk: PumpPortal's answer is lost, and the coin is found by its address", async () => {
  answerCreate = rpcDown as never;
  answerRpc = (method, call) => (method === "getAccountInfo" ? { value: call > 2 ? {} : null } : null);
  const result = await launchBonk();
  assert.equal(creates.length, 1);
  assert.equal(result.signature, undefined);
  assert.equal(result.explorerUrl, `https://solscan.io/token/${result.mint}`);
});

for (const [name, answer] of [
  ["PumpPortal's answer is lost", rpcDown],
  ["PumpPortal answers with a server error", () => new Response("Bad gateway", { status: 502 })],
  ["PumpPortal answers without a signature", () => Response.json({})],
  ["PumpPortal answers with null", () => Response.json(null)],
  ["PumpPortal answers in an unknown shape", () => Response.json({ errors: { code: 9 }, signature: 5 })]
] as const) {
  test(`bonk: ${name}, and the coin is not found`, async () => {
    answerCreate = answer as never;
    answerRpc = () => null;
    assertMaybeLaunched(await failure(launchBonk()), /solscan\.io\/token\//);
    assert.equal(creates.length, 1);
  });
}

test("bonk: the RPC comes back while waiting", async () => {
  answerRpc = (method, call) => (call < 5 ? rpcDown() : landed(method));
  assert.equal((await launchBonk()).signature, "sig");
  assert.equal(creates.length, 1);
});

test("bonk: the launch failed on-chain", async () => {
  answerRpc = (method) => (method === "getSignatureStatuses" ? { value: [{ confirmationStatus: "confirmed", err: { Custom: 1 } }] } : null);
  const error = await failure(launchBonk());
  assert.match(error.message, /failed on-chain/);
  assert.equal(error instanceof LaunchSentError, false);
  assert.equal(isRetryableLaunchJobError(error), false);
  assert.equal(creates.length, 1);
  assert.deepEqual(mintUpdates, ["reserved", "available"]);
});

test("bonk: a request PumpPortal refused is still tried again", async () => {
  answerCreate = (attempt) => (attempt < 3 ? new Response("Too many requests", { status: 429 }) : Response.json({ signature: "sig" }));
  assert.equal((await launchBonk()).signature, "sig");
  assert.equal(creates.length, 3);
});

test("bonk: a database error after the launch doesn't undo it", async () => {
  databaseDown = true;
  assert.equal((await launchBonk()).signature, "sig");
  assert.equal(creates.length, 1);
});

// ---------- Pump.fun and Bags (the bot signs, the RPC sends) ----------
const connection = (send: () => Promise<string>) => ({ sendRawTransaction: send }) as unknown as Connection;

test("solana: a broadcast without an answer counts as sent; a refused one doesn't", async () => {
  await broadcastSolanaLaunch(connection(() => Promise.reject(new TypeError("fetch failed"))), new Uint8Array(), 7);
  await broadcastSolanaLaunch(connection(() => Promise.reject(new Error("503 Service Unavailable"))), new Uint8Array(), 7);
  const refusal = (transactionMessage: string) => new SendTransactionError({ action: "send", signature: "", transactionMessage });
  await broadcastSolanaLaunch(
    connection(() => Promise.reject(refusal("Transaction simulation failed: This transaction has already been processed"))),
    new Uint8Array(),
    7
  );
  await assert.rejects(
    broadcastSolanaLaunch(connection(() => Promise.reject(refusal("Transaction simulation failed: custom program error: 0x1"))), new Uint8Array(), 7),
    /custom program error/
  );
});

test("solana: a launch known only by its transaction, with the RPC down", async () => {
  answerRpc = rpcDown;
  assertMaybeLaunched(await failure(confirmSolanaLaunch(7, { signature: "bags" })), /solscan\.io\/tx\/bags$/);
});

// ---------- Pons, Bags on Robinhood Chain and Elysium ----------
const chain = defineChain({
  id: 4663,
  name: "fake",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:1"] } }
});
function evm(answers: { send?: (hash: Hex) => unknown; receipt?: (hash: Hex, call: number) => unknown }) {
  const sent = new Set<Hex>();
  let receipts = 0;
  const transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown[] }) {
        if (method === "eth_chainId") return "0x1237";
        if (method === "eth_getTransactionCount") return "0x5";
        if (method === "eth_estimateGas") return "0x5208";
        if (method === "eth_maxPriorityFeePerGas") return "0x1";
        if (method === "eth_getBlockByNumber") return { number: "0x1", baseFeePerGas: "0x1", timestamp: "0x1", transactions: [] };
        if (method === "eth_sendRawTransaction") {
          const hash = keccak256(params![0] as Hex);
          sent.add(hash);
          return answers.send ? answers.send(hash) : hash;
        }
        if (method === "eth_getTransactionReceipt") return answers.receipt?.(params![0] as Hex, ++receipts) ?? null;
        throw new Error(`unexpected ${method}`);
      }
    },
    { retryCount: 0 }
  );
  const run = sendEvmLaunch(
    {
      publicClient: createPublicClient({ chain, transport }),
      walletClient: createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain, transport }),
      txUrl: (hash) => `https://explorer.fake/tx/${hash}`,
      timeoutMs: 50
    },
    "Pons",
    { to: "0x0000000000000000000000000000000000000001", data: "0x", value: 1n }
  );
  return { run, sent };
}
const receipt = (status: "0x1" | "0x0") => (hash: Hex) => ({ transactionHash: hash, status, logs: [], blockNumber: "0x1" });

test("evm: a confirmed launch", async () => {
  const { run, sent } = evm({ receipt: receipt("0x1") });
  assert.equal((await run).transactionHash, [...sent][0]);
});

test("evm: the RPC goes down or never finds the launch", async () => {
  for (const answer of [rpcDown, () => null]) {
    const { run, sent } = evm({ receipt: answer });
    assertMaybeLaunched(await failure(run), new RegExp(`/tx/${[...sent][0] ?? "0x"}`));
    assert.equal(sent.size, 1);
  }
});

test("evm: the answer to sending is lost, but the launch landed", async () => {
  for (const problem of ["fetch failed", "already known", "nonce too low"]) {
    const { run, sent } = evm({
      send: () => {
        throw problem === "fetch failed" ? new TypeError(problem) : Object.assign(new Error(problem), { code: -32000 });
      },
      receipt: receipt("0x1")
    });
    assert.equal((await run).status, "success", problem);
    assert.equal(sent.size, 1);
  }
});

test("evm: a reverted launch is reported as failed, not as maybe launched", async () => {
  const error = await failure(evm({ receipt: receipt("0x0") }).run);
  assert.ok(error instanceof LaunchStoppedError && !(error instanceof LaunchSentError));
  assert.match(error.message, /reverted on-chain/);
});

// ---------- The job queue ----------
test("a job goes back in the queue only for trouble from before the launch", () => {
  assert.equal(isRetryableLaunchJobError(new Error("Pinata upload request failed after 5 attempts: fetch failed")), true);
  assert.equal(isRetryableLaunchJobError(new LaunchStoppedError("fetch failed")), false);
  assert.equal(isRetryableLaunchJobError(new LaunchSentError("https://explorer.fake/tx/0x1", undefined, "fetch failed")), false);
});

test("a database error while recording a failed launch doesn't replace what happened to the launch", async () => {
  const sent = new LaunchSentError("https://explorer.fake/tx/0x1");
  const lost: unknown[] = [];
  const outcome = await recordingFailure(
    () => Promise.reject(sent),
    () => Promise.reject(new Error("timeout exceeded when trying to connect")),
    (error) => lost.push(error)
  ).catch((error: unknown) => error);
  assert.equal(outcome, sent);
  assert.equal(isRetryableLaunchJobError(outcome), false);
  assert.equal(lost.length, 1);
});
