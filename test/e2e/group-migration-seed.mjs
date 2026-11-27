// Runs before the bot in group-migration.mjs. Makes Solana group wallets the way /groupwallet stores them (the bot can't
// make them in a test: that asks PumpPortal), encrypted with the test's own key. Under the chat id that's about to go
// stale it also leaves an idea, a launch job still waiting to run, a custom CA order and a successful launch, and one
// more launch under the group that upgrades before the bot followed upgrades. Prints what it made as one JSON line.
import { createRequire } from "node:module";

const BOT_DIR = process.env.BOT_DIR;
const DIST = `file:///${BOT_DIR.replace(/\\/g, "/")}/dist/`;
const require = createRequire(`${BOT_DIR}/package.json`);
const pg = require("pg");
const nacl = require("tweetnacl");
const bs58 = require("bs58").default ?? require("bs58");
const db = await import(DIST + "db.js");
const { encryptMintSecret } = await import(DIST + "wallets.js");

const groups = JSON.parse(process.env.SEED_SOLANA_GROUPS);
const { STALE_CHAT, LATE_CHAT, ADMIN } = process.env;

await db.assertDatabaseReady();
await db.closeDatabase();

// PGlite serves one connection at a time, and the one above takes a moment to let go.
async function connect() {
  for (let attempt = 1; ; attempt++) {
    const candidate = new pg.Client({ connectionString: process.env.DATABASE_URL });
    candidate.on("error", () => undefined);
    try {
      await candidate.connect();
      await candidate.query("SELECT 1");
      return candidate;
    } catch (error) {
      await candidate.end().catch(() => undefined);
      if (attempt >= 20) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}
const client = await connect();

const out = { solana: {} };
for (const [name, chatId] of Object.entries(groups)) {
  const keypair = nacl.sign.keyPair();
  const address = bs58.encode(keypair.publicKey);
  await client.query(
    `INSERT INTO wallets (scope, scope_id, address, encrypted_secret_key, encrypted_api_key, provider, created_at)
     VALUES ('group_portal', $1, $2, $3, $4, 'pumpportal', NOW())`,
    [chatId, address, encryptMintSecret(bs58.encode(keypair.secretKey)), encryptMintSecret(`e2e-api-key-${name}`)]
  );
  out.solana[name] = address;
}

const idea = await client.query(
  `INSERT INTO proposals (launchpad, name, symbol, description, status, created_by, created_at, chat_id)
   VALUES ('pumpfun', 'Before Upgrade', 'BEFORE', 'An idea from before the group upgraded.', 'pending', $1, NOW(), $2) RETURNING id`,
  [ADMIN, STALE_CHAT]
);
out.idea = Number(idea.rows[0].id);
await client.query(
  "INSERT INTO custom_ca_orders (proposal_id, chat_id, status, created_at) VALUES ($1, $2, 'cancelled', NOW())",
  [out.idea, STALE_CHAT]
);
// Not due for a day, so it's still queued when the group upgrades.
const job = await client.query(
  `INSERT INTO launch_jobs (proposal_id, launchpad, mode, chat_id, actor_id, status, attempts, created_at, run_after)
   VALUES ($1, 'pumpfun', 'group', $2, $3, 'queued', 0, NOW(), NOW() + INTERVAL '1 day') RETURNING id`,
  [out.idea, STALE_CHAT, ADMIN]
);
out.job = Number(job.rows[0].id);
const attempt = async (chatId) =>
  Number(
    (
      await client.query(
        `INSERT INTO launch_attempts (proposal_id, launchpad, mode, chat_id, actor_id, status, created_at, completed_at)
         VALUES ($1, 'pumpfun', 'group', $2, $3, 'success', NOW(), NOW()) RETURNING id`,
        [out.idea, chatId, ADMIN]
      )
    ).rows[0].id
  );
out.attempt = await attempt(STALE_CHAT);
out.lateAttempt = await attempt(LATE_CHAT);

await client.end();
console.log(JSON.stringify(out));
process.exit(0);
