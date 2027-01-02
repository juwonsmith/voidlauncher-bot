import dotenv from "dotenv";
import { z } from "zod";

dotenv.config({ override: true });

const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  ADMIN_TELEGRAM_IDS: z.string().min(1),
  ALLOW_GROUP_ADMINS: z
    .string()
    .default("true")
    .transform((value) => value.toLowerCase() !== "false"),
  DATABASE_PATH: z.string().default("./data/bot.sqlite"),
  DATABASE_URL: z.string().min(1).optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),
  DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  DRY_RUN: z
    .string()
    .default("true")
    .transform((value) => value.toLowerCase() !== "false"),
  PUMPFUN_SIGNER_PRIVATE_KEY: z.string().optional(),
  PUMPFUN_FEE_SHARES: z.string().default(""),
  PLATFORM_TREASURY_WALLET: z.string().default(""),
  PLATFORM_FEE_SOL: z.coerce.number().min(0).default(0),
  PUMPPORTAL_API_KEY: z.string().optional(),
  BAGS_API_KEY: z.string().optional(),
  PINATA_JWT: z.string().optional(),
  SOLANA_RPC_URL: z.string().default("https://api.mainnet-beta.solana.com"),
  ROBINHOOD_RPC_URL: z.string().default("https://rpc.mainnet.chain.robinhood.com"),
  // Launchpad for Robinhood Chain proposals: Pons (where most Robinhood Chain launches happen) or Bags as a backup.
  ROBINHOOD_LAUNCHPAD: z.enum(["pons", "bags"]).default("pons"),
  ROBINHOOD_PLATFORM_TREASURY_WALLET: z.string().default(""),
  ROBINHOOD_PLATFORM_FEE_ETH: z.coerce.number().min(0).default(0),
  DEFAULT_DEV_BUY_ETH: z.coerce.number().min(0).default(0.01),
  // Elysium (Kinetiq's L2 over HyperEVM, HYPE gas) launches go through the Elysium Pairs launchpad contracts
  // (Desktop/elysium-pairs/contracts). Launches stay off until ELYSIUM_FACTORY and ELYSIUM_ROUTER are set.
  ELYSIUM_RPC_URL: z.string().default("https://rpc.elysium.kinetiq.xyz"),
  ELYSIUM_CHAIN_ID: z.coerce.number().int().positive().default(99901),
  ELYSIUM_EXPLORER_URL: z.string().default("https://elysium.kinetiq.xyz"),
  ELYSIUM_FACTORY: z.string().default(""),
  ELYSIUM_ROUTER: z.string().default(""),
  // Factories the launchpad used before (comma-separated). Their coins keep earning, so fee claims still look there.
  ELYSIUM_OLD_FACTORIES: z.string().default("0x9A5b6E0F7a2b7d98b8B55130961ebb45a0Bc13db"),
  // Uniswap v4 PoolManager on Elysium (Uniswap sdk-core addresses.ts) and canonical USDC.
  ELYSIUM_POOL_MANAGER: z.string().default("0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1"),
  ELYSIUM_USDC: z.string().default("0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65"),
  // First block to search for pools and launches; set it to the launchpad's deploy block to keep log queries small.
  ELYSIUM_START_BLOCK: z.coerce.number().int().min(0).default(0),
  ELYSIUM_START_FDV_USD: z.coerce.number().positive().default(5000),
  ELYSIUM_CREATOR_FEE_BPS: z.coerce.number().int().min(0).max(100).default(50),
  ELYSIUM_HOLDER_REWARD_BPS: z.coerce.number().int().refine((value) => [0, 100, 300].includes(value)).default(100),
  DEFAULT_DEV_BUY_HYPE: z.coerce.number().min(0).default(0.1),
  ELYSIUM_GAS_BUFFER_HYPE: z.coerce.number().min(0).default(0.02),
  BALANCE_CHECK_TIMEOUT_MS: z.coerce.number().int().positive().default(12000),
  BALANCE_CHECK_ATTEMPTS: z.coerce.number().int().positive().default(3),
  DEFAULT_DEV_BUY_SOL: z.coerce.number().positive().default(0.01),
  MAX_DEV_BUY_SOL: z.coerce.number().min(0).default(0),
  MAX_DEV_BUY_ETH: z.coerce.number().min(0).default(0),
  MAX_DEV_BUY_HYPE: z.coerce.number().min(0).default(0),
  GROUP_DAILY_LAUNCH_LIMIT: z.coerce.number().int().min(0).default(0),
  USER_DAILY_LAUNCH_LIMIT: z.coerce.number().int().min(0).default(0),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(10_000),
  RATE_LIMIT_MAX_UPDATES: z.coerce.number().int().positive().default(12),
  DEFAULT_SLIPPAGE_PERCENT: z.coerce.number().positive().max(50).default(10),
  DEFAULT_PRIORITY_FEE_SOL: z.coerce.number().positive().default(0.00005),
  BONK_QUOTE_MINT: z.string().default(""),
  LOCAL_LAUNCH_MIN_SOL_BUFFER: z.coerce.number().positive().default(0.015),
  PUMP_MINT_SUFFIX: z.string().default(""),
  BONK_MINT_SUFFIX: z.string().default(""),
  BAGS_MINT_SUFFIX: z.string().default(""),
  PUMP_MINT_MAX_ATTEMPTS: z.coerce.number().int().positive().default(25000000),
  PUMP_MINT_POOL_SIZE: z.coerce.number().int().positive().default(3),
  PUMP_MINT_WORKERS: z.coerce.number().int().positive().default(4),
  TROJAN_REF_CODE: z.string().optional(),
  TROJAN_LINK_TEMPLATE: z.string().default("https://t.me/solana_trojanbot?start=r-{ref}-{mint}"),
  BASED_LINK_TEMPLATE: z.string().default("https://t.me/based_eth_bot?start=r_<referral>_b_{mint}"),
  AXIOM_LINK_TEMPLATE: z.string().default("https://axiom.trade/t/{mint}/@thadev?chain=sol"),
  LAUNCH_MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
  LAUNCH_RETRY_DELAY_MS: z.coerce.number().int().positive().default(3000),
  LAUNCH_CONFIRM_ATTEMPTS: z.coerce.number().int().positive().default(20),
  LAUNCH_CONFIRM_DELAY_MS: z.coerce.number().int().positive().default(3000),
  LAUNCH_JOB_MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
  MAX_IMAGE_BYTES: z.coerce.number().int().positive().default(2_000_000),
  IMAGE_DOWNLOAD_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  // Tests only: lets a local fake server stand in for an image host.
  ALLOW_PRIVATE_IMAGE_URLS: z
    .string()
    .default("false")
    .transform((value) => value.toLowerCase() === "true"),
  MIN_IMAGE_DIMENSION: z.coerce.number().int().positive().default(256),
  MAX_IMAGE_DIMENSION: z.coerce.number().int().positive().default(2048),
  REQUIRE_SQUARE_IMAGE: z
    .string()
    .default("true")
    .transform((value) => value.toLowerCase() !== "false"),
  HEALTHCHECK_PORT: z.coerce.number().int().min(0).default(0),
  LOG_DIR: z.string().default("./logs"),
  WALLET_ENCRYPTION_KEY: z.string().optional(),
  // Keys that older wallets were encrypted with (comma-separated), e.g. a local data/wallet.key from before the
  // move to Render. New wallets always use WALLET_ENCRYPTION_KEY; these are only tried when it can't decrypt.
  WALLET_ENCRYPTION_LEGACY_KEYS: z.string().default(""),
  // Custom CA orders: "length:fee" pairs in SOL, e.g. "3:0.05,4:0.1". Empty turns the feature off.
  CUSTOM_CA_FEES_SOL: z.string().default(""),
  // Grinder speed used for wait estimates; measured ~40k/s on a 4-core PC with the Rust worker.
  CUSTOM_CA_KEYS_PER_SECOND: z.coerce.number().positive().default(40_000),
  CUSTOM_CA_MAX_WAIT_MINUTES: z.coerce.number().positive().default(60),
  // Shared secret the grinder sends to /grinder/* on the health server. At least 24 characters.
  GRINDER_API_TOKEN: z.string().optional(),
  // Render sets RENDER=true on every service; its filesystem is wiped on each restart and deploy.
  RENDER: z
    .string()
    .default("false")
    .transform((value) => value.toLowerCase() === "true"),
  // "Dex paid": group admins buy DexScreener's Enhanced Token Info for a token through Bags, paid from the group wallet.
  DEX_ORDERS_ENABLED: z
    .string()
    .default("false")
    .transform((value) => value.toLowerCase() === "true"),
  // The most one order may cost, in USDC. Orders are paid in USDC: Bags' SOL option is a swap the bot can't check.
  DEX_ORDER_MAX_USDC: z.coerce.number().positive().default(350),
  // How often paid orders are checked until DexScreener approves or rejects them.
  DEX_ORDER_POLL_MS: z.coerce.number().int().positive().default(120_000),
  // Group first buy: members of a group buy a Pump.fun coin in the moment it launches, each from their own wallet. See
  // groupBuy.ts. Off unless turned on here, and then still off for every coin until someone turns it on for that coin.
  GROUP_FIRST_BUY_ENABLED: z
    .string()
    .default("false")
    .transform((value) => value.toLowerCase() === "true"),
  // Only these groups can turn it on: chat ids, separated by commas. Empty means every group.
  GROUP_FIRST_BUY_CHAT_IDS: z
    .string()
    .default("")
    .transform((value) => value.split(",").map((id) => id.trim()).filter(Boolean)),
  GROUP_FIRST_BUY_MAX_MEMBERS: z.coerce.number().int().min(1).max(8).default(8),
  // Shares of the coin's supply, in percent. The total counts the launch's own first buy.
  GROUP_FIRST_BUY_MEMBER_PERCENT: z.coerce.number().positive().max(5).default(2),
  GROUP_FIRST_BUY_TOTAL_PERCENT: z.coerce.number().positive().max(20).default(10),
  GROUP_FIRST_BUY_OPEN_MINUTES: z.coerce.number().int().positive().max(1440).default(30),
  // Jito sends the launch and the members' buys as one bundle. The launching wallet pays this tip; Jito's minimum is 0.000001.
  JITO_TIP_SOL: z.coerce.number().min(0.000001).max(0.01).default(0.00005),
  JITO_BLOCK_ENGINE_URL: z.string().default("https://mainnet.block-engine.jito.wtf"),
  BAGS_API_URL: z.string().default("https://public-api-v2.bags.fm/api/v1"),
  DEXSCREENER_API_URL: z.string().default("https://api.dexscreener.com")
});

export const config = envSchema.parse(process.env);

export const adminTelegramIds = new Set(
  config.ADMIN_TELEGRAM_IDS.split(",")
    .map((id) => Number(id.trim()))
    .filter((id) => Number.isFinite(id))
);

export function requireAdmin(userId: number | undefined): boolean {
  return userId !== undefined && adminTelegramIds.has(userId);
}
