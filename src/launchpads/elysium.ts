// Elysium launches (Kinetiq's L2 over HyperEVM, HYPE gas) through the Elysium Pairs launchpad: a coin can be paired
// with any token, 100% of supply is locked in a Uniswap v4 pool, and holders earn a share of every trade paid in the
// paired token. Contracts and spec: Desktop/elysium-pairs (contracts/src, SPEC.md).
import {
  BaseError,
  ContractFunctionRevertedError,
  HttpRequestError,
  TimeoutError,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseAbi,
  parseAbiItem,
  parseEther,
  parseEventLogs,
  zeroAddress,
  type Abi,
  type Hex,
  type PrivateKeyAccount,
  type TransactionReceipt
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { parseDecimalEther } from "../amounts.js";
import { config } from "../config.js";
import type { LaunchChecks } from "../launchChecks.js";
import { LaunchSentError, LaunchStoppedError, NonRetryableLaunchError } from "../launchErrors.js";
import type { LaunchResult, Proposal } from "../types.js";
import { UnconfirmedTransactionError, sendEvmLaunch, sendEvmTransaction, type EvmSender } from "./evmLaunch.js";
import { uploadMetadataToPinata } from "./metadata.js";
import { toIpfsUri } from "./pons.js";

export const NATIVE_HYPE = zeroAddress;
const TICK_SPACING = 200;
const TOTAL_SUPPLY = 1_000_000_000;
const MAX_DEV_BUY_SHARE = 0.1; // the factory refuses dev buys over 10% of supply
const PROTOCOL_FEE_BPS = 30;
/** The most of an initial buy the HYPE -> paired asset swap may lose to fees and price impact. */
const MAX_SWAP_LOSS = 0.15;
/** Small HYPE buy used to get a probe amount of an unregistered paired token. */
const PROBE_BUY_HYPE = "0.001";

export const elysiumChain = defineChain({
  id: config.ELYSIUM_CHAIN_ID,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [config.ELYSIUM_RPC_URL] } },
  blockExplorers: { default: { name: "Elysium Explorer", url: config.ELYSIUM_EXPLORER_URL } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } }
});

// No JSON-RPC batching: Elysium's public (Conduit) RPC rate-limits batches.
export function elysiumPublicClient() {
  return createPublicClient({ chain: elysiumChain, transport: http(config.ELYSIUM_RPC_URL, { retryCount: 4, timeout: 30_000 }), pollingInterval: 500 });
}

export function elysiumWalletClient(account: PrivateKeyAccount) {
  return createWalletClient({ account, chain: elysiumChain, transport: http(config.ELYSIUM_RPC_URL, { retryCount: 2 }) });
}

type Client = ReturnType<typeof elysiumPublicClient>;

export interface PoolKey {
  currency0: Hex;
  currency1: Hex;
  fee: number;
  tickSpacing: number;
  hooks: Hex;
}

const POOL_KEY = "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }";

export const factoryAbi = parseAbi([
  POOL_KEY,
  "struct LaunchParams { string name; string symbol; string metadataURI; address quote; int24 startTick; uint16 creatorFeeBps; uint16 holderRewardBps; uint256 devBuyQuoteIn; uint256 devBuyMinOut; }",
  "function createLaunch(LaunchParams p) payable returns (address token, bytes32 poolId)",
  "function poolKeyOf(address token) view returns (PoolKey)",
  "function isLaunch(address token) view returns (bool)",
  "function registry() view returns (address)",
  "function vault() view returns (address)",
  "function paused() view returns (bool)",
  "event LaunchCreated(address indexed token, address indexed quote, address indexed creator, bytes32 poolId, int24 startTick, uint16 creatorFeeBps, uint16 holderRewardBps, string name, string symbol, string metadataURI)"
]);

export const routerAbi = parseAbi([
  POOL_KEY,
  "function swapExactIn(address input, PoolKey[] path, uint256 amountIn, uint256 minOut, address to, uint256 deadline) payable returns (uint256 amountOut)",
  "function quoteExactIn(address input, PoolKey[] path, uint256 amountIn) returns (uint256 amountOut)",
  "function poolState(bytes32 id) view returns (uint160 sqrtPriceX96, int24 tick, uint128 liquidity)"
]);

