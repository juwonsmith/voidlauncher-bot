// The launch queue against a real (throwaway, in-memory) Postgres: one idea never has two launches in the queue, a
// queued one can be cancelled, its settings stay put, and a launch nobody can vouch for is never retried or repeated from
// an old spend card. No Telegram, no chain, and the repo's .env (production) is never loaded.
//
// usage: npm run build, then PGTEST_DIR=<folder with @electric-sql/pglite and pglite-socket> node test/e2e/launch-queue.mjs
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const BOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
if (!process.env.PGTEST_DIR) throw new Error("Set PGTEST_DIR to a folder with @electric-sql/pglite and @electric-sql/pglite-socket installed.");
const PGTEST_DIR = path.resolve(process.env.PGTEST_DIR);
const fromPgTest = (entry) => import(pathToFileURL(path.join(PGTEST_DIR, "node_modules", entry)).href);
const { PGlite } = await fromPgTest("@electric-sql/pglite/dist/index.js");
const { PGLiteSocketServer } = await fromPgTest("@electric-sql/pglite-socket/dist/index.js");

process.chdir(os.tmpdir());
const DB_PORT = 5651;
Object.assign(process.env, {
  TELEGRAM_BOT_TOKEN: "1:fake",
  ADMIN_TELEGRAM_IDS: "1",
  DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${DB_PORT}/postgres`,
  DATABASE_POOL_MAX: "1",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
  DRY_RUN: "true"
});
const lite = await PGlite.create();
const server = new PGLiteSocketServer({ db: lite, port: DB_PORT, host: "127.0.0.1" });
await server.start();
const db = await import(pathToFileURL(path.join(BOT_DIR, process.env.E2E_DIST ?? "dist", "db.js")).href);
await db.assertDatabaseReady();
const sql = async (text, args) => (await lite.query(text, args)).rows;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || detail === "" ? "" : ` (${JSON.stringify(detail)})`}`);
};
const idea = (over = {}) => ({ launchpad: "pumpfun", name: "Void Cat", symbol: "VCAT", description: "A cat in the void.", image: "https://x.test/a.png", ...over });
const approvedIdea = async (over) => {
  const proposal = await db.createProposal(idea(over), 7, "seven", "-100");
  await db.approveProposal(proposal.id, 1);
  return proposal.id;
};
const job = (proposalId, mode = "group") => ({ proposalId, launchpad: "pumpfun", mode, chatId: "-100", actorId: 7 });
const NO_RETRY = { retryDelayMs: 0, maxAttempts: 0 };

const pending = await db.createProposal(idea(), 7, "seven", "-100");
check("an idea nobody approved can't be queued", (await db.enqueueLaunchJob(job(pending.id))).reason === "not_approved");
check("...nor from the bot's wallet", (await db.enqueueLaunchJob(job(pending.id, "api"))).reason === "not_approved");
check("...nor by someone else from their own wallet", (await db.enqueueLaunchJob({ ...job(pending.id, "personal"), actorId: 8 })).reason === "not_approved");
check("...nor by nobody in particular", (await db.enqueueLaunchJob({ ...job(pending.id, "personal"), actorId: undefined })).reason === "not_approved");
const own = await db.enqueueLaunchJob(job(pending.id, "personal"));
check("its creator can, from their own wallet", own.queued, own);
check("once", (await db.enqueueLaunchJob(job(pending.id, "personal"))).reason === "active");
check("and can take it back", (await db.cancelQueuedLaunch(pending.id)) === "cancelled");
const unapproved = await db.createProposal(idea(), 7, "seven", "-100");
check("an idea that launches without an approval is marked launched", (await db.markLaunched(unapproved.id, "sig"))?.status === "launched");
check("...so it can't be launched twice", (await db.enqueueLaunchJob(job(unapproved.id, "personal"))).reason === "not_approved");
await db.rejectProposal(pending.id, "no");
check("but not after an admin rejected it", (await db.enqueueLaunchJob(job(pending.id, "personal"))).reason === "not_approved");

const id = await approvedIdea();
const together = await Promise.all([db.enqueueLaunchJob(job(id)), db.enqueueLaunchJob(job(id, "personal")), db.enqueueLaunchJob(job(id, "api"))]);
check("three modes confirmed at once queue one launch", together.filter((result) => result.queued).length === 1, together);
check("the others are told which job is active", together.filter((result) => result.reason === "active").length === 2);
check("settings can't change while it's queued", (await db.updateProposalCashback(id, true)) === undefined && (await db.updateProposalFeeShares(id, "none")) === undefined);
check("a queued launch can be cancelled", (await db.cancelQueuedLaunch(id)) === "cancelled");
check("nothing is left for the worker", (await db.claimNextLaunchJob(3)) === undefined);
check("cancelling again finds nothing", (await db.cancelQueuedLaunch(id)) === "none");
check("settings can change again", (await db.updateProposalFeeShares(id, "none"))?.pumpfunFeeShares === "none");

const again = await db.enqueueLaunchJob(job(id));
check("a cancelled idea can be launched again", again.queued);
const running = await db.claimNextLaunchJob(3);
check("the worker takes it", running?.id === again.job.id);
check("a running launch can't be cancelled", (await db.cancelQueuedLaunch(id)) === "running");
check("nor queued a second time", (await db.enqueueLaunchJob(job(id, "personal"))).reason === "active");

