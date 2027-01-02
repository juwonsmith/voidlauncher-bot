// What people type: amounts, fee splits and pasted ideas. Nothing here may guess, drop or misread a value that ends up
// deciding what a launch spends.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import pg from "pg";

// The settings module reads .env from the working directory, and the repo's .env is production.
process.chdir(os.tmpdir());
Object.assign(process.env, {
  TELEGRAM_BOT_TOKEN: "1:fake",
  ADMIN_TELEGRAM_IDS: "1",
  DATABASE_URL: "postgres://fake:fake@127.0.0.1:1/fake",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
  // Left over on a server from before cashback ended. It has to be ignored.
  PUMPFUN_CASHBACK: "true",
  PUMPFUN_FEE_SHARES: "creator:10000",
  MIN_IMAGE_DIMENSION: "256",
  MAX_IMAGE_DIMENSION: "2048",
  REQUIRE_SQUARE_IMAGE: "true"
});

const query = async () => ({ rows: [], rowCount: 0 });
Object.assign(pg.Pool.prototype, { query, connect: async () => ({ query, release() {} }) });

const { parseDecimalAmount, parseDecimalEther } = await import("../src/amounts.js");
const { normalizeFeeShareSetting, feeRecipients } = await import("../src/feeShares.js");
const { cashbackNote, effectiveFeeShares } = await import("../src/launchSettings.js");
const { parseIdea } = await import("../src/parser.js");
const { validateImageFile } = await import("../src/imageValidation.js");
const { LaunchChecks } = await import("../src/launchChecks.js");
const { LaunchSentError, isRetryableLaunchJobError } = await import("../src/launchErrors.js");
const { profileOrderStatus } = await import("../src/dexOrders.js");
const { explorerTxUrl, feeShareLabel } = await import("../src/messages.js");
const { encryptMintSecret, readPoolMintSecret } = await import("../src/wallets.js");

const A = Keypair.generate().publicKey.toBase58();
const B = Keypair.generate().publicKey.toBase58();

test("amounts are plain decimals only", () => {
  assert.equal(parseDecimalAmount(" 0.01 "), 0.01);
  assert.equal(parseDecimalAmount(".5"), 0.5);
  assert.equal(parseDecimalAmount("0"), 0);
  for (const text of ["0x10", "1e3", "", "-1", "1,5", "1.2.3", "Infinity", "."]) assert.equal(parseDecimalAmount(text), undefined, text);
});

test("tiny amounts turn into wei", () => {
  assert.equal(parseDecimalEther(0.0000001), 100_000_000_000n);
  assert.equal(parseDecimalEther(0.1), 100_000_000_000_000_000n);
  assert.equal(parseDecimalEther(0), 0n);
});

test("fee splits read percentages and basis points", () => {
  assert.equal(normalizeFeeShareSetting(`${A}:50,creator:50`), `${A}:5000,creator:5000`);
  assert.equal(normalizeFeeShareSetting(`${A}:50%,creator:50%`), `${A}:5000,creator:5000`);
  assert.equal(normalizeFeeShareSetting(`${A}:2000,CREATOR:8000`), `${A}:2000,creator:8000`);
  assert.equal(normalizeFeeShareSetting(`${A}:50,creator:9950`), `${A}:50,creator:9950`, "50 next to 9950 is 0.5%, not 50%");
  assert.equal(normalizeFeeShareSetting(`${A}:0.5,creator:99.5`), `${A}:50,creator:9950`);
  assert.equal(normalizeFeeShareSetting("creator"), "creator:10000");
  assert.equal(normalizeFeeShareSetting("Off"), "none");
});

test("fee splits Pump.fun would refuse are refused before launch", () => {
  assert.throws(() => normalizeFeeShareSetting(`${A}:50,${A}:50`), /only be listed once/);
  assert.throws(() => normalizeFeeShareSetting(`${A}:50,creator:40`), /100%/);
  assert.throws(() => normalizeFeeShareSetting("nonsense:50,creator:50"), /real Solana/);
  assert.throws(() => normalizeFeeShareSetting(`${A}:0,creator:100`), /pairs/);
  assert.throws(() => normalizeFeeShareSetting(`${A}`), /pairs/);
  const eleven = Array.from({ length: 11 }, (_, index) => `${Keypair.generate().publicKey.toBase58()}:${index === 0 ? 9000 : 100}`);
  assert.throws(() => normalizeFeeShareSetting(eleven.join(",")), /at most 10/);
});

test("the creator's own address and \"creator\" are one recipient", () => {
  const creator = Keypair.generate().publicKey;
  const recipients = feeRecipients(`${creator.toBase58()}:3000,creator:2000,${B}:5000`, creator);
  assert.deepEqual(
    recipients.map(({ address, shareBps }) => [address.toBase58(), shareBps]),
    [
      [creator.toBase58(), 5000],
      [B, 5000]
    ]
  );
  assert.deepEqual(feeRecipients("none", creator), []);
  assert.deepEqual(feeRecipients("", creator), []);
});

test("an idea that says none keeps the bot's defaults out, and one that says nothing shows them", () => {
  assert.equal(effectiveFeeShares({}), "creator:10000");
  assert.equal(effectiveFeeShares({ pumpfunFeeShares: "none" }), "none");
  assert.equal(feeShareLabel({ pumpfunFeeShares: "none" }), "None");
  assert.equal(feeShareLabel({}), "Creator 100%");
});

