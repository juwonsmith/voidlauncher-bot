import { spawn } from "node:child_process";

const suffixes = ["pump", "bonk", "bags"];
const RESTART_DELAY_MS = 30_000;

const build = spawn("cargo", ["build", "--release", "--manifest-path", "rust/vanity-worker/Cargo.toml"], {
  stdio: "inherit",
  shell: process.platform === "win32"
});

build.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  if (code !== 0) process.exit(code ?? 1);
  startWorkers();
});

const children = new Map();
let stopping = false;

function startWorkers() {
  for (const suffix of suffixes) startWorker(suffix);
}

function startWorker(suffix) {
  if (stopping) return;
  const child = spawn(process.execPath, ["scripts/run-vanity-worker.mjs", suffix], {
    env: {
      ...process.env,
      SKIP_VANITY_BUILD: "true"
    },
    stdio: ["ignore", "pipe", "pipe"],
    shell: false
  });
  children.set(suffix, child);

  child.stdout.on("data", (chunk) => process.stdout.write(`[${suffix}] ${chunk}`));
  child.stderr.on("data", (chunk) => process.stderr.write(`[${suffix}] ${chunk}`));
  child.on("exit", (code, signal) => {
    // Code 0 means its pool is full.
    if (stopping || code === 0) return console.log(`[${suffix}] worker finished`);
    console.error(`[${suffix}] worker exited with ${signal ? `signal ${signal}` : `code ${code}`}; restarting in ${RESTART_DELAY_MS / 1000}s`);
    setTimeout(() => startWorker(suffix), RESTART_DELAY_MS);
  });
}

function stopAll(signal) {
  stopping = true;
  for (const child of children.values()) child.kill(signal);
}

process.once("SIGINT", () => {
  stopAll("SIGINT");
  process.exit(130);
});

process.once("SIGTERM", () => {
  stopAll("SIGTERM");
  process.exit(143);
});