const registryAbi = parseAbi([
  "function isAllowed(address token) view returns (bool)",
  "function statusOf(address token) view returns (uint8)",
  "function registerQuote(address token, uint256 probeAmount)"
]);

export const vaultAbi = parseAbi([
  "function pools(bytes32 poolId) view returns (address token, address quote, address creator)",
  "function creatorBalance(bytes32 poolId) view returns (uint256)",
  "function pendingHolder(address account, address[] tokens) view returns (uint256[])",
  "function claimCreator(bytes32[] poolIds) returns (uint256[])",
  "function claimHolder(address[] tokens) returns (uint256[])",
  "event HolderClaimed(address indexed account, address indexed token, address quote, uint256 amount)",
  "event CreatorClaimed(bytes32 indexed poolId, address indexed creator, address quote, uint256 amount)"
]);

const initializeEvent = parseAbiItem(
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)"
);

export function elysiumEnabled(): boolean {
  return isAddress(config.ELYSIUM_FACTORY) && isAddress(config.ELYSIUM_ROUTER);
}

export function elysiumFactory(): Hex {
  if (!isAddress(config.ELYSIUM_FACTORY)) throw new Error("Elysium launches are off: ELYSIUM_FACTORY is not set.");
  return getAddress(config.ELYSIUM_FACTORY);
}

/** The factory launches go through, then any from before a redeploy: coins launched there still earn fees. */
export function elysiumFactories(): Hex[] {
  const old = config.ELYSIUM_OLD_FACTORIES.split(",").map((value) => value.trim()).filter((value) => isAddress(value));
  return [...new Set([elysiumFactory(), ...old.map((value) => getAddress(value))])];
}

export function elysiumRouter(): Hex {
  if (!isAddress(config.ELYSIUM_ROUTER)) throw new Error("Elysium launches are off: ELYSIUM_ROUTER is not set.");
  return getAddress(config.ELYSIUM_ROUTER);
}

export function elysiumTxUrl(hash: string): string {
  return `${config.ELYSIUM_EXPLORER_URL}/tx/${hash}`;
}

export function elysiumTokenUrl(token: string): string {
  return `${config.ELYSIUM_EXPLORER_URL}/token/${token}`;
}

export function poolIdOf(key: PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "address" },
        { type: "uint24" },
        { type: "int24" },
        { type: "address" }
      ],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]
    )
  );
}

// ---------------------------------------------------------------------------------------------------- paired assets

/** "HYPE" (or empty), "USDC", or a token address. */
export function resolvePairAsset(pair: string | undefined): Hex {
  const value = (pair ?? "").trim();
  if (value === "" || /^w?hype$/i.test(value)) return NATIVE_HYPE;
  if (/^usdc$/i.test(value)) return getAddress(config.ELYSIUM_USDC);
  if (isAddress(value)) return getAddress(value);
  throw new Error(`Pair must be HYPE, USDC or a token address (0x...). Got "${value}".`);
}

export interface TokenInfo {
  address: Hex;
  symbol: string;
  decimals: number;
}

const tokenInfoCache = new Map<string, TokenInfo>();

export async function tokenInfo(client: Client, token: Hex): Promise<TokenInfo> {
  if (token === NATIVE_HYPE) return { address: NATIVE_HYPE, symbol: "HYPE", decimals: 18 };
  const cached = tokenInfoCache.get(token.toLowerCase());
  if (cached) return cached;
  const decimals = await client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" });
  const symbol = await client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "TOKEN");
  const info = { address: token, symbol, decimals };
  tokenInfoCache.set(token.toLowerCase(), info);
  return info;
}

export function pairLabel(pair: string | undefined): string {
  const value = (pair ?? "").trim();
  if (value === "" || /^w?hype$/i.test(value)) return "HYPE";
  if (/^usdc$/i.test(value)) return "USDC";
  return isAddress(value) ? `${value.slice(0, 6)}...${value.slice(-4)}` : value;
}

// ---------------------------------------------------------------------------------------------------- routes and prices

const routeCache = new Map<string, { at: number; path: PoolKey[] }>();
const ROUTE_TTL_MS = 10 * 60_000;

/**
 * Pools that turn native HYPE into `target`. Our own launch tokens route through their launch pool (and on through
 * their own paired asset); anything else needs a hookless HYPE/<token> Uniswap v4 pool, and the deepest one wins.
 */