const IDEA = "/idea pumpfun\nName: Example Cat\nSymbol: $ecat\nDescription: A coin about an example cat.";
test("a pasted idea says which line it can't read", () => {
  assert.equal(parseIdea(IDEA).symbol, "ecat");
  assert.throws(() => parseIdea(`${IDEA}\nWebiste: https://example.com`), /Webiste/);
  assert.throws(() => parseIdea("/idea pumpfun\nName: Example Cat\nhello there"), /hello there/);
  assert.throws(() => parseIdea(`${IDEA}\nDevBuySol: 0x10`), /DevBuySol/);
  assert.throws(() => parseIdea(`${IDEA}\nDevBuyEth: 0.01`), /only for Robinhood/);
  assert.throws(() => parseIdea(`${IDEA.replace("pumpfun", "bonk")}\nCashback: on`), /only for Pump\.fun/);
});

test("cashback has ended: asking for it is refused, and a coin saved with it says it launches without", () => {
  assert.throws(() => parseIdea(`${IDEA}\nCashback: on`), /no longer accepts new cashback coins/);
  assert.equal(parseIdea(`${IDEA}\nCashback: off`).name, "Example Cat");
  const saved = { launchpad: "pumpfun", pumpfunCashback: true, status: "approved" } as const;
  assert.match(cashbackNote(saved)!, /launches without cashback/);
  assert.equal(cashbackNote({ ...saved, status: "launched" }), undefined);
  assert.equal(cashbackNote({ ...saved, pumpfunCashback: false }), undefined);
  assert.equal(cashbackNote({ ...saved, pumpfunCashback: undefined }), undefined);
});

test("a pasted description can run over several lines", () => {
  const idea = parseIdea(`${IDEA}\nIt has two lines, see https://example.com for more.\nWebsite: https://example.com`);
  assert.equal(idea.description, "A coin about an example cat. It has two lines, see https://example.com for more.");
  assert.equal(idea.website, "https://example.com");
});

function jpeg(...segments: number[][]): File {
  return new File([new Uint8Array([0xff, 0xd8, ...segments.flat(), ...new Array(16).fill(0)])], "x.jpg");
}
const SOF = [0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x00, 0x02, 0x00];
test("JPEG sizes are read past fill bytes and markers without a length", async () => {
  for (const file of [jpeg(SOF), jpeg([0xff, 0xff, 0xff], SOF.slice(1)), jpeg([0xff, 0x01], SOF), jpeg([0xff, 0xe0, 0, 4, 1, 2], SOF)]) {
    const { width, height } = await validateImageFile(file);
    assert.deepEqual([width, height], [512, 512]);
  }
  await assert.rejects(validateImageFile(jpeg([0xff, 0xda, 0, 4, 1, 2], SOF)), /dimensions/);
  await assert.rejects(validateImageFile(new File([new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17])], "x.jpg")), /dimensions/);
});

test("a launch with a failed check never goes ahead, and is only retried when nothing else is wrong", () => {
  const caught = (fill: (checks: InstanceType<typeof LaunchChecks>) => void): unknown => {
    const checks = new LaunchChecks();
    fill(checks);
    try {
      checks.finish("Launch preflight failed");
    } catch (error) {
      return error;
    }
    return undefined;
  };
  assert.equal(caught(() => undefined), undefined);
  const unreadable = caught((checks) => checks.couldNotCheck("the balance", new Error("invalid answer")));
  assert.match(String(unreadable), /couldn't check the balance/);
  assert.equal(isRetryableLaunchJobError(unreadable), true);
  const both = caught((checks) => {
    checks.couldNotCheck("the balance", new Error("timeout"));
    checks.problem("no image");
  });
  assert.equal(isRetryableLaunchJobError(both), false);
});

test("amounts that contain an HTTP status aren't taken for one", () => {
  assert.equal(isRetryableLaunchJobError(new Error("wallet has 0.500000 SOL")), false);
  assert.equal(isRetryableLaunchJobError(new Error("costs 1.502 or 500.5 SOL")), false);
  assert.equal(isRetryableLaunchJobError(new Error("RPC said: 503 Service Unavailable")), true);
  assert.equal(isRetryableLaunchJobError(new Error("Request failed with status 429.")), true);
  assert.equal(isRetryableLaunchJobError(new LaunchSentError("https://solscan.io/tx/x")), false);
});

test("an older rejected Dex paid order isn't taken for the new one", () => {
  const since = new Date(10_000);
  const old = { type: "tokenProfile", status: "rejected", paymentTimestamp: 1_000 };
  assert.equal(profileOrderStatus([old]), "rejected");
  assert.equal(profileOrderStatus([old], since), undefined);
  assert.equal(profileOrderStatus([old, { type: "tokenProfile", status: "processing", paymentTimestamp: 11_000 }], since), "processing");
  assert.equal(profileOrderStatus([{ type: "tokenProfile", status: "rejected", paymentTimestamp: 11_000 }], since), "rejected");
  assert.equal(profileOrderStatus([{ ...old, status: "approved" }], since), "approved", "the token has a profile, whoever paid");
});

test("each chain's transactions link to its own explorer", () => {
  assert.match(explorerTxUrl("pumpfun", "s"), /^https:\/\/solscan\.io\/tx\/s$/);
  assert.match(explorerTxUrl("robinhood", "0x1"), /blockscout/);
  assert.match(explorerTxUrl("elysium", "0x1"), /elysium/);
});

test("pool mints are read whether or not they're encrypted", () => {
  const secret = "3".repeat(88);
  assert.equal(readPoolMintSecret(secret), secret);
  assert.notEqual(encryptMintSecret(secret), secret);
  assert.equal(readPoolMintSecret(encryptMintSecret(secret)), secret);
});
