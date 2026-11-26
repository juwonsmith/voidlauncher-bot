// Runs before the bot: leaves the throwaway database the way a live one looks before this change (no proposals.chat_id),
// with old ideas, launch jobs already queued by people who shouldn't be able to run them, and launch jobs left running
// by a process that died.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

// This script drops a column and writes fake jobs, so it must never reach a real database. The bot's config loads .env
// from the working folder and lets it override DATABASE_URL, and the repo's .env points at production.
if (fs.existsSync(path.join(process.cwd(), ".env"))) {
  throw new Error("Refusing to run: this folder has a .env. Run the seed only through test/e2e/permissions.mjs.");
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
const pg = createRequire(`${BOT_DIR}/package.json`)("pg");
const db = await import(DIST + "db.js");
if (!isLocal(process.env.DATABASE_URL)) throw new Error("Refusing to run: loading the bot pointed DATABASE_URL somewhere else.");

const { GROUP_A, GROUP_B, OLD_AUTHOR, ADMIN, STRANGER, IMAGE_URL } = process.env;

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
      [launchpad, name, image ?? null, status, OLD_AUTHOR]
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
// A job some process had started, as a crash or a deploy would leave it.
const runningJob = async (proposalId, chatId, actorId, startedMinutesAgo) =>
  (
    await client.query(
      `INSERT INTO launch_jobs (proposal_id, launchpad, mode, chat_id, actor_id, status, attempts, created_at, run_after, started_at)
       VALUES ($1, 'robinhood', 'group', $2, $3, 'running', 1, NOW(), NOW(), NOW() - make_interval(mins => $4::int)) RETURNING id`,
      [proposalId, chatId, actorId, startedMinutesAgo]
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

// Started 20 minutes ago by a process that's gone: it may have sent its transaction, so it must never run again.
ids.staleIdea = await idea("Interrupted Launch", "approved", "robinhood");
await order(ids.staleIdea, GROUP_A);
ids.jobStale = await runningJob(ids.staleIdea, GROUP_A, ADMIN, 20);
// Started a moment ago: still inside its window, so it's left alone, and its idea can't be rejected under it.
ids.runningIdea = await idea("Launching Now", "approved", "robinhood");
await order(ids.runningIdea, GROUP_A);
ids.jobRunning = await runningJob(ids.runningIdea, GROUP_A, ADMIN, 0);

await client.end();
console.log(JSON.stringify(ids));
process.exit(0);