export async function findHypeRoute(client: Client, target: Hex, depth = 0): Promise<PoolKey[]> {
  if (target === NATIVE_HYPE) return [];
  if (depth > 2) throw new Error("Paired asset is nested too deeply to route from HYPE.");
  const cacheKey = target.toLowerCase();
  const cached = routeCache.get(cacheKey);
  if (cached && Date.now() - cached.at < ROUTE_TTL_MS) return cached.path;

  let path: PoolKey[];
  const isLaunch = await client.readContract({ address: elysiumFactory(), abi: factoryAbi, functionName: "isLaunch", args: [target] });
  if (isLaunch) {
    const key = toPoolKey(
      await client.readContract({ address: elysiumFactory(), abi: factoryAbi, functionName: "poolKeyOf", args: [target] })
    );
    const parentQuote = key.currency0.toLowerCase() === target.toLowerCase() ? key.currency1 : key.currency0;
    path = [...(await findHypeRoute(client, parentQuote, depth + 1)), key];
  } else {
    path = [await deepestHypePool(client, target)];
  }
  routeCache.set(cacheKey, { at: Date.now(), path });
  return path;
}

type PoolCandidate = { id: Hex; key: PoolKey };
/** Every hookless HYPE/<token> pool seen so far, and the block they were read up to. */
const poolScans = new Map<string, { nextBlock: bigint; pools: PoolCandidate[] }>();

async function hypePools(client: Client, target: Hex): Promise<PoolCandidate[]> {
  const cacheKey = target.toLowerCase();
  const scan = poolScans.get(cacheKey) ?? { nextBlock: 0n, pools: [] };
  const latest = await client.getBlockNumber();
  if (scan.nextBlock > latest) return scan.pools;

  // A paired token's pool can be older than the launchpad, so the first look goes back to the start of the chain.
  const logs = await initializeLogs(client, target, scan.nextBlock, latest);
  const pools = [...scan.pools];
  for (const log of logs) {
    const { id, fee, tickSpacing, hooks } = log.args;
    if (id === undefined || fee === undefined || tickSpacing === undefined || hooks !== zeroAddress) continue;
    pools.push({ id, key: { currency0: NATIVE_HYPE, currency1: target, fee, tickSpacing, hooks: zeroAddress } });
  }
  poolScans.set(cacheKey, { nextBlock: latest + 1n, pools });
  return pools;
}

/** Splits the search when the RPC says the range is too big for one request. */
async function initializeLogs(client: Client, target: Hex, fromBlock: bigint, toBlock: bigint): ReturnType<typeof readLogs> {
  try {
    return await readLogs(client, target, fromBlock, toBlock);
  } catch (error) {
    const tooBig = /block range|range is|range too|too large|response size|more than \d+ (results|logs)/i.test(error instanceof Error ? error.message : "");
    if (!tooBig || toBlock - fromBlock < 1_000n) throw error;
    const middle = fromBlock + (toBlock - fromBlock) / 2n;
    return [...(await initializeLogs(client, target, fromBlock, middle)), ...(await initializeLogs(client, target, middle + 1n, toBlock))];
  }
}

function readLogs(client: Client, target: Hex, fromBlock: bigint, toBlock: bigint) {
  return client.getLogs({
    address: getAddress(config.ELYSIUM_POOL_MANAGER),
    event: initializeEvent,
    args: { currency0: NATIVE_HYPE, currency1: target },
    fromBlock,
    toBlock
  });
}

const DEPTH_STEPS_HYPE = ["0.1", "1", "10", "100", "1000"].map((amount) => parseEther(amount));

/**
 * The HYPE/<token> pool that can really trade the most, both ways: at each of DEPTH_STEPS_HYPE, buying that much and
 * selling what it buys back has to return at least 80% of the HYPE. A pool's own "liquidity" number says nothing about
 * that: a few cents in a narrow range beat a pool holding thousands, and a pool that only sells can ask any price.
 */
