// Elysium launches (Kinetiq's L2 over HyperEVM, HYPE gas) through the Elysium Pairs launchpad: a coin can be paired
// with any token, 100% of supply is locked in a Uniswap v4 pool, and holders earn a share of every trade paid in the
// paired token. Contracts and spec: Desktop/elysium-pairs (contracts/src, SPEC.md).
import {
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
  type Hex,
  type PrivateKeyAccount
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { config } from "../config.js";
import { LaunchSentError, LaunchStoppedError } from "../launchErrors.js";
import type { LaunchResult, Proposal } from "../types.js";
import { UnconfirmedTransactionError, sendEvmLaunch, sendEvmTransaction, type EvmSender } from "./evmLaunch.js";
import { uploadMetadataToPinata } from "./metadata.js";
import { toIpfsUri } from "./pons.js";

export const NATIVE_HYPE = zeroAddress;
const TICK_SPACING = 200;
const TOTAL_SUPPLY = 1_000_000_000;
const MAX_DEV_BUY_SHARE = 0.1; // the factory refuses dev buys over 10% of supply
const PROTOCOL_FEE_BPS = 30;
/** Small HYPE buy used to get a probe amount of an unregistered paired token. */
const PROBE_BUY_HYPE = "0.001";

export const elysiumChain = defineChain({
  id: config.ELYSIUM_CHAIN_ID,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [config.ELYSIUM_RPC_URL] } },
  blockExplorers: { default: { name: "Elysium Explorer", url: config.ELYSIUM_EXPLORER_URL } }
});

