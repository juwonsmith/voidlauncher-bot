import dns from "node:dns";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { config } from "./config.js";
import { skipsApproval } from "./launchPolicy.js";
import type { CoinIdeaInput, Launchpad, Proposal } from "./types.js";

if (!config.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL is required. Configure a persistent Postgres database before starting the bot."
  );
}

// Some Windows/ISP combinations resolve Neon's IPv6 address without providing
// a working IPv6 route. Prefer IPv4 while retaining normal DNS fallback.
dns.setDefaultResultOrder("ipv4first");

const pool = new Pool({
  connectionString: config.DATABASE_URL,
  max: config.DATABASE_POOL_MAX,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: config.DATABASE_CONNECT_TIMEOUT_MS
});

pool.on("error", (error) => {
  console.error("Unexpected Postgres pool error", error);
});

const databaseReady = initializeDatabase();

export interface VanityMint {
  id: number;
  suffix: string;
  address: string;
  secretKeyBase58: string;
}

export interface StoredWallet {
  id: number;
  scope: "group" | "user" | "group_portal" | "group_evm" | "user_evm";
  scopeId: string;
  address: string;
  encryptedSecretKey: string;
  encryptedApiKey?: string;
  provider: "local" | "pumpportal" | "evm";
  createdAt: string;
}

export interface AuditLogInput {
  action: string;
  actorId?: number;
  actorUsername?: string;
  chatId?: string;
  proposalId?: number;
  details?: unknown;
}

export interface LaunchAttemptInput {
  proposalId: number;
  launchpad: string;
  mode: "api" | "group" | "personal";
  payerAddress?: string;
  chatId?: string;
  actorId?: number;
}

export interface LaunchAttemptUpdate {
  status: "success" | "failed";
  signature?: string;
  mint?: string;
  error?: string;
}

export interface LaunchJob {
  id: number;
  proposalId: number;
  launchpad: string;
  mode: "api" | "group" | "personal";
  chatId: string;
  actorId?: number;
  actorUsername?: string;
  status: "queued" | "running" | "success" | "failed";
  attempts: number;
  lastError?: string;
  signature?: string;
  mint?: string;
  createdAt: string;
  runAfter: string;
  startedAt?: string;
  completedAt?: string;
  /** Failed without the bot learning whether the launch went through. */
  outcomeUnknown: boolean;
}

export interface CustomCaOrder {
  proposalId: number;
  chatId: string;
  status: "pending" | "ready" | "reserved" | "used" | "cancelled";
  address?: string;
  encryptedSecretKey?: string;
  createdAt: string;
  readyAt?: string;
}

export interface PendingCustomCaOrder {
  proposalId: number;
  position: "start" | "end";
  pattern: string;
}

export interface LaunchJobInput {
  proposalId: number;
  launchpad: string;
  mode: LaunchJob["mode"];
  chatId: string;
  actorId?: number;
  actorUsername?: string;
}

/** Wallets kept per group, under the group's chat id. */
export const GROUP_WALLET_SCOPES: StoredWallet["scope"][] = ["group", "group_portal", "group_evm"];

export const GROUP_MOVED =
  "This group has become a supergroup, so its wallets are with the new group now. Use the bot there.";

/** What moveGroupToChat did. Running it again for the same group finds nothing left to move. */
export interface GroupMove {
  /** False when this upgrade had already been recorded: Telegram sends two messages for each, and they can repeat. */
  firstSeen: boolean;
  proposals: number;
  launchJobs: number;
  launchAttempts: number;
  customCaOrders: number;
  /** Now under the new chat id: the same wallets as before. */
  movedWallets: StoredWallet[];
  /** Left under the old chat id, untouched, because the new chat already had a wallet for that scope. */
  keptWallets: StoredWallet[];
}