async function deepestHypePool(client: Client, target: Hex): Promise<PoolKey> {
  const candidates = await hypePools(client, target);
  const states = await callMany(client, candidates.map(({ id }) => ({ functionName: "poolState", args: [id] })));
  const pools = candidates.filter((_, index) => ((states[index] as readonly [bigint, number, bigint] | undefined)?.[2] ?? 0n) > 0n);

  const tries = pools.flatMap(({ key }) => DEPTH_STEPS_HYPE.map((hype) => ({ key, hype })));
  const quote = (input: Hex, key: PoolKey, amount: bigint) => ({ functionName: "quoteExactIn", args: [input, [key], amount] });
  const bought = await callMany(client, tries.map(({ key, hype }) => quote(NATIVE_HYPE, key, hype)));
  const sells = tries.map((each, index) => ({ ...each, amount: (bought[index] as bigint | undefined) ?? 0n }));
  const sold = await callMany(client, sells.map(({ key, amount }) => quote(target, key, amount)));

  let best: { key: PoolKey; depth: number; back: bigint } | undefined;
  for (const [poolIndex, { key }] of pools.entries()) {
    let depth = 0;
    let back = 0n;
    for (const [step, hype] of DEPTH_STEPS_HYPE.entries()) {
      const returned = (sold[poolIndex * DEPTH_STEPS_HYPE.length + step] as bigint | undefined) ?? 0n;
      if (returned * 10n < hype * 8n) break;
      depth = step + 1;
      back = returned;
    }
    if (depth > 0 && (!best || depth > best.depth || (depth === best.depth && back > best.back))) best = { key, depth, back };
  }
  if (!best) {
    const { symbol } = await tokenInfo(client, target).catch(() => ({ symbol: target }));
    throw new Error(`No HYPE/${symbol} Uniswap v4 pool with enough liquidity on Elysium, so the bot can't price or buy it.`);
  }
  return best.key;
}

/** Router questions, many to a request. Undefined for one the router refuses; RPC trouble throws. */
async function callMany(client: Client, calls: Array<{ functionName: string; args: unknown[] }>): Promise<unknown[]> {
  const results: unknown[] = [];
  for (let start = 0; start < calls.length; start += 15) {
    const answers = await client.multicall({
      // quoteExactIn changes nothing (it always undoes its own swap), but isn't declared as a view.
      contracts: calls.slice(start, start + 15).map((call) => ({ address: elysiumRouter(), abi: routerAbi as Abi, ...call })),
      batchSize: 0,
      allowFailure: true
    });
    for (const answer of answers) {
      if (answer.status === "failure" && !isRevert(answer.error)) throw answer.error;
      results.push(answer.status === "success" ? answer.result : undefined);
    }
  }
  return results;
}

function isRevert(error: unknown): boolean {
  return error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError) !== null;
}

/** What a swap would return, or 0 when the pool can't fill it. RPC trouble still throws. */
async function quoteOrZero(client: Client, input: Hex, path: PoolKey[], amountIn: bigint): Promise<bigint> {
  try {
    return await quoteExactIn(client, input, path, amountIn);
  } catch (error) {
    if (isRevert(error)) return 0n;
    throw error;
  }
}

async function quoteExactIn(client: Client, input: Hex, path: PoolKey[], amountIn: bigint): Promise<bigint> {
  const { result } = await client.simulateContract({
    address: elysiumRouter(),
    abi: routerAbi,
    functionName: "quoteExactIn",
    args: [input, path, amountIn]
  });
  return result;
}

function toPoolKey(raw: { currency0: Hex; currency1: Hex; fee: number; tickSpacing: number; hooks: Hex }): PoolKey {
  return { currency0: raw.currency0, currency1: raw.currency1, fee: raw.fee, tickSpacing: raw.tickSpacing, hooks: raw.hooks };
}

/** Raw units of `target` per raw unit of HYPE, from each pool's current price along the route. */
async function rawPerRawHype(client: Client, target: Hex): Promise<number> {
  let current: Hex = NATIVE_HYPE;
  let rate = 1;
  for (const key of await findHypeRoute(client, target)) {
    const [sqrtPriceX96] = await client.readContract({
      address: elysiumRouter(),
      abi: routerAbi,
      functionName: "poolState",
      args: [poolIdOf(key)]
    });
    const price1Per0 = (Number(sqrtPriceX96) / 2 ** 96) ** 2;
    if (current.toLowerCase() === key.currency0.toLowerCase()) {
      rate *= price1Per0;
      current = key.currency1;
    } else {
      rate /= price1Per0;
      current = key.currency0;
    }
  }
  return rate;
}

