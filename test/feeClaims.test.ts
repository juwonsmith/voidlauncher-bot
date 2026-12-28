// One coin that can't be read never keeps a wallet from claiming its other fees. The RPCs are fakes.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import pg from "pg";
import { decodeFunctionData, encodeFunctionResult, erc20Abi, getAddress, parseAbi, zeroAddress, type Abi, type Hex } from "viem";

// The settings module reads .env from the working directory, and the repo's .env is production.
process.chdir(os.tmpdir());
const SOLANA = "https://solana.fake";
const ELYSIUM = "https://elysium.fake";
const address = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const [FACTORY, VAULT, GOOD_COIN, BAD_COIN, GOOD_QUOTE, BAD_QUOTE] = [1001, 1002, 1003, 1004, 1005, 1006].map(address);
const [OLD_FACTORY, OLD_VAULT, OLD_COIN] = [1008, 1009, 1010].map(address);
Object.assign(process.env, {
  TELEGRAM_BOT_TOKEN: "1:fake",
  ADMIN_TELEGRAM_IDS: "1",
  DATABASE_URL: "postgres://fake:fake@127.0.0.1:1/fake",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
  SOLANA_RPC_URL: SOLANA,
  BAGS_API_KEY: "",
  ELYSIUM_RPC_URL: ELYSIUM,
  ELYSIUM_FACTORY: FACTORY,
  ELYSIUM_ROUTER: address(1007),
  ELYSIUM_OLD_FACTORIES: OLD_FACTORY
});

const query = async () => ({ rows: [], rowCount: 0 });
Object.assign(pg.Pool.prototype, { query, connect: async () => ({ query, release() {} }) });

const elysiumAbi = [
  ...parseAbi([
    "function vault() view returns (address)",
    "function pendingHolder(address account, address[] tokens) view returns (uint256[])",
    "function pools(bytes32 poolId) view returns (address token, address quote, address creator)",
    "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
    "function poolKeyOf(address token) view returns (PoolKey)"
  ]),
  ...erc20Abi
] as Abi;
const poolCoin = new Map<string, Hex>();
let elysiumDown = false;

function elysiumCall(to: string, data: Hex): Hex | undefined {
  const { functionName, args } = decodeFunctionData({ abi: elysiumAbi, data }) as { functionName: string; args: unknown[] };
  const answer = (result: unknown) => encodeFunctionResult({ abi: elysiumAbi, functionName, result } as never) as Hex;
  if (functionName === "vault") return answer(getAddress(to) === OLD_FACTORY ? OLD_VAULT : VAULT);
  if (functionName === "pendingHolder") return answer((args[1] as Hex[]).map((token) => (token === BAD_COIN ? 7n : 5n)));
  if (functionName === "poolKeyOf") {
    const token = args[0] as Hex;
    // Like the real factory, it answers with an empty key for a coin it didn't launch.
    const known = (token === OLD_COIN) === (getAddress(to) === OLD_FACTORY);
    const key = { currency0: zeroAddress, currency1: known ? token : zeroAddress, fee: 0, tickSpacing: 200, hooks: zeroAddress };
    if (known) poolCoin.set(poolIdOf(key), token);
    return answer(key);
  }
  if (functionName === "pools") {
    const coin = poolCoin.get(args[0] as string);
    return answer([coin ?? zeroAddress, coin === undefined ? zeroAddress : coin === BAD_COIN ? BAD_QUOTE : GOOD_QUOTE, zeroAddress]);
  }
  if (getAddress(to) === BAD_QUOTE) return undefined;
  return functionName === "decimals" ? answer(6) : answer("GOOD");
}

globalThis.fetch = async (input, init) => {
  const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
  const reply = (body: object) => Response.json({ jsonrpc: "2.0", id, ...body });
  if (String(input).startsWith(ELYSIUM)) {
    if (elysiumDown) throw new TypeError("fetch failed");
    const { to, data } = params[0] as { to: string; data: Hex };
    const result = elysiumCall(to, data);
    return reply(result ? { result } : { error: { code: 3, message: "execution reverted", data: "0x" } });
  }
  // Every Solana account the bot asks about exists only for fee sharing, and holds nothing it can read.
  assert.equal(method, "getMultipleAccounts");
  solanaReads += 1;
  const garbage = { data: [Buffer.alloc(40, 1).toString("base64"), "base64"], executable: false, lamports: 1, owner: Keypair.generate().publicKey.toBase58(), rentEpoch: 0 };
  const value = (params[0] as string[]).map(() => (solanaReads === 1 ? null : garbage));
  return reply({ result: { context: { slot: 1 }, value } });
};
let solanaReads = 0;

const { poolIdOf } = await import("../src/launchpads/elysium.js");
const { planSolanaFeeClaims } = await import("../src/feeClaims/solana.js");
const { elysiumPlanHasFees, planElysiumFeeClaims, unreadableCoinsText } = await import("../src/feeClaims/elysium.js");

test("solana: a coin whose fee sharing can't be read is named, and the plan goes on", async () => {
  const mint = Keypair.generate().publicKey.toBase58();
  const plan = await planSolanaFeeClaims(Keypair.generate().publicKey.toBase58(), [mint]);
  assert.equal(plan.pumpShareErrors.length, 1);
  assert.ok(plan.pumpShareErrors[0].startsWith(mint.slice(0, 4)));
  assert.deepEqual(plan.pumpShares, []);
});

test("elysium: a coin with a broken paired token is left out, and the others can be claimed", async () => {
  const plan = await planElysiumFeeClaims(address(9), [], [BAD_COIN, GOOD_COIN]);
  assert.deepEqual(plan.vaults.map((vault) => vault.holderTokens), [[GOOD_COIN], []]);
  assert.deepEqual(plan.sources.map((source) => [source.asset.symbol, source.holder]), [["GOOD", 5n]]);
  assert.deepEqual(plan.unreadable, [BAD_COIN]);
  assert.ok(elysiumPlanHasFees(plan));
  assert.match(unreadableCoinsText(plan)!, /paired token/);
});

test("elysium: a coin launched before a redeploy is claimed from its own vault", async () => {
  const plan = await planElysiumFeeClaims(address(9), [], [OLD_COIN, GOOD_COIN]);
  assert.deepEqual(plan.vaults, [
    { vault: VAULT, creatorPools: [], holderTokens: [GOOD_COIN] },
    { vault: OLD_VAULT, creatorPools: [], holderTokens: [OLD_COIN] }
  ]);
  assert.deepEqual(plan.sources.map((source) => source.holder), [10n]);
  assert.deepEqual(plan.unreadable, []);
});

test("elysium: an RPC that doesn't answer is an error, not a broken coin", async () => {
  elysiumDown = true;
  await assert.rejects(planElysiumFeeClaims(address(9), [], [GOOD_COIN]));
});
