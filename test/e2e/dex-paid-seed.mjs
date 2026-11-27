// Runs before the bot in dex-paid.mjs: the group's Solana launch wallet, stored the way /groupwallet stores it and
// encrypted with the test's own key, and a coin the group launched through the bot, whose details fill in its listing.
// Prints what it made as one JSON line.
import { createRequire } from "node:module";

const BOT_DIR = process.env.BOT_DIR;
const DIST = `file:///${BOT_DIR.replace(/\\/g, "/")}/dist/`;
const require = createRequire(`${BOT_DIR}/package.json`);
const pg = require("pg");
const nacl = require("tweetnacl");
const bs58 = require("bs58").default ?? require("bs58");
const db = await import(DIST + "db.js");
const { encryptMintSecret } = await import(DIST + "wallets.js");

const { GROUP, ADMIN, TOKEN_OURS } = process.env;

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

const keypair = nacl.sign.keyPair();
const wallet = bs58.encode(keypair.publicKey);
await client.query(
  `INSERT INTO wallets (scope, scope_id, address, encrypted_secret_key, encrypted_api_key, provider, created_at)
   VALUES ('group_portal', $1, $2, $3, $4, 'pumpportal', NOW())`,
  [GROUP, wallet, encryptMintSecret(bs58.encode(keypair.secretKey)), encryptMintSecret("e2e-api-key")]
);

const idea = await client.query(
  `INSERT INTO proposals (launchpad, name, symbol, description, image, website, twitter, telegram, status, created_by, created_at, chat_id)
   VALUES ('pumpfun', 'Our Coin', 'OURS', 'Our community coin, launched from this group.', 'https://example.com/ours-logo.png',
           'https://ours.example.com', 'https://x.com/ourscoin', 'https://t.me/ourscoin', 'launched', $1, NOW(), $2) RETURNING id`,
  [ADMIN, GROUP]
);
await client.query(
  `INSERT INTO launch_attempts (proposal_id, launchpad, mode, payer_address, chat_id, actor_id, status, mint, created_at, completed_at)
   VALUES ($1, 'pumpfun', 'group', $2, $3, $4, 'success', $5, NOW(), NOW())`,
  [idea.rows[0].id, wallet, GROUP, ADMIN, TOKEN_OURS]
);

await client.end();
console.log(JSON.stringify({ wallet }));
process.exit(0);