/** USD per whole HYPE, from the HYPE/USDC pool. */
export async function hypeUsd(client: Client): Promise<number> {
  const usdc = await tokenInfo(client, getAddress(config.ELYSIUM_USDC));
  return (await rawPerRawHype(client, usdc.address)) * 10 ** (18 - usdc.decimals);
}

/** USD per whole unit of a paired asset. */
export async function assetUsd(client: Client, asset: Hex): Promise<number> {
  const hype = await hypeUsd(client);
  if (asset === NATIVE_HYPE) return hype;
  const { decimals } = await tokenInfo(client, asset);
  const wholePerHype = (await rawPerRawHype(client, asset)) * 10 ** (18 - decimals);
  return hype / wholePerHype;
}

/**
 * The factory's start tick: the tick of "raw paired asset per raw coin" (as if the coin were currency0), rounded up to
 * the tick spacing so the start price is never below the target market cap.
 */
export function startTickFor(startFdvUsd: number, quoteUsd: number, quoteDecimals: number): number {
  const wholeQuotePerCoin = startFdvUsd / TOTAL_SUPPLY / quoteUsd;
  const rawPerRaw = wholeQuotePerCoin * 10 ** (quoteDecimals - 18);
  const tick = Math.log(rawPerRaw) / Math.log(1.0001);
  return Math.ceil(tick / TICK_SPACING) * TICK_SPACING;
}

// ---------------------------------------------------------------------------------------------------- launch

export interface ElysiumPlan {
  quote: TokenInfo;
  route: PoolKey[];
  quoteUsd: number;
  startTick: number;
  devBuyHype: number;
  holderRewardBps: number;
  creatorFeeBps: number;
  /** HYPE the dev buy may spend before it would cross the factory's 10%-of-supply cap. */
  maxDevBuyHype: number;
  /** Share of the dev buy's value lost on the HYPE -> paired asset swap, 0 to 1. */
  swapLoss: number;
  /** The paired asset must be registered first (a probe transfer the bot does itself). */
  needsRegistration: boolean;
}

export async function planElysiumLaunch(proposal: Proposal, client: Client = elysiumPublicClient()): Promise<ElysiumPlan> {
  const quoteAddress = resolvePairAsset(proposal.pairAsset);
  if (quoteAddress !== NATIVE_HYPE && !(await client.getCode({ address: quoteAddress }))) {
    throw new Error(`There is no token contract at ${quoteAddress} on Elysium.`);
  }
  const registry = await client.readContract({ address: elysiumFactory(), abi: factoryAbi, functionName: "registry" });
  const [allowed, status] = await Promise.all([
    client.readContract({ address: registry, abi: registryAbi, functionName: "isAllowed", args: [quoteAddress] }),
    client.readContract({ address: registry, abi: registryAbi, functionName: "statusOf", args: [quoteAddress] })
  ]);
  if (!allowed && status === 3) throw new Error(`${pairLabel(proposal.pairAsset)} is blocked as a paired asset on this launchpad.`);

  const quote = await tokenInfo(client, quoteAddress);
  const route = await findHypeRoute(client, quoteAddress);
  const quoteUsd = await assetUsd(client, quoteAddress);
  const startFdv = config.ELYSIUM_START_FDV_USD;
  const holderRewardBps = proposal.holderRewardBps ?? config.ELYSIUM_HOLDER_REWARD_BPS;
  const creatorFeeBps = config.ELYSIUM_CREATOR_FEE_BPS;
  // In-range the pool is x*y=k with ~startFdv of virtual paired asset; 10% of supply costs about startFdv/9 before fees.
  const feeShare = (PROTOCOL_FEE_BPS + creatorFeeBps + holderRewardBps) / 10_000;
  const maxDevBuyUsd = (startFdv * MAX_DEV_BUY_SHARE) / (1 - MAX_DEV_BUY_SHARE) / (1 - feeShare);
  const hype = quoteAddress === NATIVE_HYPE ? quoteUsd : await hypeUsd(client);
  const devBuyHype = proposal.devBuyEth ?? config.DEFAULT_DEV_BUY_HYPE;
  let swapLoss = 0;
  if (quoteAddress !== NATIVE_HYPE && devBuyHype > 0) {
    const bought = Number(await quoteOrZero(client, NATIVE_HYPE, route, parseDecimalEther(devBuyHype)));
    const fair = devBuyHype * 1e18 * (await rawPerRawHype(client, quoteAddress));
    swapLoss = Math.max(0, 1 - bought / fair);
  }

  return {
    quote,
    route,
    quoteUsd,
    startTick: startTickFor(startFdv, quoteUsd, quote.decimals),
    devBuyHype,
    swapLoss,
    holderRewardBps,
    creatorFeeBps,
    // Keep 5% under the cap for price moves on the HYPE -> paired asset leg.
    maxDevBuyHype: (maxDevBuyUsd / hype) * 0.95,
    needsRegistration: !allowed
  };
}

