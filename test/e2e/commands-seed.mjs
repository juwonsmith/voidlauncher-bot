// Runs before the bot in commands.mjs: what a live database can hold but a DRY_RUN bot can't make on its own. A Pump.fun
// idea that already launched, and a member's personal wallet encrypted with a key the bot doesn't have (as after a key
// change without WALLET_ENCRYPTION_LEGACY_KEYS). Prints what it made as one JSON line.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

// The bot's config loads .env from the working folder and lets it override DATABASE_URL, and the repo's .env points
// at production: this writes rows, so it must only ever reach a throwaway database.
if (fs.existsSync(path.join(process.cwd(), ".env"))) {
  throw new Error("Refusing to run: this folder has a .env. Run the seed only through test/e2e/commands.mjs.");
}
const isLocal = (url) => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};
if (!isLocal(process.env.DATABASE_URL)) throw new Error("Refusing to run: DATABASE_URL isn't a local throwaway database.");

const BOT_DIR = process.env.BOT_DIR;
const DIST = `file:///${path.join(BOT_DIR, process.env.E2E_DIST ?? "dist").replace(/\\/g, "/")}/`;
const require = createRequire(`${BOT_DIR}/package.json`);
const pg = require("pg");
const nacl = require("tweetnacl");
const bs58 = require("bs58").default ?? require("bs58");
const db = await import(DIST + "db.js");
if (!isLocal(process.env.DATABASE_URL)) throw new Error("Refusing to run: loading the bot pointed DATABASE_URL somewhere else.");

const { GROUP_A, CREATOR, LOCKED_USER, IMAGE_URL } = process.env;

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

const ids = {};
ids.launched = (
  await client.query(
    `INSERT INTO proposals (launchpad, name, symbol, description, image, status, created_by, created_by_username, created_at,
                            chat_id, launch_signature, pumpfun_cashback)
     VALUES ('pumpfun', 'Already Out', 'GONE', 'A coin this group already launched.', $1, 'launched', $2, $3, NOW(), $4, 'e2e-signature', false)
     RETURNING id`,
    [IMAGE_URL, CREATOR, `user${CREATOR}`, GROUP_A]
  )
).rows[0].id;

// From before Pump.fun ended cashback: an approved idea with it on, and a draft left at that question.
ids.oldCashback = (
  await client.query(
    `INSERT INTO proposals (launchpad, name, symbol, description, image, status, created_by, created_by_username, created_at,
                            chat_id, pumpfun_cashback)
     VALUES ('pumpfun', 'Older Cashback', 'OLDC', 'A coin saved with cashback on.', $1, 'approved', $2, $3, NOW(), $4, true)
     RETURNING id`,
    [IMAGE_URL, CREATOR, `user${CREATOR}`, GROUP_A]
  )
).rows[0].id;
ids.draftMessage = 990001;
await client.query("INSERT INTO wizard_drafts (draft_key, data, touched_at) VALUES ($1, $2, NOW())", [
  `${LOCKED_USER}:${LOCKED_USER}`,
  JSON.stringify({
    step: "cashback",
    data: { launchpad: "pumpfun", name: "Left Waiting", symbol: "WAIT", description: "A draft from before the update.", image: IMAGE_URL, pumpfunCashback: true },
    promptMessageId: ids.draftMessage,
    messageIds: [ids.draftMessage]
  })
]);

// Same format as the bot's own (AES-256-GCM, iv.tag.data in base64), under a key the bot was never given.
const otherKey = crypto.randomBytes(32);
const iv = crypto.randomBytes(12);
const cipher = crypto.createCipheriv("aes-256-gcm", otherKey, iv);
const keypair = nacl.sign.keyPair();
const sealed = Buffer.concat([cipher.update(bs58.encode(keypair.secretKey), "utf8"), cipher.final()]);
const encrypted = `${iv.toString("base64")}.${cipher.getAuthTag().toString("base64")}.${sealed.toString("base64")}`;
ids.lockedWallet = bs58.encode(keypair.publicKey);
await client.query(
  `INSERT INTO wallets (scope, scope_id, address, encrypted_secret_key, provider, created_at)
   VALUES ('user', $1, $2, $3, 'local', NOW())`,
  [LOCKED_USER, ids.lockedWallet, encrypted]
);

await client.end();
console.log(JSON.stringify(ids));
process.exit(0);
