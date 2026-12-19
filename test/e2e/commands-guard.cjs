// Preloaded with --require by commands.mjs, after patch-telegram.cjs. Keeps the bot under test off the internet:
// - every TCP connection to anything but this machine is refused before DNS or a byte is sent, and the host is written
//   to E2E_BLOCKED_LOG so the run can say which code paths tried to leave;
// - the two outside calls the bot makes as part of normal Telegram use go to the fake server instead: Telegram's file
//   API (getFile and the file download, for images uploaded as photos) and PumpPortal's create-wallet (/groupwallet).
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");

const FAKE = process.env.FAKE_TELEGRAM_ROOT;
const BLOCKED_LOG = process.env.E2E_BLOCKED_LOG;
if (!FAKE || !BLOCKED_LOG) throw new Error("commands-guard.cjs needs FAKE_TELEGRAM_ROOT and E2E_BLOCKED_LOG.");

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "::ffff:127.0.0.1"]);

function target(args) {
  let [first, second] = args;
  // net.connect hands Socket#connect its already-normalized [options, callback] array.
  if (Array.isArray(first)) first = first[0];
  if (first && typeof first === "object") return { host: first.path ? undefined : first.host ?? "localhost", port: first.port, path: first.path };
  if (typeof first === "number" || /^\d+$/.test(String(first))) return { host: typeof second === "string" ? second : "localhost", port: first };
  return { path: first };
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const { host, port, path } = target(args);
  if (!path && host && !LOOPBACK.has(String(host).toLowerCase())) {
    try {
      fs.appendFileSync(BLOCKED_LOG, `${host}:${port}\n`);
    } catch {
      // The log is a convenience; the block is what matters.
    }
    const error = Object.assign(new Error(`connect ECONNREFUSED ${host}:${port} (blocked by the e2e network guard)`), {
      code: "ECONNREFUSED"
    });
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return connect.apply(this, args);
};

// fetch(): Telegram's getFile, and PumpPortal's wallet creation.
const REWRITES = [
  ["https://api.telegram.org/", `${FAKE}/`],
  ["https://pumpportal.fun/api/create-wallet", `${FAKE}/pumpportal/create-wallet`]
];
const rewrite = (url) => {
  for (const [from, to] of REWRITES) if (url.startsWith(from)) return to + url.slice(from.length);
  return undefined;
};
const realFetch = globalThis.fetch;
globalThis.fetch = function (input, init) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : undefined;
  const moved = url === undefined ? undefined : rewrite(url);
  return realFetch.call(this, moved ?? input, init);
};

// https.get(): the image download of a Telegram upload, from api.telegram.org/file/bot<token>/...
for (const name of ["get", "request"]) {
  const real = https[name];
  https[name] = function (input, ...rest) {
    const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : undefined;
    if (url && url.hostname === "api.telegram.org") return http[name](new URL(`${FAKE}${url.pathname}${url.search}`), ...rest);
    return real.call(this, input, ...rest);
  };
}