/** Wallet minimum for a launch: the dev buy plus gas (and a probe buy when the paired asset must be registered). */
export function elysiumMinimumHype(plan: Pick<ElysiumPlan, "devBuyHype" | "needsRegistration">): number {
  return plan.devBuyHype + config.ELYSIUM_GAS_BUFFER_HYPE + (plan.needsRegistration && plan.devBuyHype === 0 ? Number(PROBE_BUY_HYPE) : 0);
}

export async function getHypeBalance(address: string): Promise<number> {
  return Number(formatEther(await elysiumPublicClient().getBalance({ address: getAddress(address) })));
}

/** What's wrong with this plan's initial buy, if anything. */
function devBuyProblem(plan: ElysiumPlan): string | undefined {
  if (config.MAX_DEV_BUY_HYPE > 0 && plan.devBuyHype > config.MAX_DEV_BUY_HYPE) {
    return `initial buy ${plan.devBuyHype} HYPE is above this bot's limit of ${config.MAX_DEV_BUY_HYPE} HYPE`;
  }
  if (plan.devBuyHype > plan.maxDevBuyHype) {
    return `initial buy ${plan.devBuyHype} HYPE would buy more than 10% of supply; the most is about ${plan.maxDevBuyHype.toFixed(3)} HYPE`;
  }
  if (plan.swapLoss > MAX_SWAP_LOSS) {
    return (
      `swapping ${plan.devBuyHype} HYPE for ${plan.quote.symbol} would lose about ${Math.round(plan.swapLoss * 100)}% of it, ` +
      `because there's too little ${plan.quote.symbol} liquidity; use a smaller initial buy or another pair`
    );
  }
  return undefined;
}

/** Adds the problems that would stop this launch, checked before anything is spent. */
export async function checkElysiumLaunch(checks: LaunchChecks, proposal: Proposal, walletAddress: string): Promise<void> {
  if (!elysiumEnabled()) return checks.problem("Elysium launches are off: set ELYSIUM_FACTORY and ELYSIUM_ROUTER");
  if (!isAddress(walletAddress)) return checks.problem("the EVM launch wallet is not a valid address");

  let plan: ElysiumPlan;
  try {
    const client = elysiumPublicClient();
    if (await client.readContract({ address: elysiumFactory(), abi: factoryAbi, functionName: "paused" })) {
      checks.problem("the Elysium launchpad is paused");
    }
    plan = await planElysiumLaunch(proposal, client);
  } catch (error) {
    // An RPC that didn't answer says nothing about the launch, so that's worth another try.
    const noAnswer = error instanceof BaseError && error.walk((cause) => cause instanceof HttpRequestError || cause instanceof TimeoutError);
    if (noAnswer) checks.couldNotCheck("the launch on Elysium", new Error(errorText(error)));
    else checks.problem(errorText(error).replace(/\.$/, ""));
    return;
  }

  const buyProblem = devBuyProblem(plan);
  if (buyProblem) checks.problem(buyProblem);
  try {
    const balance = await getHypeBalance(walletAddress);
    const minimum = elysiumMinimumHype(plan);
    if (balance < minimum) {
      checks.problem(`launch wallet has ${balance.toFixed(6)} HYPE on Elysium; needs about ${minimum.toFixed(6)} HYPE for the initial buy and gas`);
    }
  } catch (error) {
    checks.couldNotCheck("the launch wallet's HYPE balance", error);
  }
}