// No JSON-RPC batching: Elysium's public (Conduit) RPC rate-limits batches.
export function elysiumPublicClient() {
  return createPublicClient({ chain: elysiumChain, transport: http(config.ELYSIUM_RPC_URL, { retryCount: 4 }), pollingInterval: 500 });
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
  "function claimHolder(address[] tokens) returns (uint256[])"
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

async function deepestHypePool(client: Client, target: Hex): Promise<PoolKey> {
  const logs = await client.getLogs({
    address: getAddress(config.ELYSIUM_POOL_MANAGER),
    event: initializeEvent,
    args: { currency0: NATIVE_HYPE, currency1: target },
    fromBlock: 0n,
    toBlock: "latest"
  });
  let best: { key: PoolKey; liquidity: bigint } | undefined;
  for (const log of logs) {
    const { id, fee, tickSpacing, hooks } = log.args;
    if (id === undefined || fee === undefined || tickSpacing === undefined || hooks !== zeroAddress) continue;
    const [, , liquidity] = await client.readContract({ address: elysiumRouter(), abi: routerAbi, functionName: "poolState", args: [id] });
    if (!best || liquidity > best.liquidity) {
      best = { key: { currency0: NATIVE_HYPE, currency1: target, fee, tickSpacing, hooks: zeroAddress }, liquidity };
    }
  }
  if (!best || best.liquidity === 0n) {
    const { symbol } = await tokenInfo(client, target).catch(() => ({ symbol: target }));
    throw new Error(`No HYPE/${symbol} Uniswap v4 pool with liquidity on Elysium, so the bot can't price or buy it.`);
  }
  return best.key;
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

  return {
    quote,
    route,
    quoteUsd,
    startTick: startTickFor(startFdv, quoteUsd, quote.decimals),
    devBuyHype: proposal.devBuyEth ?? config.DEFAULT_DEV_BUY_HYPE,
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

/** Problems that would stop this launch, checked before anything is spent. */
export async function elysiumLaunchProblems(proposal: Proposal, walletAddress: string): Promise<string[]> {
  const problems: string[] = [];
  if (!elysiumEnabled()) return ["Elysium launches are off: set ELYSIUM_FACTORY and ELYSIUM_ROUTER."];
  if (!isAddress(walletAddress)) problems.push("the EVM launch wallet is not a valid address");

  let plan: ElysiumPlan;
  try {
    const client = elysiumPublicClient();
    if (await client.readContract({ address: elysiumFactory(), abi: factoryAbi, functionName: "paused" })) {
      problems.push("the Elysium launchpad is paused");
    }
    plan = await planElysiumLaunch(proposal, client);
  } catch (error) {
    problems.push(errorText(error));
    return problems;
  }

  if (plan.devBuyHype > plan.maxDevBuyHype) {
    problems.push(
      `initial buy ${plan.devBuyHype} HYPE would buy more than 10% of supply; the most is about ${plan.maxDevBuyHype.toFixed(3)} HYPE`
    );
  }
  try {
    const balance = await getHypeBalance(walletAddress);
    const minimum = elysiumMinimumHype(plan);
    if (balance < minimum) {
      problems.push(`launch wallet has ${balance.toFixed(6)} HYPE on Elysium; needs about ${minimum.toFixed(6)} HYPE for the initial buy and gas`);
    }
  } catch (error) {
    console.warn(`[preflight:${proposal.id}] could not read Elysium wallet balance: ${errorText(error)}`);
  }
  return problems;
}

/** One transaction on the way to a launch. If it may have landed, the launch stops instead of being tried again. */
async function sendStep(sender: EvmSender, label: string, transaction: { to: Hex; data: Hex; value?: bigint }): Promise<void> {
  const receipt = await sendEvmTransaction(sender, transaction).catch((error) => {
    if (!(error instanceof UnconfirmedTransactionError)) throw error;
    throw new LaunchStoppedError(
      `The coin was not launched. The ${label} before it was sent but couldn't be confirmed, so check it before launching again: ` +
        elysiumTxUrl(error.hash)
    );
  });
  if (receipt.status !== "success") throw new Error(`${label} reverted on-chain: ${elysiumTxUrl(receipt.transactionHash)}`);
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
  if (plan.devBuyHype > plan.maxDevBuyHype) {
    throw new Error(`Initial buy is over the 10% cap: use at most ${plan.maxDevBuyHype.toFixed(3)} HYPE.`);
  }

  const metadataUri = toIpfsUri(await uploadMetadataToPinata(proposal, "elysium"));
  console.log(`[launch:${proposal.id}] Elysium metadata ready: ${metadataUri}`);

  const sender: EvmSender = { publicClient: client, walletClient: wallet, txUrl: elysiumTxUrl };
  const devBuyWei = parseEther(String(plan.devBuyHype));
  const quote = plan.quote.address;
  // Set once the bot has swapped HYPE for the paired asset. From then on a new attempt would swap, and spend, again.
  let swappedHype = 0n;

  const prepareAndLaunch = async () => {
    let quoteIn = 0n;
    let value = 0n;

    // Non-HYPE pairs: buy the paired asset with HYPE first, so the dev buy happens inside createLaunch at the start
    // price (a router buy right after launch would pay the sniper tax).
    if (quote !== NATIVE_HYPE && (devBuyWei > 0n || plan.needsRegistration)) {
      const spend = devBuyWei > 0n ? devBuyWei : parseEther(PROBE_BUY_HYPE);
      const before = await client.readContract({ address: quote, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
      const { result: quoted } = await client.simulateContract({
        account,
        address: elysiumRouter(),
        abi: routerAbi,
        functionName: "quoteExactIn",
        args: [NATIVE_HYPE, plan.route, spend]
      });
      const minOut = (quoted * BigInt(Math.round((100 - config.DEFAULT_SLIPPAGE_PERCENT) * 100))) / 10_000n;
      await sendStep(sender, `HYPE -> ${plan.quote.symbol} swap`, {
        to: elysiumRouter(),
        data: encodeFunctionData({
          abi: routerAbi,
          functionName: "swapExactIn",
          args: [NATIVE_HYPE, plan.route, spend, minOut, account.address, BigInt(Math.floor(Date.now() / 1000) + 600)]
        }),
        value: spend
      });
      swappedHype = spend;
      const after = await client.readContract({ address: quote, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
      quoteIn = devBuyWei > 0n ? after - before : 0n;
    } else if (quote === NATIVE_HYPE) {
      quoteIn = devBuyWei;
      value = devBuyWei;
    }

    if (plan.needsRegistration) {
      const registry = await client.readContract({ address: elysiumFactory(), abi: factoryAbi, functionName: "registry" });
      await sendStep(sender, "paired-asset approval", {
        to: quote,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [registry, 1n] })
      });
      await sendStep(sender, "paired-asset registration", {
        to: registry,
        data: encodeFunctionData({ abi: registryAbi, functionName: "registerQuote", args: [quote, 1n] })
      });
    }
    if (quote !== NATIVE_HYPE && quoteIn > 0n) {
      await sendStep(sender, "dev buy approval", {
        to: quote,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [elysiumFactory(), quoteIn] })
      });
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
