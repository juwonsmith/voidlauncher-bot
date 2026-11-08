// Runs before the bot: leaves the throwaway database the way a live one looks before this change (no proposals.chat_id),
// with old ideas and with launch jobs already queued by people who shouldn't be able to run them.
import { createRequire } from "node:module";

const BOT_DIR = process.env.BOT_DIR;
const DIST = `file:///${BOT_DIR.replace(/\\/g, "/")}/dist/`;
const pg = createRequire(`${BOT_DIR}/package.json`)("pg");
const db = await import(DIST + "db.js");

const { GROUP_A, GROUP_B, MEMBER, ADMIN, STRANGER, IMAGE_URL } = process.env;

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
await client.query("ALTER TABLE proposals DROP COLUMN chat_id");

const idea = async (name, status, launchpad, image) =>
  (
    await client.query(
      `INSERT INTO proposals (launchpad, name, symbol, description, image, status, created_by, created_at)
       VALUES ($1, $2, 'OLD', 'An idea from before chat ids were recorded.', $3, $4, $5, NOW()) RETURNING id`,
      [launchpad, name, image ?? null, status, MEMBER]
    )
  ).rows[0].id;
const order = (proposalId, chatId) =>
  client.query("INSERT INTO custom_ca_orders (proposal_id, chat_id, status, created_at) VALUES ($1, $2, 'cancelled', NOW())", [proposalId, chatId]);
const job = async (proposalId, mode, chatId, actorId) =>
  (
    await client.query(
      `INSERT INTO launch_jobs (proposal_id, launchpad, mode, chat_id, actor_id, status, attempts, created_at, run_after)
       VALUES ($1, 'robinhood', $2, $3, $4, 'queued', 0, NOW(), NOW()) RETURNING id`,
      [proposalId, mode, chatId, actorId]
    )
  ).rows[0].id;

const ids = {};
ids.legacyPending = await idea("Old Pending", "pending", "pumpfun", IMAGE_URL);
ids.legacyFromGroup = await idea("Old From Group", "pending", "pumpfun", IMAGE_URL);
await order(ids.legacyFromGroup, GROUP_A);

ids.jobApiIdea = await idea("Queued Api", "approved", "robinhood");
ids.jobForeignIdea = await idea("Queued Foreign", "approved", "robinhood");
await order(ids.jobForeignIdea, GROUP_A);
ids.jobPersonalIdea = await idea("Queued Personal", "approved", "robinhood");
ids.jobGoodIdea = await idea("Queued Good", "approved", "robinhood");
await order(ids.jobGoodIdea, GROUP_A);

ids.jobApi = await job(ids.jobApiIdea, "api", GROUP_B, STRANGER);
ids.jobForeign = await job(ids.jobForeignIdea, "group", GROUP_B, STRANGER);
ids.jobPersonal = await job(ids.jobPersonalIdea, "personal", GROUP_B, STRANGER);
ids.jobGood = await job(ids.jobGoodIdea, "group", GROUP_A, ADMIN);

await client.end();
console.log(JSON.stringify(ids));
process.exit(0);