/** One transaction on the way to a launch. If it may have landed, the launch stops instead of being tried again. */
async function sendStep(sender: EvmSender, label: string, transaction: { to: Hex; data: Hex; value?: bigint }): Promise<TransactionReceipt> {
  const receipt = await sendEvmTransaction(sender, transaction).catch((error) => {
    if (!(error instanceof UnconfirmedTransactionError)) throw error;
    throw new LaunchStoppedError(
      `The coin was not launched. The ${label} before it was sent but couldn't be confirmed, so check it before launching again: ` +
        elysiumTxUrl(error.hash)
    );
  });
  if (receipt.status !== "success") throw new Error(`${label} reverted on-chain: ${elysiumTxUrl(receipt.transactionHash)}`);
  return receipt;
}

/**
 * What a swap paid into the wallet, from its receipt. A balance read right after can still come from before the swap,
 * and would turn the initial buy into nothing. The balance then has to agree: less means the token taxes transfers.
 */
async function receivedFromSwap(client: Client, receipt: TransactionReceipt, token: TokenInfo, wallet: Hex, before: bigint): Promise<bigint> {
  const received = parseEventLogs({ abi: erc20Abi, logs: receipt.logs, eventName: "Transfer" })
    .filter((log) => log.address.toLowerCase() === token.address.toLowerCase() && log.args.to.toLowerCase() === wallet.toLowerCase())
    .reduce((total, log) => total + log.args.value, 0n);

  let gained = 0n;
  for (let attempt = 1; attempt <= 15; attempt += 1) {
    gained = (await client.readContract({ address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [wallet] })) - before;
    if (received > 0n ? gained >= received : gained > 0n) return received > 0n ? received : gained;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(
    gained > 0n
      ? `${token.symbol} takes a cut of every transfer, so it can't be a paired asset.`
      : `the ${token.symbol} from the swap hasn't shown up in the wallet.`
  );
}

/** Lets `spender` take exactly `amount`. Some tokens (USDT's kind) refuse to change an allowance that isn't zero. */
async function approveExactly(sender: EvmSender, client: Client, label: string, token: Hex, spender: Hex, amount: bigint): Promise<void> {
  const owner = sender.walletClient.account.address;
  const current = await client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
  if (current === amount) return;
  const approve = (value: bigint) => ({ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, value] }) });
  if (current > 0n) await sendStep(sender, `${label} reset`, approve(0n));
  await sendStep(sender, label, approve(amount));
}