const cardBefore = new Date(Date.now() - 60_000);
check("a launch that may have gone out isn't retried", (await db.failLaunchJob(running.id, "sent", { retryDelayMs: 0, maxAttempts: 3, outcomeUnknown: true })) === false);
check("a spend card from before it is refused", (await db.enqueueLaunchJob(job(id), cardBefore)).reason === "outdated_card");
check("the next card can warn about it", (await db.latestUnknownLaunch(id))?.id === running.id);
const deliberate = await db.enqueueLaunchJob(job(id), new Date(Date.now() + 1_000));
check("launching again on purpose, from a new card, works", deliberate.queued);
const second = await db.claimNextLaunchJob(3);
check("an ordinary failure goes back in the queue", (await db.failLaunchJob(second.id, "timeout", { retryDelayMs: 0, maxAttempts: 3 })) === true);
check("until its attempts run out", (await db.claimNextLaunchJob(3))?.attempts === 2 && (await db.failLaunchJob(second.id, "no", NO_RETRY)) === false);

const crashed = await approvedIdea();
await db.enqueueLaunchJob(job(crashed));
const lost = await db.claimNextLaunchJob(3);
await sql("UPDATE launch_jobs SET started_at = NOW() - INTERVAL '20 minutes', heartbeat_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [lost.id]);
check("a long launch that still reports in is left alone", (await db.failStaleLaunchJobs()).length === 0);
await sql("UPDATE launch_jobs SET heartbeat_at = NOW() - INTERVAL '4 minutes' WHERE id = $1", [lost.id]);
const nextRun = await db.nextLaunchJobRunAt(3);
check("the worker wakes for one that stopped", nextRun !== undefined && nextRun.getTime() <= Date.now(), nextRun);
const stale = await db.failStaleLaunchJobs();
check("one that stopped is given up on, outcome unknown", stale.length === 1 && stale[0].outcomeUnknown && stale[0].status === "failed", stale);
await sql("INSERT INTO launch_jobs (proposal_id, launchpad, mode, chat_id, status, started_at, created_at, run_after) VALUES ($1,'pumpfun','group','-100','running', NOW() - INTERVAL '5 minutes', NOW(), NOW())", [crashed]);
check("a job from before heartbeats keeps its 15 minutes", (await db.failStaleLaunchJobs()).length === 0);

const attempt = async (over) => {
  const attemptId = await db.createLaunchAttempt({ proposalId: id, launchpad: "pumpfun", mode: "group", chatId: "-100", actorId: 7, payerAddress: "W" });
  await db.finishLaunchAttempt(attemptId, { status: "success", ...over });
};
const today = new Date(Date.now() - 86_400_000).toISOString();
await attempt({});
check("a dry run doesn't use up the daily limit", (await db.countSuccessfulLaunchesSince("chat", "-100", today)) === 0);
await attempt({ mint: "MINT" });
check("a real launch does, with or without a transaction id", (await db.countSuccessfulLaunchesSince("chat", "-100", today)) === 1);
check("the wallet and coin of a launch can be found", (await db.findSuccessfulLaunch(id))?.payerAddress === "W" && (await db.findSuccessfulLaunch(id))?.mint === "MINT");
check("all coins of a launchpad are listed", JSON.stringify(await db.listAllLaunchedMints("pumpfun")) === '["MINT"]');

const custom = await db.createProposal(idea({ customCaPattern: "cat", customCaPosition: "end", customCaFeeSol: 0.1 }), 7, "seven", "-100");
check("a custom CA order is saved with its idea", (await db.getCustomCaOrder(custom.id))?.status === "pending");
await db.markCustomCaOrderUsed(custom.id);
check("a custom CA used moments ago stays used", !(await db.reopenCustomCaOrder(custom.id)) && (await db.getCustomCaOrder(custom.id))?.status === "used");
await sql("UPDATE custom_ca_orders SET used_at = NOW() - INTERVAL '11 minutes' WHERE proposal_id = $1", [custom.id]);
check("later it can be used again", (await db.reopenCustomCaOrder(custom.id)) && (await db.getCustomCaOrder(custom.id))?.status === "ready");

await sql("INSERT INTO vanity_mints (suffix, address, secret_key_base58, status, created_at, reserved_at, proposal_id) VALUES ('p','old','s','reserved',NOW(),NOW() - INTERVAL '1 hour',$1), ('p','new','s','reserved',NOW(),NOW(),$1), ('p','busy','s','reserved',NOW(),NOW() - INTERVAL '1 hour',$2)", [id, crashed]);
const abandoned = await db.listAbandonedVanityMints();
check("only an old reservation nobody is using is abandoned", abandoned.length === 1 && abandoned[0].address === "old", abandoned);

await db.saveWizardDraft("a", { step: "name" });
await db.saveWizardDraft("a", { step: "symbol" });
await db.saveWizardDraft("b", { step: "name" });
await sql("UPDATE wizard_drafts SET touched_at = NOW() - INTERVAL '2 days' WHERE draft_key = 'b'");
const drafts = await db.loadWizardDrafts(86_400_000);
check("drafts survive a restart, old ones don't", drafts.length === 1 && drafts[0].data.step === "symbol", drafts);
await db.deleteWizardDraft("a");
check("a finished draft is gone", (await db.loadWizardDrafts(86_400_000)).length === 0);

console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILED`}`);
await Promise.race([db.closeDatabase(), new Promise((resolve) => setTimeout(resolve, 1_000))]);
await server.stop().catch(() => undefined);
process.exit(failures === 0 ? 0 : 1);