async function initializeDatabase(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS proposals (
      id BIGSERIAL PRIMARY KEY,
      launchpad TEXT NOT NULL,
      name TEXT NOT NULL,
      symbol TEXT NOT NULL,
      description TEXT NOT NULL,
      website TEXT,
      telegram TEXT,
      twitter TEXT,
      image TEXT,
      dev_buy_sol DOUBLE PRECISION,
      dev_buy_eth DOUBLE PRECISION,
      pumpfun_cashback BOOLEAN,
      pumpfun_fee_shares TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_by BIGINT NOT NULL,
      created_by_username TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      approved_by BIGINT,
      approved_at TIMESTAMPTZ,
      rejection_reason TEXT,
      launch_signature TEXT
    );

    CREATE TABLE IF NOT EXISTS vanity_mints (
      id BIGSERIAL PRIMARY KEY,
      suffix TEXT NOT NULL,
      address TEXT NOT NULL UNIQUE,
      secret_key_base58 TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'available',
      created_at TIMESTAMPTZ NOT NULL,
      reserved_at TIMESTAMPTZ,
      used_at TIMESTAMPTZ,
      proposal_id BIGINT
    );

    CREATE INDEX IF NOT EXISTS idx_vanity_mints_status_suffix
      ON vanity_mints(status, suffix, id);

    CREATE TABLE IF NOT EXISTS wallets (
      id BIGSERIAL PRIMARY KEY,
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      address TEXT NOT NULL UNIQUE,
      encrypted_secret_key TEXT NOT NULL,
      encrypted_api_key TEXT,
      provider TEXT NOT NULL DEFAULT 'local',
      created_at TIMESTAMPTZ NOT NULL,
      UNIQUE(scope, scope_id)
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id BIGSERIAL PRIMARY KEY,
      action TEXT NOT NULL,
      actor_id BIGINT,
      actor_username TEXT,
      chat_id TEXT,
      proposal_id BIGINT,
      details JSONB,
      created_at TIMESTAMPTZ NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);

    CREATE TABLE IF NOT EXISTS launch_attempts (
      id BIGSERIAL PRIMARY KEY,
      proposal_id BIGINT NOT NULL,
      launchpad TEXT NOT NULL,
      mode TEXT NOT NULL,
      payer_address TEXT,
      chat_id TEXT,
      actor_id BIGINT,
      status TEXT NOT NULL,
      signature TEXT,
      mint TEXT,
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      completed_at TIMESTAMPTZ
    );

    CREATE INDEX IF NOT EXISTS idx_launch_attempts_proposal ON launch_attempts(proposal_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_launch_attempts_chat ON launch_attempts(chat_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_launch_attempts_actor ON launch_attempts(actor_id, created_at);

    CREATE TABLE IF NOT EXISTS launch_jobs (
      id BIGSERIAL PRIMARY KEY,
      proposal_id BIGINT NOT NULL,
      launchpad TEXT NOT NULL,
      mode TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      actor_id BIGINT,
      actor_username TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      signature TEXT,
      mint TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      run_after TIMESTAMPTZ NOT NULL,
      started_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ
    );

    CREATE INDEX IF NOT EXISTS idx_launch_jobs_status_run_after ON launch_jobs(status, run_after, id);
    CREATE INDEX IF NOT EXISTS idx_launch_jobs_proposal ON launch_jobs(proposal_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_launch_jobs_active_proposal_mode
      ON launch_jobs(proposal_id, mode) WHERE status IN ('queued', 'running');

    -- "Dex paid" orders a group placed through Bags and paid from its wallet. See dexPaid.ts.
    CREATE TABLE IF NOT EXISTS dex_orders (
      id BIGSERIAL PRIMARY KEY,
      token_address TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      order_uuid TEXT NOT NULL UNIQUE,
      payer_address TEXT NOT NULL,
      recipient_address TEXT NOT NULL,
      lamports BIGINT NOT NULL,
      usdc BIGINT NOT NULL DEFAULT 0,
      price_usdc DOUBLE PRECISION NOT NULL,
      signature TEXT NOT NULL UNIQUE,
      last_valid_block_height BIGINT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      created_by BIGINT,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_dex_orders_token ON dex_orders(token_address, id);
    CREATE INDEX IF NOT EXISTS idx_dex_orders_status ON dex_orders(status, id);

    ALTER TABLE proposals
      ADD COLUMN IF NOT EXISTS custom_ca_position TEXT,
      ADD COLUMN IF NOT EXISTS custom_ca_pattern TEXT,
      ADD COLUMN IF NOT EXISTS custom_ca_fee_sol DOUBLE PRECISION;

    CREATE TABLE IF NOT EXISTS custom_ca_orders (
      proposal_id BIGINT PRIMARY KEY REFERENCES proposals(id),
      chat_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      address TEXT UNIQUE,
      encrypted_secret_key TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      ready_at TIMESTAMPTZ,
      reserved_at TIMESTAMPTZ,
      used_at TIMESTAMPTZ
    );

    CREATE INDEX IF NOT EXISTS idx_custom_ca_orders_status ON custom_ca_orders(status, proposal_id);

    ALTER TABLE proposals ADD COLUMN IF NOT EXISTS chat_id TEXT;
    ALTER TABLE proposals
      ADD COLUMN IF NOT EXISTS pair_asset TEXT,
      ADD COLUMN IF NOT EXISTS holder_reward_bps INTEGER;
    CREATE INDEX IF NOT EXISTS idx_proposals_chat_status ON proposals(chat_id, status, id);

    -- Ideas from before chat_id existed: a custom CA order recorded where its idea was submitted.
    UPDATE proposals
      SET chat_id = custom_ca_orders.chat_id
      FROM custom_ca_orders
      WHERE proposals.chat_id IS NULL AND custom_ca_orders.proposal_id = proposals.id;

    -- Groups that became supergroups, and so got a new chat id. See moveGroupToChat.
    CREATE TABLE IF NOT EXISTS chat_migrations (
      from_chat_id TEXT PRIMARY KEY,
      to_chat_id TEXT NOT NULL,
      migrated_at TIMESTAMPTZ NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chat_migrations_to ON chat_migrations(to_chat_id);

    -- /idea drafts, so a restart doesn't lose them halfway.
    CREATE TABLE IF NOT EXISTS wizard_drafts (
      draft_key TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      touched_at TIMESTAMPTZ NOT NULL
    );

    -- heartbeat_at: the bot running the job is still alive. outcome_unknown: it failed, but the launch may have gone out.
    ALTER TABLE launch_jobs
      ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS outcome_unknown BOOLEAN NOT NULL DEFAULT FALSE;

    -- Group first buys: members buying a coin as it launches. See groupBuy.ts. One per idea, kept once it's over.
    -- mint, launch_signature and last_valid_block_height are saved before anything is sent, so a bot that restarts can
    -- find out what happened instead of launching again.
    CREATE TABLE IF NOT EXISTS group_buys (
      proposal_id BIGINT PRIMARY KEY REFERENCES proposals(id),
      status TEXT NOT NULL,
      opened_by BIGINT NOT NULL,
      opened_at TIMESTAMPTZ NOT NULL,
      closes_at TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      board_chat_id TEXT,
      board_message_id BIGINT,
      job_id BIGINT,
      mint TEXT,
      launch_signature TEXT,
      last_valid_block_height BIGINT
    );

    CREATE INDEX IF NOT EXISTS idx_group_buys_status ON group_buys(status);

    -- Their order of joining is the order they buy in. No keys in here, only the address of the member's own wallet.
    CREATE TABLE IF NOT EXISTS group_buy_members (
      id BIGSERIAL PRIMARY KEY,
      proposal_id BIGINT NOT NULL REFERENCES group_buys(proposal_id),
      user_id BIGINT NOT NULL,
      name TEXT NOT NULL,
      wallet_address TEXT NOT NULL,
      lamports BIGINT NOT NULL,
      reserved_lamports BIGINT NOT NULL,
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL,
      tokens BIGINT,
      signature TEXT,
      error TEXT,
      joined_at TIMESTAMPTZ NOT NULL,
      UNIQUE (proposal_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_group_buy_members_user ON group_buy_members(user_id, status);
  `);
}

export async function assertDatabaseReady(): Promise<void> {
  await databaseReady;
  await pool.query("SELECT 1");
}

export async function closeDatabase(): Promise<void> {
  await pool.end();
}

function mapWallet(row: QueryResultRow): StoredWallet {
  return {
    id: Number(row.id),
    scope: row.scope as StoredWallet["scope"],
    scopeId: String(row.scope_id),
    address: String(row.address),
    encryptedSecretKey: String(row.encrypted_secret_key),
    encryptedApiKey: row.encrypted_api_key ? String(row.encrypted_api_key) : undefined,
    provider: (row.provider ? String(row.provider) : "local") as StoredWallet["provider"],
    createdAt: asIso(row.created_at)
  };
}

export async function getWallet(scope: StoredWallet["scope"], scopeId: string): Promise<StoredWallet | undefined> {
  await databaseReady;
  const result = await pool.query("SELECT * FROM wallets WHERE scope = $1 AND scope_id = $2", [scope, scopeId]);
  return result.rows[0] ? mapWallet(result.rows[0]) : undefined;
}

export async function listWallets(scope: StoredWallet["scope"]): Promise<StoredWallet[]> {
  await databaseReady;
  const result = await pool.query("SELECT * FROM wallets WHERE scope = $1 ORDER BY created_at DESC", [scope]);
  return result.rows.map(mapWallet);
}

export async function createWalletRecord(
  scope: StoredWallet["scope"],
  scopeId: string,
  address: string,
  encryptedSecretKey: string,
  provider: StoredWallet["provider"] = "local",
  encryptedApiKey?: string
): Promise<StoredWallet> {
  await databaseReady;
  // Never a new group wallet under the id of a group that became a supergroup: nobody could reach it any more.
  const result = await pool.query(
    `INSERT INTO wallets (scope, scope_id, address, encrypted_secret_key, encrypted_api_key, provider, created_at)
     SELECT $1, $2, $3, $4, $5, $6, NOW()
     WHERE NOT ($1 = ANY($7::text[]) AND EXISTS (SELECT 1 FROM chat_migrations WHERE from_chat_id = $2))
     ON CONFLICT (scope, scope_id) DO NOTHING
     RETURNING *`,
    [scope, scopeId, address, encryptedSecretKey, encryptedApiKey ?? null, provider, GROUP_WALLET_SCOPES]
  );
  if (result.rows[0]) return mapWallet(result.rows[0]);
  const existing = await getWallet(scope, scopeId);
  if (existing) return existing;
  if (GROUP_WALLET_SCOPES.includes(scope) && (await currentGroupChatId(scopeId)) !== scopeId) throw new Error(GROUP_MOVED);
  throw new Error("Failed to read wallet after insert.");
}

/**
 * Follows a group to the new chat id Telegram gave it when it became a supergroup: its wallets, its ideas, its launch
 * jobs (queued ones would otherwise look for the wallet under the old id), its launch attempts (the group's daily launch
 * limit counts them) and its custom CA orders (the "ready" notice goes to the order's chat).
 *
 * A wallet is never overwritten or deleted, because it may hold funds. When the new chat already has a wallet for a
 * scope, for example because someone ran /groupwallet there before this ran, that wallet stays the group's launch wallet
 * and the old one is left as it is under the old chat id. The recorded migration links the two, so the group's owner
 * can still export the old one and /claimfees still claims its fees (listEarlierGroupWallets).
 *
 * Safe to run any number of times, in any order: what has already moved isn't there to move again.
 */
export async function moveGroupToChat(fromChatId: string, toChatId: string): Promise<GroupMove> {
  await databaseReady;
  if (fromChatId === toChatId) throw new Error(`Chat ${fromChatId} can't move to itself.`);
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTransaction((client) => moveGroupRows(client, fromChatId, toChatId));
    } catch (error) {
      // A wallet was created under the new id while this ran. The next run sees it and leaves the old one where it is.
      if (!isUniqueViolation(error) || attempt >= 3) throw error;
    }
  }
}

async function moveGroupRows(client: PoolClient, fromChatId: string, toChatId: string): Promise<GroupMove> {
  const recorded = await client.query(
    `INSERT INTO chat_migrations (from_chat_id, to_chat_id, migrated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (from_chat_id) DO NOTHING RETURNING from_chat_id`,
    [fromChatId, toChatId]
  );
  if (!recorded.rows[0]) {
    const known = await client.query("SELECT to_chat_id FROM chat_migrations WHERE from_chat_id = $1", [fromChatId]);
    const knownTo = String(known.rows[0]?.to_chat_id);
    if (knownTo !== toChatId) throw new Error(`Chat ${fromChatId} already moved to ${knownTo}, not ${toChatId}.`);
  }
  const onward = await client.query("SELECT to_chat_id FROM chat_migrations WHERE from_chat_id = $1", [toChatId]);
  if (onward.rows[0]) throw new Error(`Chat ${toChatId} has itself moved to ${onward.rows[0].to_chat_id}.`);

  const move = async (table: string): Promise<number> =>
    (await client.query(`UPDATE ${table} SET chat_id = $2 WHERE chat_id = $1`, [fromChatId, toChatId])).rowCount ?? 0;
  const proposals = await move("proposals");
  const launchJobs = await move("launch_jobs");
  const launchAttempts = await move("launch_attempts");
  const customCaOrders = await move("custom_ca_orders");

  const moved = await client.query(
    `UPDATE wallets SET scope_id = $2
     WHERE scope = ANY($3::text[]) AND scope_id = $1
       AND NOT EXISTS (SELECT 1 FROM wallets AS taken WHERE taken.scope = wallets.scope AND taken.scope_id = $2)
     RETURNING *`,
    [fromChatId, toChatId, GROUP_WALLET_SCOPES]
  );
  const kept = await client.query("SELECT * FROM wallets WHERE scope = ANY($2::text[]) AND scope_id = $1 ORDER BY id", [
    fromChatId,
    GROUP_WALLET_SCOPES
  ]);

  return {
    firstSeen: Boolean(recorded.rows[0]),
    proposals,
    launchJobs,
    launchAttempts,
    customCaOrders,
    movedWallets: moved.rows.map(mapWallet),
    keptWallets: kept.rows.map(mapWallet)
  };
}

/** The chat a group lives in now: the supergroup it became, or the same id. */
export async function currentGroupChatId(chatId: string): Promise<string> {
  await databaseReady;
  const result = await pool.query("SELECT to_chat_id FROM chat_migrations WHERE from_chat_id = $1", [chatId]);
  return result.rows[0] ? String(result.rows[0].to_chat_id) : chatId;
}

/** Wallets a group left under its old chat id when it became a supergroup, because it already had new ones. */
export async function listEarlierGroupWallets(chatId: string, scopes = GROUP_WALLET_SCOPES): Promise<StoredWallet[]> {
  await databaseReady;
  const result = await pool.query(
    `SELECT wallets.* FROM wallets
     JOIN chat_migrations ON chat_migrations.from_chat_id = wallets.scope_id
     WHERE chat_migrations.to_chat_id = $1 AND wallets.scope = ANY($2::text[])
     ORDER BY wallets.id`,
    [chatId, scopes]
  );
  return result.rows.map(mapWallet);
}

/** Every group with an exportable wallet, by the chat it lives in now, most recent wallet first. */
export async function listGroupWalletChatIds(): Promise<string[]> {
  await databaseReady;
  const result = await pool.query(
    `SELECT COALESCE(chat_migrations.to_chat_id, wallets.scope_id) AS chat_id, MAX(wallets.created_at) AS newest
     FROM wallets LEFT JOIN chat_migrations ON chat_migrations.from_chat_id = wallets.scope_id
     WHERE wallets.scope IN ('group_portal', 'group_evm')
     GROUP BY 1
     ORDER BY newest DESC`
  );
  return result.rows.map((row) => String(row.chat_id));
}

/** Group wallets by chat id, leaving out chats already recorded as upgraded: where to look for upgrades the bot missed. */
export async function listGroupWalletsByChat(): Promise<Map<string, StoredWallet[]>> {
  await databaseReady;
  const result = await pool.query(
    `SELECT * FROM wallets
     WHERE scope = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM chat_migrations WHERE chat_migrations.from_chat_id = wallets.scope_id)
     ORDER BY scope_id, id`,
    [GROUP_WALLET_SCOPES]
  );
  const byChat = new Map<string, StoredWallet[]>();
  for (const wallet of result.rows.map(mapWallet)) byChat.set(wallet.scopeId, [...(byChat.get(wallet.scopeId) ?? []), wallet]);
  return byChat;
}

function mapProposal(row: QueryResultRow): Proposal {
  return {
    id: Number(row.id),
    launchpad: row.launchpad as Proposal["launchpad"],
    name: String(row.name),
    symbol: String(row.symbol),
    description: String(row.description),
    website: row.website ? String(row.website) : undefined,
    telegram: row.telegram ? String(row.telegram) : undefined,
    twitter: row.twitter ? String(row.twitter) : undefined,
    image: row.image ? String(row.image) : undefined,
    devBuySol: row.dev_buy_sol === null || row.dev_buy_sol === undefined ? undefined : Number(row.dev_buy_sol),
    devBuyEth: row.dev_buy_eth === null || row.dev_buy_eth === undefined ? undefined : Number(row.dev_buy_eth),
    pairAsset: row.pair_asset ? String(row.pair_asset) : undefined,
    holderRewardBps:
      row.holder_reward_bps === null || row.holder_reward_bps === undefined ? undefined : Number(row.holder_reward_bps),
    pumpfunCashback:
      row.pumpfun_cashback === null || row.pumpfun_cashback === undefined ? undefined : Boolean(row.pumpfun_cashback),
    pumpfunFeeShares: row.pumpfun_fee_shares ? String(row.pumpfun_fee_shares) : undefined,
    status: row.status as Proposal["status"],
    createdBy: Number(row.created_by),
    createdByUsername: row.created_by_username ? String(row.created_by_username) : undefined,
    chatId: row.chat_id === null || row.chat_id === undefined ? undefined : String(row.chat_id),
    createdAt: asIso(row.created_at),
    approvedBy: row.approved_by === null || row.approved_by === undefined ? undefined : Number(row.approved_by),
    approvedAt: row.approved_at ? asIso(row.approved_at) : undefined,
    rejectionReason: row.rejection_reason ? String(row.rejection_reason) : undefined,
    launchSignature: row.launch_signature ? String(row.launch_signature) : undefined,
    customCaPosition: row.custom_ca_position ? (String(row.custom_ca_position) as Proposal["customCaPosition"]) : undefined,
    customCaPattern: row.custom_ca_pattern ? String(row.custom_ca_pattern) : undefined,
    customCaFeeSol:
      row.custom_ca_fee_sol === null || row.custom_ca_fee_sol === undefined ? undefined : Number(row.custom_ca_fee_sol)
  };
}

/** Saves an idea. One with a custom CA gets its order in the same step, so there's never an idea whose CA nobody makes. */
export async function createProposal(
  idea: CoinIdeaInput,
  createdBy: number,
  createdByUsername: string | undefined,
  chatId: string
): Promise<Proposal> {
  await databaseReady;
  return withTransaction(async (client) => {
    const result = await client.query(
      `INSERT INTO proposals (
        launchpad, name, symbol, description, website, telegram, twitter, image,
        dev_buy_sol, dev_buy_eth, pumpfun_cashback, pumpfun_fee_shares, created_by, created_by_username, created_at,
        custom_ca_position, custom_ca_pattern, custom_ca_fee_sol, chat_id, pair_asset, holder_reward_bps
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW(), $15, $16, $17, $18, $19, $20)
      RETURNING *`,
      [
        idea.launchpad,
        idea.name,
        idea.symbol.toUpperCase(),
        idea.description,
        idea.website ?? null,
        idea.telegram ?? null,
        idea.twitter ?? null,
        idea.image ?? null,
        idea.devBuySol ?? null,
        idea.devBuyEth ?? null,
        idea.pumpfunCashback ?? null,
        idea.pumpfunFeeShares ?? null,
        createdBy,
        createdByUsername ?? null,
        idea.customCaPattern ? idea.customCaPosition ?? null : null,
        idea.customCaPattern ?? null,
        idea.customCaPattern ? idea.customCaFeeSol ?? null : null,
        chatId,
        idea.launchpad === "elysium" ? idea.pairAsset ?? null : null,
        idea.launchpad === "elysium" ? idea.holderRewardBps ?? null : null
      ]
    );
    const proposal = mapProposal(result.rows[0]);
    if (idea.customCaPattern) {
      await client.query("INSERT INTO custom_ca_orders (proposal_id, chat_id, status, created_at) VALUES ($1, $2, 'pending', NOW())", [
        proposal.id,
        chatId
      ]);
    }
    return proposal;
  });
}

export function updateProposalFeeShares(id: number, feeShares: string): Promise<Proposal | undefined> {
  return updateOpenProposal(id, "pumpfun_fee_shares", feeShares.trim() || null);
}

/**
 * Changes a launch setting. Returns undefined, changing nothing, once the idea launched or was rejected, or while a
 * launch is queued or running: that launch goes out with the settings its spend card showed.
 */
async function updateOpenProposal(
  id: number,
  column: "pumpfun_fee_shares",
  value: string | null
): Promise<Proposal | undefined> {
  await databaseReady;
  return withTransaction(async (client) => {
    // The same lock enqueueLaunchJob takes, so a launch can't be queued halfway through this.
    const locked = await client.query("SELECT status FROM proposals WHERE id = $1 FOR UPDATE", [id]);
    if (!["pending", "approved"].includes(String(locked.rows[0]?.status))) return undefined;
    if (await activeLaunchJob(client, id)) return undefined;
    const result = await client.query(`UPDATE proposals SET ${column} = $1 WHERE id = $2 RETURNING *`, [value, id]);
    return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
  });
}

export async function getProposal(id: number): Promise<Proposal | undefined> {
  await databaseReady;
  const result = await pool.query("SELECT * FROM proposals WHERE id = $1", [id]);
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

/** Oldest pending ideas: from one chat, or from everywhere when no chat is given. */
export async function listPendingProposals(limit = 10, chatId?: string): Promise<Proposal[]> {
  await databaseReady;
  const result =
    chatId === undefined
      ? await pool.query("SELECT * FROM proposals WHERE status = 'pending' ORDER BY id ASC LIMIT $1", [limit])
      : await pool.query("SELECT * FROM proposals WHERE status = 'pending' AND chat_id = $2 ORDER BY id ASC LIMIT $1", [limit, chatId]);
  return result.rows.map(mapProposal);
}

export async function countPendingProposalsByCreator(createdBy: number): Promise<number> {
  await databaseReady;
  const result = await pool.query("SELECT COUNT(*)::int AS n FROM proposals WHERE created_by = $1 AND status = 'pending'", [createdBy]);
  return Number(result.rows[0].n);
}

/** Custom CA orders still waiting on the grinder. */
export async function countOpenCustomCaOrdersByCreator(createdBy: number): Promise<number> {
  await databaseReady;
  const result = await pool.query(
    `SELECT COUNT(*)::int AS n FROM custom_ca_orders
     JOIN proposals ON proposals.id = custom_ca_orders.proposal_id
     WHERE proposals.created_by = $1 AND custom_ca_orders.status = 'pending'`,
    [createdBy]
  );
  return Number(result.rows[0].n);
}

/** Approves a pending idea. `approved` is false when it wasn't pending: already approved, launched or rejected, or gone. */
export async function approveProposal(id: number, adminId: number): Promise<{ proposal: Proposal | undefined; approved: boolean }> {
  await databaseReady;
  const result = await pool.query(
    "UPDATE proposals SET status = 'approved', approved_by = $1, approved_at = NOW() WHERE id = $2 AND status = 'pending' RETURNING *",
    [adminId, id]
  );
  if (result.rows[0]) return { proposal: mapProposal(result.rows[0]), approved: true };
  return { proposal: await getProposal(id), approved: false };
}

export async function rejectProposal(id: number, reason: string): Promise<Proposal | undefined> {
  await databaseReady;
  const result = await pool.query(
    `UPDATE proposals SET status = 'rejected', rejection_reason = $1
     WHERE id = $2 AND status IN ('pending', 'approved')
       AND NOT EXISTS (SELECT 1 FROM launch_jobs WHERE launch_jobs.proposal_id = proposals.id AND launch_jobs.status = 'running')
     RETURNING *`,
    [reason, id]
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : getProposal(id);
}

export async function listPendingCustomCaOrders(): Promise<PendingCustomCaOrder[]> {
  await databaseReady;
  const result = await pool.query(
    `SELECT o.proposal_id, p.custom_ca_position, p.custom_ca_pattern
     FROM custom_ca_orders o JOIN proposals p ON p.id = o.proposal_id
     WHERE o.status = 'pending' AND p.custom_ca_pattern IS NOT NULL
     ORDER BY o.proposal_id ASC`
  );
  return result.rows.map((row) => ({
    proposalId: Number(row.proposal_id),
    position: String(row.custom_ca_position) === "start" ? "start" : "end",
    pattern: String(row.custom_ca_pattern)
  }));
}

export async function getCustomCaOrder(proposalId: number): Promise<CustomCaOrder | undefined> {
  await databaseReady;
  const result = await pool.query("SELECT * FROM custom_ca_orders WHERE proposal_id = $1", [proposalId]);
  return result.rows[0] ? mapCustomCaOrder(result.rows[0]) : undefined;
}

/** Stores a found keypair. Returns the order, or undefined when it was no longer pending. */
export async function fulfillCustomCaOrder(
  proposalId: number,
  address: string,
  encryptedSecretKey: string
): Promise<CustomCaOrder | undefined> {
  await databaseReady;
  const result = await pool.query(
    `UPDATE custom_ca_orders
     SET status = 'ready', address = $2, encrypted_secret_key = $3, ready_at = NOW()
     WHERE proposal_id = $1 AND status = 'pending' RETURNING *`,
    [proposalId, address, encryptedSecretKey]
  );
  return result.rows[0] ? mapCustomCaOrder(result.rows[0]) : undefined;
}

/** Claims a ready custom mint for a launch. A reservation from a crashed launch is reclaimed after 15 minutes. */
export async function reserveCustomCaOrder(proposalId: number): Promise<CustomCaOrder | undefined> {
  await databaseReady;
  const result = await pool.query(
    `UPDATE custom_ca_orders SET status = 'reserved', reserved_at = NOW()
     WHERE proposal_id = $1
       AND (status = 'ready' OR (status = 'reserved' AND reserved_at < NOW() - INTERVAL '15 minutes'))
     RETURNING *`,
    [proposalId]
  );
  return result.rows[0] ? mapCustomCaOrder(result.rows[0]) : undefined;
}

export async function markCustomCaOrderUsed(proposalId: number): Promise<void> {
  await databaseReady;
  await pool.query("UPDATE custom_ca_orders SET status = 'used', used_at = NOW() WHERE proposal_id = $1", [proposalId]);
}

/**
 * Makes a custom CA usable again after a launch that may have gone out with it. The caller has checked that its coin
 * doesn't exist; the wait is there because a transaction sent moments ago could still land.
 */
export async function reopenCustomCaOrder(proposalId: number): Promise<boolean> {
  await databaseReady;
  const result = await pool.query(
    `UPDATE custom_ca_orders SET status = 'ready', reserved_at = NULL, used_at = NULL
     WHERE proposal_id = $1 AND status = 'used' AND used_at < NOW() - INTERVAL '10 minutes' RETURNING proposal_id`,
    [proposalId]
  );
  return Boolean(result.rows[0]);
}

export async function releaseCustomCaOrder(proposalId: number): Promise<void> {
  await databaseReady;
  await pool.query(
    "UPDATE custom_ca_orders SET status = 'ready', reserved_at = NULL WHERE proposal_id = $1 AND status = 'reserved'",
    [proposalId]
  );
}

export async function cancelCustomCaOrder(proposalId: number): Promise<void> {
  await databaseReady;
  await pool.query(
    "UPDATE custom_ca_orders SET status = 'cancelled' WHERE proposal_id = $1 AND status IN ('pending', 'ready')",
    [proposalId]
  );
}

function mapCustomCaOrder(row: QueryResultRow): CustomCaOrder {
  return {
    proposalId: Number(row.proposal_id),
    chatId: String(row.chat_id),
    status: String(row.status) as CustomCaOrder["status"],
    address: row.address ? String(row.address) : undefined,
    encryptedSecretKey: row.encrypted_secret_key ? String(row.encrypted_secret_key) : undefined,
    createdAt: asIso(row.created_at),
    readyAt: row.ready_at ? asIso(row.ready_at) : undefined
  };
}

export async function saveWizardDraft(key: string, data: unknown): Promise<void> {
  await databaseReady;
  await pool.query(
    `INSERT INTO wizard_drafts (draft_key, data, touched_at) VALUES ($1, $2, NOW())
     ON CONFLICT (draft_key) DO UPDATE SET data = EXCLUDED.data, touched_at = EXCLUDED.touched_at`,
    [key, JSON.stringify(data)]
  );
}

export async function deleteWizardDraft(key: string): Promise<void> {
  await databaseReady;
  await pool.query("DELETE FROM wizard_drafts WHERE draft_key = $1", [key]);
}

/** The drafts still in progress. Ones older than `maxAgeMs` are deleted. */
export async function loadWizardDrafts(maxAgeMs: number): Promise<Array<{ key: string; data: unknown; touchedAt: Date }>> {
  await databaseReady;
  await pool.query("DELETE FROM wizard_drafts WHERE touched_at < $1", [new Date(Date.now() - maxAgeMs)]);
  const result = await pool.query("SELECT * FROM wizard_drafts");
  return result.rows.map((row) => ({
    key: String(row.draft_key),
    data: JSON.parse(String(row.data)) as unknown,
    touchedAt: new Date(row.touched_at)
  }));
}

/** Every coin launched here on a launchpad, by any wallet, newest first. */
export async function listAllLaunchedMints(launchpad: Launchpad): Promise<string[]> {
  await databaseReady;
  const result = await pool.query(
    `SELECT mint, MAX(launch_attempts.id) AS latest FROM launch_attempts
     JOIN proposals ON proposals.id = launch_attempts.proposal_id
     WHERE launch_attempts.status = 'success' AND mint IS NOT NULL AND proposals.launchpad = $1
     GROUP BY mint ORDER BY latest DESC LIMIT 1000`,
    [launchpad]
  );
  return result.rows.map((row) => String(row.mint));
}

/** Coins a wallet launched successfully on one launchpad, newest first. */
export async function listLaunchedMints(payerAddress: string, launchpad: string): Promise<string[]> {
  await databaseReady;
  const result = await pool.query(
    `SELECT mint FROM launch_attempts
     WHERE payer_address = $1 AND launchpad = $2 AND status = 'success' AND mint IS NOT NULL
     GROUP BY mint
     ORDER BY MAX(created_at) DESC`,
    [payerAddress, launchpad]
  );
  return result.rows.map((row) => String(row.mint));
}

export async function markLaunched(id: number, signature?: string): Promise<Proposal | undefined> {
  await databaseReady;
  const result = await pool.query(
    "UPDATE proposals SET status = 'launched', launch_signature = $1 WHERE id = $2 RETURNING *",
    [signature ?? null, id]
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export async function createAuditLog(input: AuditLogInput): Promise<void> {
  await databaseReady;
  await pool.query(
    `INSERT INTO audit_logs (action, actor_id, actor_username, chat_id, proposal_id, details, created_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())`,
    [
      input.action,
      input.actorId ?? null,
      input.actorUsername ?? null,
      input.chatId ?? null,
      input.proposalId ?? null,
      input.details === undefined ? null : JSON.stringify(input.details)
    ]
  );
}

export async function createLaunchAttempt(input: LaunchAttemptInput): Promise<number> {
  await databaseReady;
  const result = await pool.query(
    `INSERT INTO launch_attempts (
      proposal_id, launchpad, mode, payer_address, chat_id, actor_id, status, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, 'running', NOW()) RETURNING id`,
    [input.proposalId, input.launchpad, input.mode, input.payerAddress ?? null, input.chatId ?? null, input.actorId ?? null]
  );
  return Number(result.rows[0].id);
}

export async function finishLaunchAttempt(id: number, update: LaunchAttemptUpdate): Promise<void> {
  await databaseReady;
  await pool.query(
    `UPDATE launch_attempts
     SET status = $1, signature = $2, mint = $3, error = $4, completed_at = NOW()
     WHERE id = $5`,
    [update.status, update.signature ?? null, update.mint ?? null, update.error ?? null, id]
  );
}

export async function countSuccessfulLaunchesSince(
  scope: "chat" | "actor",
  id: string | number,
  sinceIso: string
): Promise<number> {
  await databaseReady;
  const column = scope === "chat" ? "chat_id" : "actor_id";
  const result = await pool.query(
    // A dry run succeeds without a transaction or a coin, and shouldn't use up the day's launches.
    `SELECT COUNT(*) AS count FROM launch_attempts
     WHERE ${column} = $1 AND status = 'success' AND created_at >= $2 AND (signature IS NOT NULL OR mint IS NOT NULL)`,
    [String(id), sinceIso]
  );
  return Number(result.rows[0].count);
}

export async function recentLaunchAttempts(limit = 8): Promise<Array<{
  proposalId: number;
  launchpad: string;
  mode: string;
  status: string;
  signature?: string;
  mint?: string;
  error?: string;
  createdAt: string;
}>> {
  await databaseReady;
  const result = await pool.query(
    `SELECT proposal_id, launchpad, mode, status, signature, mint, error, created_at
     FROM launch_attempts ORDER BY id DESC LIMIT $1`,
    [limit]
  );
  return result.rows.map((row) => ({
    proposalId: Number(row.proposal_id),
    launchpad: String(row.launchpad),
    mode: String(row.mode),
    status: String(row.status),
    signature: row.signature ? String(row.signature) : undefined,
    mint: row.mint ? String(row.mint) : undefined,
    error: row.error ? String(row.error) : undefined,
    createdAt: asIso(row.created_at)
  }));
}

function mapLaunchJob(row: QueryResultRow): LaunchJob {
  return {
    id: Number(row.id),
    proposalId: Number(row.proposal_id),
    launchpad: String(row.launchpad),
    mode: String(row.mode) as LaunchJob["mode"],
    chatId: String(row.chat_id),
    actorId: row.actor_id === null || row.actor_id === undefined ? undefined : Number(row.actor_id),
    actorUsername: row.actor_username ? String(row.actor_username) : undefined,
    status: String(row.status) as LaunchJob["status"],
    attempts: Number(row.attempts),
    lastError: row.last_error ? String(row.last_error) : undefined,
    signature: row.signature ? String(row.signature) : undefined,
    mint: row.mint ? String(row.mint) : undefined,
    createdAt: asIso(row.created_at),
    runAfter: asIso(row.run_after),
    startedAt: row.started_at ? asIso(row.started_at) : undefined,
    completedAt: row.completed_at ? asIso(row.completed_at) : undefined,
    outcomeUnknown: Boolean(row.outcome_unknown)
  };
}

export type EnqueueResult =
  | { queued: true; job: LaunchJob }
  /** Another launch of the same idea is queued or running, in whichever mode. */
  | { queued: false; reason: "active"; job: LaunchJob }
  /** An earlier launch may have gone through since this spend card was posted, so the card didn't warn about it. */
  | { queued: false; reason: "outdated_card"; job: LaunchJob }
  /** People have joined its group first buy, and it can't go ahead like this. */
  | { queued: false; reason: "group_buy"; message: string }
  | { queued: false; reason: "not_approved"; status?: Proposal["status"] };

/** Queues a launch. One idea has at most one launch queued or running: a second would create a second coin. */
export async function enqueueLaunchJob(input: LaunchJobInput, cardPostedAt?: Date): Promise<EnqueueResult> {
  await databaseReady;
  return withTransaction(async (client): Promise<EnqueueResult> => {
    // Every launch of this idea waits here for the one before it, so two presses can't both find the queue empty.
    const proposal = await client.query("SELECT status, created_by FROM proposals WHERE id = $1 FOR UPDATE", [input.proposalId]);
    const status = proposal.rows[0]?.status as Proposal["status"] | undefined;
    const ownLaunch = status === "pending" && skipsApproval(input.mode, input.actorId, { createdBy: Number(proposal.rows[0].created_by) });
    if (status !== "approved" && !ownLaunch) return { queued: false, reason: "not_approved", status };

    const active = await activeLaunchJob(client, input.proposalId);
    if (active) return { queued: false, reason: "active", job: active };

    const groupBuy = await readGroupBuy(client, input.proposalId);
    const problem = groupBuy && groupBuyLaunchProblem(groupBuy, input.mode);
    if (problem) return { queued: false, reason: "group_buy", message: problem };

    if (cardPostedAt) {
      const unknown = await client.query(
        `SELECT * FROM launch_jobs WHERE proposal_id = $1 AND outcome_unknown AND completed_at > $2 ORDER BY id DESC LIMIT 1`,
        [input.proposalId, cardPostedAt]
      );
      if (unknown.rows[0]) return { queued: false, reason: "outdated_card", job: mapLaunchJob(unknown.rows[0]) };
    }

    const inserted = await client.query(
      `INSERT INTO launch_jobs (
        proposal_id, launchpad, mode, chat_id, actor_id, actor_username, created_at, run_after
      ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW()) RETURNING *`,
      [input.proposalId, input.launchpad, input.mode, input.chatId, input.actorId ?? null, input.actorUsername ?? null]
    );
    return { queued: true, job: mapLaunchJob(inserted.rows[0]) };
  });
}

/** Takes an idea's launch back out of the queue. One that's already running can't be stopped: it may have been sent. */
export async function cancelQueuedLaunch(proposalId: number): Promise<"cancelled" | "running" | "none"> {
  await databaseReady;
  const cancelled = await pool.query(
    `UPDATE launch_jobs SET status = 'failed', last_error = 'Cancelled before it started.', completed_at = NOW()
     WHERE proposal_id = $1 AND status = 'queued' RETURNING id`,
    [proposalId]
  );
  if (cancelled.rows[0]) return "cancelled";
  return (await getActiveLaunchJob(proposalId)) ? "running" : "none";
}

/** An idea's newest launch that may have gone through without the bot being able to tell. */
export async function latestUnknownLaunch(proposalId: number): Promise<LaunchJob | undefined> {
  await databaseReady;
  const result = await pool.query("SELECT * FROM launch_jobs WHERE proposal_id = $1 AND outcome_unknown ORDER BY id DESC LIMIT 1", [
    proposalId
  ]);
  return result.rows[0] ? mapLaunchJob(result.rows[0]) : undefined;
}

export async function getLaunchJob(id: number): Promise<LaunchJob | undefined> {
  await databaseReady;
  const result = await pool.query("SELECT * FROM launch_jobs WHERE id = $1", [id]);
  return result.rows[0] ? mapLaunchJob(result.rows[0]) : undefined;
}

/** The idea's queued or running launch, if it has one. */
export async function getActiveLaunchJob(proposalId: number): Promise<LaunchJob | undefined> {
  await databaseReady;
  return activeLaunchJob(pool, proposalId);
}

async function activeLaunchJob(client: Pick<PoolClient, "query">, proposalId: number): Promise<LaunchJob | undefined> {
  const result = await client.query(
    "SELECT * FROM launch_jobs WHERE proposal_id = $1 AND status IN ('queued', 'running') ORDER BY id DESC LIMIT 1",
    [proposalId]
  );
  return result.rows[0] ? mapLaunchJob(result.rows[0]) : undefined;
}

// A running job whose bot stopped reporting in belonged to a process that died. It may already have sent its
// transaction, and a new attempt would launch a second coin and spend again, so it is never retried: see
// failStaleLaunchJobs. Jobs from before heartbeats existed get longer.
export const LAUNCH_HEARTBEAT_MS = 30_000;
const LAUNCH_JOB_STALE_AT = `CASE WHEN heartbeat_at IS NULL THEN started_at + INTERVAL '15 minutes'
  ELSE GREATEST(heartbeat_at, started_at) + INTERVAL '3 minutes' END`;
export const INTERRUPTED_LAUNCH_JOB = "Interrupted by a restart. It may or may not have gone through.";

/** Says the bot is still working on a job. */
export async function touchLaunchJob(id: number): Promise<void> {
  await databaseReady;
  await pool.query("UPDATE launch_jobs SET heartbeat_at = NOW() WHERE id = $1 AND status = 'running'", [id]);
}

export async function failStaleLaunchJobs(): Promise<LaunchJob[]> {
  await databaseReady;
  const result = await pool.query(
    `UPDATE launch_jobs SET status = 'failed', last_error = $1, completed_at = NOW(), outcome_unknown = TRUE
     WHERE status = 'running' AND ${LAUNCH_JOB_STALE_AT} < NOW()
     RETURNING *`,
    [INTERRUPTED_LAUNCH_JOB]
  );
  return result.rows.map(mapLaunchJob);
}

export async function claimNextLaunchJob(maxAttempts: number): Promise<LaunchJob | undefined> {
  await databaseReady;
  return withTransaction(async (client) => {
    const result = await client.query(
      `SELECT * FROM launch_jobs
       WHERE status = 'queued' AND run_after <= NOW() AND attempts < $1
       ORDER BY id ASC LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [maxAttempts]
    );
    if (!result.rows[0]) return undefined;
    const claimed = await client.query(
      `UPDATE launch_jobs
       SET status = 'running', attempts = attempts + 1, started_at = NOW(), heartbeat_at = NOW()
       WHERE id = $1 AND status = 'queued' RETURNING *`,
      [result.rows[0].id]
    );
    return claimed.rows[0] ? mapLaunchJob(claimed.rows[0]) : undefined;
  });
}

/** When the next queued job becomes claimable or a running job turns stale, whichever is first. */
export async function nextLaunchJobRunAt(maxAttempts: number): Promise<Date | undefined> {
  await databaseReady;
  const result = await pool.query(
    `SELECT MIN(
       CASE WHEN status = 'queued' THEN run_after ELSE ${LAUNCH_JOB_STALE_AT} END
     ) AS next_run_at
     FROM launch_jobs
     WHERE (status = 'queued' AND attempts < $1) OR status = 'running'`,
    [maxAttempts]
  );
  const nextRunAt = result.rows[0]?.next_run_at;
  return nextRunAt ? new Date(nextRunAt) : undefined;
}

export async function completeLaunchJob(id: number, signature?: string, mint?: string): Promise<void> {
  await databaseReady;
  await pool.query(
    `UPDATE launch_jobs SET status = 'success', signature = $1, mint = $2, completed_at = NOW() WHERE id = $3`,
    [signature ?? null, mint ?? null, id]
  );
}

/** Ends a failed attempt and returns whether the job went back in the queue. `outcomeUnknown`: the launch may have gone out. */
export async function failLaunchJob(
  id: number,
  error: string,
  options: { retryDelayMs: number; maxAttempts: number; outcomeUnknown?: boolean }
): Promise<boolean> {
  await databaseReady;
  const job = await getLaunchJob(id);
  if (!job) return false;
  const willRetry = !options.outcomeUnknown && job.attempts < options.maxAttempts;
  await pool.query(
    `UPDATE launch_jobs
     SET status = $1, last_error = $2, run_after = $3, completed_at = $4, outcome_unknown = $5
     WHERE id = $6`,
    [
      willRetry ? "queued" : "failed",
      error,
      new Date(Date.now() + options.retryDelayMs),
      willRetry ? null : new Date(),
      options.outcomeUnknown ?? false,
      id
    ]
  );
  return willRetry;
}

/** The launch that created an idea's coin: which wallet paid, and the coin. */
export async function findSuccessfulLaunch(
  proposalId: number
): Promise<{ mode: LaunchJob["mode"]; mint: string; payerAddress?: string; chatId?: string; actorId?: number } | undefined> {
  await databaseReady;
  const result = await pool.query(
    `SELECT * FROM launch_attempts WHERE proposal_id = $1 AND status = 'success' AND mint IS NOT NULL ORDER BY id DESC LIMIT 1`,
    [proposalId]
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    mode: String(row.mode) as LaunchJob["mode"],
    mint: String(row.mint),
    payerAddress: row.payer_address ? String(row.payer_address) : undefined,
    chatId: row.chat_id ? String(row.chat_id) : undefined,
    actorId: row.actor_id === null || row.actor_id === undefined ? undefined : Number(row.actor_id)
  };
}

export async function recentLaunchJobs(limit = 8): Promise<LaunchJob[]> {
  await databaseReady;
  const result = await pool.query("SELECT * FROM launch_jobs ORDER BY id DESC LIMIT $1", [limit]);
  return result.rows.map(mapLaunchJob);
}

export async function consumeVanityMint(suffix: string, proposalId: number): Promise<VanityMint | undefined> {
  await databaseReady;
  return withTransaction(async (client) => {
    const result = await client.query(
      `SELECT * FROM vanity_mints
       WHERE status = 'available' AND suffix = $1
       ORDER BY id ASC LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [suffix]
    );
    const row = result.rows[0];
    if (!row) return undefined;
    const reserved = await client.query(
      `UPDATE vanity_mints
       SET status = 'reserved', reserved_at = NOW(), proposal_id = $1
       WHERE id = $2 AND status = 'available' RETURNING *`,
      [proposalId, row.id]
    );
    if (!reserved.rows[0]) return undefined;
    return mapVanityMint(reserved.rows[0]);
  });
}

export async function markVanityMintUsed(id: number): Promise<void> {
  await databaseReady;
  await pool.query("UPDATE vanity_mints SET status = 'used', used_at = NOW() WHERE id = $1", [id]);
}

export async function releaseVanityMint(id: number): Promise<void> {
  await databaseReady;
  await pool.query(
    `UPDATE vanity_mints
     SET status = 'available', reserved_at = NULL, proposal_id = NULL
     WHERE id = $1 AND status = 'reserved'`,
    [id]
  );
}

/** Mints a launch reserved and never settled, because the bot stopped partway. None belongs to a launch still running. */
export async function listAbandonedVanityMints(): Promise<Array<{ id: number; address: string }>> {
  await databaseReady;
  const result = await pool.query(
    `SELECT id, address FROM vanity_mints
     WHERE status = 'reserved' AND reserved_at < NOW() - INTERVAL '30 minutes'
       AND NOT EXISTS (
         SELECT 1 FROM launch_jobs WHERE launch_jobs.proposal_id = vanity_mints.proposal_id AND launch_jobs.status = 'running'
       )
     ORDER BY id LIMIT 50`
  );
  return result.rows.map((row) => ({ id: Number(row.id), address: String(row.address) }));
}

export async function countAvailableVanityMints(suffix: string): Promise<number> {
  await databaseReady;
  const result = await pool.query(
    "SELECT COUNT(*) AS count FROM vanity_mints WHERE status = 'available' AND suffix = $1",
    [suffix]
  );
  return Number(result.rows[0].count);
}

/** Takes a mint the bot can't use out of the pool for good. */
export async function quarantineVanityMint(id: number): Promise<void> {
  await databaseReady;
  await pool.query("UPDATE vanity_mints SET status = 'invalid' WHERE id = $1", [id]);
}

export async function quarantineInexactVanityMints(suffix: string): Promise<number> {
  await databaseReady;
  const result = await pool.query(
    "SELECT id, address FROM vanity_mints WHERE status = 'available' AND suffix = $1",
    [suffix]
  );
  const badIds = result.rows.filter((row) => !String(row.address).endsWith(suffix)).map((row) => Number(row.id));
  if (badIds.length === 0) return 0;
  await pool.query("UPDATE vanity_mints SET status = 'invalid' WHERE id = ANY($1::bigint[])", [badIds]);
  return badIds.length;
}

function mapVanityMint(row: QueryResultRow): VanityMint {
  return {
    id: Number(row.id),
    suffix: String(row.suffix),
    address: String(row.address),
    secretKeyBase58: String(row.secret_key_base58)
  };
}

/**
 * A "Dex paid" order's life: "sending" once its payment is signed, "unconfirmed" if the bot couldn't tell whether it
 * landed, "paid" once it did, "submitted" once Bags has the payment, then "approved" or "rejected" by DexScreener.
 * "failed" means the payment never went through.
 */
export type DexOrderStatus = "sending" | "unconfirmed" | "paid" | "submitted" | "approved" | "rejected" | "failed";

export interface DexOrderRecord {
  id: number;
  tokenAddress: string;
  chatId: string;
  orderUuid: string;
  payerAddress: string;
  recipientAddress: string;
  lamports: bigint;
  usdc: bigint;
  priceUsdc: number;
  signature: string;
  lastValidBlockHeight: number;
  status: DexOrderStatus;
  error?: string;
  createdBy?: number;
  createdAt: string;
}

export type NewDexOrder = Omit<DexOrderRecord, "id" | "status" | "error" | "createdAt">;

function mapDexOrder(row: QueryResultRow): DexOrderRecord {
  return {
    id: Number(row.id),
    tokenAddress: String(row.token_address),
    chatId: String(row.chat_id),
    orderUuid: String(row.order_uuid),
    payerAddress: String(row.payer_address),
    recipientAddress: String(row.recipient_address),
    lamports: BigInt(row.lamports),
    usdc: BigInt(row.usdc),
    priceUsdc: Number(row.price_usdc),
    signature: String(row.signature),
    lastValidBlockHeight: Number(row.last_valid_block_height),
    status: String(row.status) as DexOrderStatus,
    error: row.error ? String(row.error) : undefined,
    createdBy: row.created_by === null || row.created_by === undefined ? undefined : Number(row.created_by),
    createdAt: asIso(row.created_at)
  };
}

/** Recorded once the payment is signed and before it's sent, so a crash can't lose track of money that went out. */
export async function createDexOrderRecord(order: NewDexOrder): Promise<DexOrderRecord> {
  await databaseReady;
  const result = await pool.query(
    `INSERT INTO dex_orders (
      token_address, chat_id, order_uuid, payer_address, recipient_address, lamports, usdc, price_usdc, signature,
      last_valid_block_height, status, created_by, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'sending', $11, NOW(), NOW()) RETURNING *`,
    [
      order.tokenAddress,
      order.chatId,
      order.orderUuid,
      order.payerAddress,
      order.recipientAddress,
      order.lamports.toString(),
      order.usdc.toString(),
      order.priceUsdc,
      order.signature,
      order.lastValidBlockHeight,
      order.createdBy ?? null
    ]
  );
  return mapDexOrder(result.rows[0]);
}

export async function setDexOrderStatus(id: number, status: DexOrderStatus, error?: string): Promise<DexOrderRecord | undefined> {
  await databaseReady;
  const result = await pool.query("UPDATE dex_orders SET status = $2, error = $3, updated_at = NOW() WHERE id = $1 RETURNING *", [
    id,
    status,
    error ?? null
  ]);
  return result.rows[0] ? mapDexOrder(result.rows[0]) : undefined;
}

/** The token's newest order that's open or went through. Another one would pay twice. */
export async function findLiveDexOrder(tokenAddress: string): Promise<DexOrderRecord | undefined> {
  await databaseReady;
  const result = await pool.query(
    "SELECT * FROM dex_orders WHERE token_address = $1 AND status NOT IN ('failed', 'rejected') ORDER BY id DESC LIMIT 1",
    [tokenAddress]
  );
  return result.rows[0] ? mapDexOrder(result.rows[0]) : undefined;
}

export async function findLatestDexOrder(tokenAddress: string): Promise<DexOrderRecord | undefined> {
  await databaseReady;
  const result = await pool.query("SELECT * FROM dex_orders WHERE token_address = $1 ORDER BY id DESC LIMIT 1", [tokenAddress]);
  return result.rows[0] ? mapDexOrder(result.rows[0]) : undefined;
}

/** Orders still waiting on Solana, Bags or DexScreener. Read once at startup; the bot keeps track in memory after that. */
export async function listUnsettledDexOrders(): Promise<DexOrderRecord[]> {
  await databaseReady;
  const result = await pool.query(
    `SELECT * FROM dex_orders
     WHERE status IN ('sending', 'unconfirmed', 'paid', 'submitted') AND created_at > NOW() - INTERVAL '14 days'
     ORDER BY id`
  );
  return result.rows.map(mapDexOrder);
}

/** The idea this group launched as the given coin, to fill in its DexScreener listing. */
export async function findLaunchedIdea(mint: string, chatId: string): Promise<Proposal | undefined> {
  await databaseReady;
  const result = await pool.query(
    `SELECT proposals.* FROM proposals
     JOIN launch_attempts ON launch_attempts.proposal_id = proposals.id
     WHERE launch_attempts.mint = $1 AND launch_attempts.status = 'success' AND proposals.chat_id = $2
     ORDER BY launch_attempts.id DESC LIMIT 1`,
    [mint, chatId]
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : undefined;
}

export interface GroupBuyMember {
  id: number;
  userId: number;
  /** How the card names them: "@ada", or their first name. */
  name: string;
  walletAddress: string;
  lamports: bigint;
  /** What their wallet has to hold for this buy, so it isn't promised twice. */
  reservedLamports: bigint;
  /** The coin as it was when they confirmed. See coinFingerprint. */
  fingerprint: string;
  /**
   * joined: in line. sent: their buy went out with the launch and isn't settled yet. bought, failed, unknown: how it
   * ended. dropped: left out of the launch, with the reason in `error`. left: they took themselves out. cancelled: the
   * coin changed, or the group buy was turned off.
   */
  status: "joined" | "sent" | "bought" | "failed" | "unknown" | "dropped" | "left" | "cancelled";
  tokens?: bigint;
  signature?: string;
  error?: string;
}

export interface GroupBuy {
  proposalId: number;
  /** open: people can join or have joined. sent: the launch went out and isn't settled. done: it launched. off: turned off. */
  status: "open" | "sent" | "done" | "off";
  openedBy: number;
  closesAt: Date;
  expiresAt: Date;
  boardChatId?: string;
  boardMessageId?: number;
  jobId?: number;
  mint?: string;
  launchSignature?: string;
  lastValidBlockHeight?: number;
  /** In the order they buy. Includes people who left or were dropped. */
  members: GroupBuyMember[];
}

export const GROUP_BUY_LOCKED = "The launch is queued or running, so the group first buy can't change now.";
export const GROUP_BUY_CHECKING = "The bot is still finding out whether this coin's last launch went through. Try again in a minute.";
export const GROUP_BUY_NO_API = "A group first buy can't launch from the bot's own wallet. Use the group's wallet or your own.";
export const GROUP_BUY_EXPIRED = "People joined the group first buy too long ago. Turn it off and on again so they can confirm, or launch without it.";
export const GROUP_BUYS_OFF = "Group first buys are switched off on this bot right now. You can launch without the group.";

export function joinedMembers(groupBuy: Pick<GroupBuy, "members"> | undefined): GroupBuyMember[] {
  return groupBuy?.members.filter((member) => member.status === "joined") ?? [];
}

/**
 * Why an idea can't launch in this mode because of its group first buy, or undefined if it can. Without anyone in it,
 * the launch is an ordinary one. With people in it, the bot never launches without them on its own: someone has to
 * turn the group buy off first.
 */
export function groupBuyLaunchProblem(groupBuy: GroupBuy, mode: LaunchJob["mode"]): string | undefined {
  if (groupBuy.status === "sent") return GROUP_BUY_CHECKING;
  if (groupBuy.status !== "open" || joinedMembers(groupBuy).length === 0) return undefined;
  if (!config.GROUP_FIRST_BUY_ENABLED) return GROUP_BUYS_OFF;
  if (mode === "api") return GROUP_BUY_NO_API;
  if (groupBuy.expiresAt.getTime() <= Date.now()) return GROUP_BUY_EXPIRED;
  return undefined;
}

async function readGroupBuy(client: Pick<PoolClient, "query">, proposalId: number): Promise<GroupBuy | undefined> {
  const row = (await client.query("SELECT * FROM group_buys WHERE proposal_id = $1", [proposalId])).rows[0];
  if (!row) return undefined;
  const members = await client.query("SELECT * FROM group_buy_members WHERE proposal_id = $1 ORDER BY id", [proposalId]);
  return {
    proposalId: Number(row.proposal_id),
    status: row.status as GroupBuy["status"],
    openedBy: Number(row.opened_by),
    closesAt: new Date(row.closes_at),
    expiresAt: new Date(row.expires_at),
    boardChatId: row.board_chat_id ? String(row.board_chat_id) : undefined,
    boardMessageId: row.board_message_id ? Number(row.board_message_id) : undefined,
    jobId: row.job_id ? Number(row.job_id) : undefined,
    mint: row.mint ? String(row.mint) : undefined,
    launchSignature: row.launch_signature ? String(row.launch_signature) : undefined,
    lastValidBlockHeight: row.last_valid_block_height ? Number(row.last_valid_block_height) : undefined,
    members: members.rows.map((member) => ({
      id: Number(member.id),
      userId: Number(member.user_id),
      name: String(member.name),
      walletAddress: String(member.wallet_address),
      lamports: BigInt(member.lamports),
      reservedLamports: BigInt(member.reserved_lamports),
      fingerprint: String(member.fingerprint),
      status: member.status as GroupBuyMember["status"],
      tokens: member.tokens === null ? undefined : BigInt(member.tokens),
      signature: member.signature ? String(member.signature) : undefined,
      error: member.error ? String(member.error) : undefined
    }))
  };
}

export async function getGroupBuy(proposalId: number): Promise<GroupBuy | undefined> {
  await databaseReady;
  return readGroupBuy(pool, proposalId);
}

/**
 * Changes a group first buy while nothing else can: it holds the same lock enqueueLaunchJob takes, so nobody joins,
 * leaves or changes it once the launch is queued. `change` returns why it refuses, or undefined when it's done.
 */
async function changeGroupBuy(
  proposalId: number,
  change: (client: PoolClient, groupBuy: GroupBuy | undefined) => Promise<string | undefined>,
  lockUser?: number
): Promise<{ groupBuy?: GroupBuy; refusal?: string }> {
  await databaseReady;
  return withTransaction(async (client) => {
    // Someone joining two coins at once: the second one waits, and then counts what the first one promised.
    if (lockUser !== undefined) await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [lockUser]);
    const idea = await client.query("SELECT status FROM proposals WHERE id = $1 FOR UPDATE", [proposalId]);
    const status = String(idea.rows[0]?.status ?? "gone");
    if (status !== "pending" && status !== "approved") return { refusal: `This idea is ${status}.` };
    if (await activeLaunchJob(client, proposalId)) return { refusal: GROUP_BUY_LOCKED };
    const groupBuy = await readGroupBuy(client, proposalId);
    if (groupBuy?.status === "sent") return { refusal: GROUP_BUY_CHECKING };
    const refusal = await change(client, groupBuy);
    return refusal === undefined ? { groupBuy: await readGroupBuy(client, proposalId) } : { refusal };
  });
}

/** Turns on an idea's group first buy. One that's already on stays as it is. */
export async function openGroupBuy(
  proposalId: number,
  openedBy: number,
  minutes: { open: number; valid: number }
): Promise<{ groupBuy?: GroupBuy; refusal?: string }> {
  return changeGroupBuy(proposalId, async (client, existing) => {
    if (existing?.status === "open") return undefined;
    await client.query(
      `INSERT INTO group_buys (proposal_id, status, opened_by, opened_at, closes_at, expires_at)
       VALUES ($1, 'open', $2, NOW(), NOW() + $3 * INTERVAL '1 minute', NOW() + $4 * INTERVAL '1 minute')
       ON CONFLICT (proposal_id) DO UPDATE SET status = 'open', opened_by = EXCLUDED.opened_by, opened_at = EXCLUDED.opened_at,
         closes_at = EXCLUDED.closes_at, expires_at = EXCLUDED.expires_at`,
      [proposalId, openedBy, minutes.open, minutes.open + minutes.valid]
    );
    return undefined;
  });
}

/** Turns it off and takes everyone out of it. */
export async function turnOffGroupBuy(proposalId: number): Promise<{ groupBuy?: GroupBuy; refusal?: string }> {
  return changeGroupBuy(proposalId, async (client, existing) => {
    if (existing?.status !== "open") return undefined;
    await client.query("UPDATE group_buys SET status = 'off' WHERE proposal_id = $1", [proposalId]);
    await client.query("UPDATE group_buy_members SET status = 'cancelled' WHERE proposal_id = $1 AND status = 'joined'", [proposalId]);
    return undefined;
  });
}

/**
 * Puts someone at the end of the line. `check` gets the amounts ahead of them and what they've promised to other coins,
 * both read under the lock, and returns why they can't join.
 */
export async function joinGroupBuy(
  proposalId: number,
  member: Pick<GroupBuyMember, "userId" | "name" | "walletAddress" | "lamports" | "reservedLamports" | "fingerprint">,
  check: (ahead: bigint[], promisedElsewhere: bigint) => string | undefined
): Promise<{ groupBuy?: GroupBuy; refusal?: string }> {
  return changeGroupBuy(
    proposalId,
    async (client, existing) => {
      if (existing?.status !== "open") return "The group first buy is off for this coin.";
      if (existing.closesAt.getTime() <= Date.now()) return "Joining has closed.";
      const ahead = joinedMembers(existing);
      if (ahead.some((other) => other.userId === member.userId)) return "You're already in. Leave first to change your amount.";
      const promised = await client.query(
        `SELECT COALESCE(SUM(m.reserved_lamports), 0)::bigint AS total
         FROM group_buy_members m
         JOIN group_buys g ON g.proposal_id = m.proposal_id
         JOIN proposals p ON p.id = m.proposal_id
         WHERE m.user_id = $1 AND m.proposal_id <> $2 AND p.status IN ('pending', 'approved')
           AND ((m.status = 'joined' AND g.status = 'open' AND g.expires_at > NOW()) OR (m.status = 'sent' AND g.status = 'sent'))`,
        [member.userId, proposalId]
      );
      const refusal = check(ahead.map((other) => other.lamports), BigInt(promised.rows[0].total));
      if (refusal) return refusal;
      // A new row, so someone who left and comes back goes to the end of the line.
      await client.query("DELETE FROM group_buy_members WHERE proposal_id = $1 AND user_id = $2", [proposalId, member.userId]);
      await client.query(
        `INSERT INTO group_buy_members (proposal_id, user_id, name, wallet_address, lamports, reserved_lamports, fingerprint, status, joined_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'joined', NOW())`,
        [
          proposalId,
          member.userId,
          member.name,
          member.walletAddress,
          String(member.lamports),
          String(member.reservedLamports),
          member.fingerprint
        ]
      );
      return undefined;
    },
    member.userId
  );
}

export async function leaveGroupBuy(proposalId: number, userId: number): Promise<{ groupBuy?: GroupBuy; refusal?: string }> {
  return changeGroupBuy(proposalId, async (client) => {
    const left = await client.query(
      "UPDATE group_buy_members SET status = 'left' WHERE proposal_id = $1 AND user_id = $2 AND status = 'joined' RETURNING id",
      [proposalId, userId]
    );
    return left.rows[0] ? undefined : "You haven't joined this one.";
  });
}

/** After the coin's settings changed: takes out everyone who agreed to the old ones. Returns them. */
export async function cancelOutdatedJoins(proposalId: number, fingerprint: string): Promise<GroupBuyMember[]> {
  const before = joinedMembers(await getGroupBuy(proposalId)).filter((member) => member.fingerprint !== fingerprint);
  if (before.length === 0) return [];
  const { refusal } = await changeGroupBuy(proposalId, async (client) => {
    await client.query(
      `UPDATE group_buy_members SET status = 'cancelled', error = 'The coin changed.'
       WHERE proposal_id = $1 AND status = 'joined' AND fingerprint <> $2`,
      [proposalId, fingerprint]
    );
    return undefined;
  });
  return refusal === undefined ? before : [];
}

export async function setGroupBuyBoard(proposalId: number, chatId: string, messageId: number): Promise<void> {
  await databaseReady;
  await pool.query("UPDATE group_buys SET board_chat_id = $2, board_message_id = $3 WHERE proposal_id = $1", [proposalId, chatId, messageId]);
}

/** Leaves someone out of the launch that's being prepared. Nothing of theirs has been sent. */
export async function dropGroupBuyMember(memberId: number, reason: string): Promise<void> {
  await databaseReady;
  await pool.query("UPDATE group_buy_members SET status = 'dropped', error = $2 WHERE id = $1 AND status = 'joined'", [memberId, reason]);
}

/** Saves what is about to be sent. If this fails nothing may be sent: a restart couldn't tell what happened. */
export async function markGroupBuySent(
  proposalId: number,
  sent: { mint: string; launchSignature: string; lastValidBlockHeight: number; members: { id: number; tokens: bigint; signature: string }[] }
): Promise<void> {
  await databaseReady;
  await withTransaction(async (client) => {
    const marked = await client.query(
      `UPDATE group_buys SET status = 'sent', mint = $2, launch_signature = $3, last_valid_block_height = $4,
         job_id = (SELECT id FROM launch_jobs WHERE proposal_id = $1 AND status = 'running' ORDER BY id DESC LIMIT 1)
       WHERE proposal_id = $1 AND status = 'open' RETURNING proposal_id`,
      [proposalId, sent.mint, sent.launchSignature, sent.lastValidBlockHeight]
    );
    if (!marked.rows[0]) throw new Error("The group first buy isn't open any more.");
    for (const member of sent.members) {
      const updated = await client.query(
        "UPDATE group_buy_members SET status = 'sent', tokens = $2, signature = $3 WHERE id = $1 AND status = 'joined' RETURNING id",
        [member.id, String(member.tokens), member.signature]
      );
      if (!updated.rows[0]) throw new Error("Someone in the group first buy isn't in line any more.");
    }
  });
}

/** What was sent can never land any more: everyone is back in line, as if it hadn't been sent. */
export async function reopenUnlandedGroupBuy(proposalId: number, launchSignature: string): Promise<void> {
  await databaseReady;
  await withTransaction(async (client) => {
    const reopened = await client.query(
      `UPDATE group_buys SET status = 'open', mint = NULL, launch_signature = NULL, last_valid_block_height = NULL
       WHERE proposal_id = $1 AND status = 'sent' AND launch_signature = $2 RETURNING proposal_id`,
      [proposalId, launchSignature]
    );
    if (!reopened.rows[0]) return;
    await client.query(
      "UPDATE group_buy_members SET status = 'joined', tokens = NULL, signature = NULL WHERE proposal_id = $1 AND status = 'sent'",
      [proposalId]
    );
  });
}

/** The coin launched: how each member's buy ended. */
export async function finishGroupBuy(
  proposalId: number,
  results: { id: number; status: "bought" | "failed" | "unknown"; error?: string }[]
): Promise<void> {
  await databaseReady;
  await withTransaction(async (client) => {
    await client.query("UPDATE group_buys SET status = 'done' WHERE proposal_id = $1", [proposalId]);
    for (const result of results) {
      await client.query("UPDATE group_buy_members SET status = $2, error = $3 WHERE id = $1 AND status = 'sent'", [
        result.id,
        result.status,
        result.error ?? null
      ]);
    }
  });
}

/** Launches that went out with a group first buy, and that nobody has settled: a restart, or a network that went quiet. */
export async function listUnsettledGroupBuys(): Promise<GroupBuy[]> {
  await databaseReady;
  const result = await pool.query(
    `SELECT proposal_id FROM group_buys
     WHERE status = 'sent'
       AND NOT EXISTS (SELECT 1 FROM launch_jobs WHERE launch_jobs.proposal_id = group_buys.proposal_id AND launch_jobs.status IN ('queued', 'running'))`
  );
  const found: GroupBuy[] = [];
  for (const row of result.rows) {
    const groupBuy = await readGroupBuy(pool, Number(row.proposal_id));
    if (groupBuy) found.push(groupBuy);
  }
  return found;
}

/** Records a launch that turned out to have gone through after the bot had lost track of it. */
export async function recordFoundLaunch(groupBuy: Pick<GroupBuy, "proposalId" | "jobId" | "mint" | "launchSignature">): Promise<void> {
  await databaseReady;
  const { proposalId, jobId, mint, launchSignature } = groupBuy;
  await withTransaction(async (client) => {
    await client.query("UPDATE proposals SET status = 'launched', launch_signature = $2 WHERE id = $1", [proposalId, launchSignature]);
    await client.query(
      `UPDATE launch_attempts SET status = 'success', signature = $2, mint = $3, error = NULL, completed_at = NOW()
       WHERE id = (SELECT id FROM launch_attempts WHERE proposal_id = $1 ORDER BY id DESC LIMIT 1)`,
      [proposalId, launchSignature, mint]
    );
    await client.query(
      `UPDATE launch_jobs SET status = 'success', signature = $2, mint = $3, outcome_unknown = FALSE, completed_at = COALESCE(completed_at, NOW())
       WHERE id = $1`,
      [jobId, launchSignature, mint]
    );
  });
}

/** The same launch, once it's certain that it never went through: launching again is safe. */
export async function recordLostLaunch(jobId: number): Promise<void> {
  await databaseReady;
  await pool.query("UPDATE launch_jobs SET outcome_unknown = FALSE, last_error = 'It never went through.' WHERE id = $1", [jobId]);
}

async function withTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // On a broken connection this fails too, and the first error is the one that says what happened.
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function asIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}