export async function launchWithElysium(proposal: Proposal, privateKey: Hex, expectedAddress?: string): Promise<LaunchResult> {
  if (proposal.launchpad !== "elysium") throw new Error("Elysium launches only support Elysium proposals.");
  if (!proposal.image) throw new Error("An image is required for Elysium launches.");
  const account = privateKeyToAccount(privateKey);
  if (expectedAddress && account.address.toLowerCase() !== expectedAddress.toLowerCase()) {
    throw new Error("EVM signer private key does not match wallet address.");
  }

  const client = elysiumPublicClient();
  const wallet = elysiumWalletClient(account);
  const plan = await planElysiumLaunch(proposal, client);
  const buyProblem = devBuyProblem(plan);
  if (buyProblem) throw new NonRetryableLaunchError(`Not launched: ${buyProblem}.`);

  const metadataUri = toIpfsUri(await uploadMetadataToPinata(proposal, "elysium"));
  console.log(`[launch:${proposal.id}] Elysium metadata ready: ${metadataUri}`);

  const sender: EvmSender = { publicClient: client, walletClient: wallet, txUrl: elysiumTxUrl };
  const devBuyWei = parseDecimalEther(plan.devBuyHype);
  const quote = plan.quote.address;
  // Set once the bot has swapped HYPE for the paired asset. From then on a new attempt would swap, and spend, again.
  let swappedHype = 0n;

  const prepareAndLaunch = async () => {
    let quoteIn = 0n;
    let value = 0n;
    /** Paired asset bought by the swap below. */
    let bought = 0n;

    // Non-HYPE pairs: buy the paired asset with HYPE first, so the dev buy happens inside createLaunch at the start
    // price (a router buy right after launch would pay the sniper tax).
    if (quote !== NATIVE_HYPE && (devBuyWei > 0n || plan.needsRegistration)) {
      const spend = devBuyWei > 0n ? devBuyWei : parseEther(PROBE_BUY_HYPE);
      const before = await client.readContract({ address: quote, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
      const quoted = await quoteExactIn(client, NATIVE_HYPE, plan.route, spend);
      const minOut = (quoted * BigInt(Math.round((100 - config.DEFAULT_SLIPPAGE_PERCENT) * 100))) / 10_000n;
      const swap = await sendStep(sender, `HYPE -> ${plan.quote.symbol} swap`, {
        to: elysiumRouter(),
        data: encodeFunctionData({
          abi: routerAbi,
          functionName: "swapExactIn",
          args: [NATIVE_HYPE, plan.route, spend, minOut, account.address, BigInt(Math.floor(Date.now() / 1000) + 600)]
        }),
        value: spend
      });
      swappedHype = spend;
      bought = await receivedFromSwap(client, swap, plan.quote, account.address, before);
      quoteIn = devBuyWei > 0n ? bought : 0n;
    } else if (quote === NATIVE_HYPE) {
      quoteIn = devBuyWei;
      value = devBuyWei;
    }

    if (plan.needsRegistration) {
      const registry = await client.readContract({ address: elysiumFactory(), abi: factoryAbi, functionName: "registry" });
      // The registry pulls the probe and gives it back to see whether the token taxes transfers. A tax on a single unit
      // rounds down to nothing, so everything just bought goes through it.
      await approveExactly(sender, client, "paired-asset approval", quote, registry, bought);
      await sendStep(sender, "paired-asset registration", {
        to: registry,
        data: encodeFunctionData({ abi: registryAbi, functionName: "registerQuote", args: [quote, bought] })
      });
    }
    if (quote !== NATIVE_HYPE && quoteIn > 0n) {
      await approveExactly(sender, client, "dev buy approval", quote, elysiumFactory(), quoteIn);
    }

    const params = {
      name: proposal.name,
      symbol: proposal.symbol,
      metadataURI: metadataUri,
      quote,
      startTick: plan.startTick,
      creatorFeeBps: plan.creatorFeeBps,
      holderRewardBps: plan.holderRewardBps,
      devBuyQuoteIn: quoteIn,
      // The pool is created and bought in the same transaction, so nobody can move the price first.
      devBuyMinOut: 0n
    };
    await client.simulateContract({ account, address: elysiumFactory(), abi: factoryAbi, functionName: "createLaunch", args: [params], value });
    return sendEvmLaunch(sender, "Elysium", {
      to: elysiumFactory(),
      data: encodeFunctionData({ abi: factoryAbi, functionName: "createLaunch", args: [params] }),
      value
    });
  };
  const receipt = await prepareAndLaunch().catch((error) => {
    if (swappedHype === 0n || error instanceof LaunchSentError) throw error;
    throw new LaunchStoppedError(
      `The launch stopped after the bot swapped ${formatEther(swappedHype)} HYPE for ${plan.quote.symbol}: ${errorText(error)} ` +
        `The ${plan.quote.symbol} is in the launch wallet (${account.address}). Launching again swaps HYPE again.`
    );
  });
  const hash = receipt.transactionHash;

  // The HYPE is already spent, so a missing event must not turn a successful launch into a reported failure.
  const [created] = parseEventLogs({ abi: factoryAbi, logs: receipt.logs, eventName: "LaunchCreated" });
  if (!created) console.warn(`[launch:${proposal.id}] Elysium launch ${hash} succeeded but LaunchCreated did not decode`);
  const rewards = plan.holderRewardBps / 100;
  const rewardText = rewards > 0 ? ` Holders earn ${rewards}% of every trade in ${plan.quote.symbol}.` : "";

  return {
    launchpad: "elysium",
    dryRun: false,
    mint: created?.args.token,
    signature: hash,
    explorerUrl: elysiumTxUrl(hash),
    metadataUri,
    message: created
      ? `Launched ${proposal.name} ($${proposal.symbol}) on Elysium, paired with ${plan.quote.symbol}.${rewardText}`
      : `Launched ${proposal.name} ($${proposal.symbol}) on Elysium. The bot couldn't read the new token's address, so open ` +
        "the transaction in the explorer to find it."
  };
}

export function formatTokenAmount(amount: bigint, decimals: number, symbol: string): string {
  const value = Number(formatUnits(amount, decimals));
  if (amount > 0n && value < 0.000001) return `&lt;0.000001 ${symbol}`;
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 6 })} ${symbol}`;
}

export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return ((error as { shortMessage?: string }).shortMessage ?? error.message).split("\n")[0];
}
