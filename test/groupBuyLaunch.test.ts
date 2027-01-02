// A launch with a group first buy, against a fake Solana and a fake Jito: what is built and signed, what is sent, and
// what the bot concludes from each way it can end. Above all: never a second launch while the first may have landed, and
// never a launch without the group.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { beforeEach, test } from "node:test";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import bs58 from "bs58";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/pump-global.json", import.meta.url), "utf8"));
// The settings module reads .env from the working directory, and the repo's .env is production.
process.chdir(os.tmpdir());
Object.assign(process.env, {
  TELEGRAM_BOT_TOKEN: "1:fake",
  ADMIN_TELEGRAM_IDS: "1",
  DATABASE_URL: "postgres://fake:fake@127.0.0.1:1/fake",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
  SOLANA_RPC_URL: "https://solana.fake",
  JITO_BLOCK_ENGINE_URL: "https://jito.fake/",
  LAUNCH_MAX_ATTEMPTS: "3",
  LAUNCH_RETRY_DELAY_MS: "1",
  LAUNCH_CONFIRM_ATTEMPTS: "5",
  LAUNCH_CONFIRM_DELAY_MS: "1"
});
const { feeAccountsOf, launchWithGroup, tokenAccountOf } = await import("../src/launchpads/groupBuyLaunch.js");
const { LaunchSentError, LaunchStoppedError, NonRetryableLaunchError, isRetryableLaunchJobError } = await import("../src/launchErrors.js");
const { mostCharged } = await import("../src/groupBuy.js");
type ReadyMember = Parameters<Parameters<typeof launchWithGroup>[0]["run"]["drop"]>[0];

const pump = createRequire(import.meta.url)("@pump-fun/pump-sdk");
const global = new pump.PumpSdk().decodeGlobal({ ...fixture, data: Buffer.from(fixture.data[0], "base64") });
const LAST_VALID = 1_000;
const feeAccounts = { feeRecipient: Keypair.generate().publicKey, buybackFeeRecipient: Keypair.generate().publicKey };

// ---------- The fake chain ----------
const chain = {
  /** signature -> how it ended */
  statuses: new Map<string, { confirmationStatus: string; err?: unknown }>(),
  accounts: new Set<string>(),
  height: LAST_VALID - 50,
  slot: 5_000,
  /** The slot the RPC answering getAccountInfo has reached. */
  readSlot: undefined as number | undefined,
  down: new Set<string>()
};
let bundles: Transaction[][];
let onBundle: (bundle: Transaction[], count: number) => { status?: number; body?: unknown; throws?: boolean } | void;
let onTest: (bundle: Transaction[]) => unknown;
const events: string[] = [];

const land = (bundle: Transaction[], only = bundle.length) => {
  bundle.slice(0, only).forEach((transaction) => chain.statuses.set(bs58.encode(transaction.signature!), { confirmationStatus: "confirmed" }));
};
const expire = () => void (chain.height = LAST_VALID + 1);
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

globalThis.fetch = (async (url: string, init: { body: string }) => {
  const { method, params } = JSON.parse(init.body);
  if (String(url).startsWith("https://jito.fake/api/v1/bundles")) {
    assert.equal(method, "sendBundle");
    const bundle = params[0].map((raw: string) => Transaction.from(Buffer.from(raw, "base64")));
    bundles.push(bundle);
    events.push("sent");
    const reply = onBundle(bundle, bundles.length);
    if (reply?.throws) throw new Error("fetch failed");
    return answer(reply?.body ?? { result: `bundle-${bundles.length}` }, reply?.status);
  }
  assert.equal(String(url), "https://solana.fake");
  if (chain.down.has(method)) throw new Error("fetch failed");
  if (method === "simulateBundle") {
    const bundle = params[0].encodedTransactions.map((raw: string) => Transaction.from(Buffer.from(raw, "base64")));
    return answer(onTest(bundle));
  }
  if (method === "getSignatureStatuses") return answer({ result: { value: params[0].map((signature: string) => chain.statuses.get(signature) ?? null) } });
  if (method === "getEpochInfo") return answer({ result: { absoluteSlot: chain.slot, blockHeight: chain.height } });
  if (method === "getAccountInfo") {
    const slot = chain.readSlot ?? chain.slot;
    if (slot < params[1].minContextSlot) return answer({ error: { code: -32016, message: "Minimum context slot has not been reached" } });
    return answer({ result: { context: { slot }, value: chain.accounts.has(params[0]) ? { lamports: 1 } : null } });
  }
  throw new Error(`unexpected ${method}`);
}) as unknown as typeof fetch;

// ---------- One launch ----------
function setUp(count: number) {
  const launcher = Keypair.generate();
  const mint = Keypair.generate();
  const members: ReadyMember[] = Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    name: `@m${index + 1}`,
    keypair: Keypair.generate(),
    lamports: 50_000_000n
  }));
  const saved: { mint: string; launchSignature: string; members: { id: number; tokens: bigint; signature: string }[] }[] = [];
  const lost: string[] = [];
  const dropped: { name: string; reason: string }[] = [];
  let line = members;
  let prepared = 0;
  const input: Parameters<typeof launchWithGroup>[0] = {
    label: "test",
    mint: mint.publicKey,
    launcher,
    firstBuyLamports: 50_000_000n,
    run: {
      dropped,
      ready: async () => line,
      drop: async (member, reason) => {
        line = line.filter((other) => other !== member);
        dropped.push({ name: member.name, reason });
      },
      save: async (sent) => {
        events.push("saved");
        saved.push(sent);
      },
      lost: async (signature) => void lost.push(signature)
    },
    prepare: async () => {
      prepared += 1;
      const latestBlockhash = { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: LAST_VALID };
      // Stands in for the create and first buy, which have their own tests.
      const transaction = new Transaction().add(SystemProgram.transfer({ fromPubkey: launcher.publicKey, toPubkey: mint.publicKey, lamports: 1 }));
      transaction.feePayer = launcher.publicKey;
      transaction.recentBlockhash = latestBlockhash.blockhash;
      transaction.sign(launcher);
      return { transaction, latestBlockhash, global, feeAccounts };
    }
  };
  return { input, launcher, mint, members, saved, lost, dropped, setLine: (next: ReadyMember[]) => void (line = next), prepared: () => prepared };
}

beforeEach(() => {
  chain.statuses.clear();
  chain.accounts.clear();
  chain.down.clear();
  Object.assign(chain, { height: LAST_VALID - 50, slot: 5_000, readSlot: undefined });
  bundles = [];
  events.length = 0;
  onBundle = (bundle) => land(bundle);
  onTest = () => ({ result: { value: { summary: "succeeded", transactionResults: [] } } });
});

for (let count = 1; count <= 8; count += 1) {
  test(`${count} member${count === 1 ? "" : "s"}: one bundle, in order, each buy paid and signed by its own wallet`, async () => {
    const { input, launcher, mint, members, saved } = setUp(count);
    const result = await launchWithGroup(input);

    assert.equal(bundles.length, 1);
    const [launch, ...buys] = bundles[0];
    assert.equal(buys.length, Math.ceil(count / 2));
    assert.equal(bs58.encode(launch.signature!), result.launchSignature);
    const order: string[] = [];
    buys.forEach((transaction, index) => {
      assert.ok(transaction.serialize().length <= 1232);
      assert.ok(transaction.verifySignatures());
      assert.equal(transaction.recentBlockhash, launch.recentBlockhash);
      assert.ok(transaction.feePayer!.equals(launcher.publicKey));
      const tips = transaction.instructions.filter((instruction) => instruction.programId.equals(SystemProgram.programId));
      assert.equal(tips.length, index === buys.length - 1 ? 1 : 0, "the tip is in the last transaction only");
      if (tips[0]) {
        assert.ok(tips[0].keys[0].pubkey.equals(launcher.publicKey), "the launching wallet pays the tip");
        assert.equal(tips[0].data.readBigUInt64LE(4), 50_000n);
      }
      for (const buy of transaction.instructions.filter((instruction) => instruction.programId.equals(pump.PUMP_PROGRAM_ID))) {
        const user = buy.keys[6].pubkey;
        order.push(user.toBase58());
        assert.ok(buy.keys[6].isSigner);
        assert.ok(buy.keys[2].pubkey.equals(mint.publicKey));
        assert.deepEqual(feeAccountsOf(buy), feeAccounts, "Pump.fun's fees go where the launch sends them");
        assert.ok(buy.keys[5].pubkey.equals(tokenAccountOf(user, mint.publicKey)), "the tokens go to the member's own account");
        const member = members.find((one) => one.keypair.publicKey.equals(user))!;
        assert.equal(buy.data.readBigUInt64LE(8), saved[0].members.find((one) => one.id === member.id)!.tokens);
        assert.equal(buy.data.readBigUInt64LE(16), mostCharged(member.lamports), "never more than the price room");
      }
    });
    assert.deepEqual(order, members.map((member) => member.keypair.publicKey.toBase58()));
    assert.deepEqual(result.members.map(({ outcome }) => outcome), members.map(() => "bought"));
    assert.deepEqual(events, ["saved", "sent"], "what is sent is saved first");
  });
}

test("if saving fails, nothing is sent", async () => {
  const { input } = setUp(2);
  input.run.save = async () => {
    throw new Error("the database is down");
  };
  await assert.rejects(launchWithGroup(input), /database is down/);
  assert.equal(bundles.length, 0);
});

test("a bundle nobody picks up is tried again once it can't land any more, with a new blockhash", async () => {
  const { input, saved, lost } = setUp(3);
  onBundle = (bundle, count) => {
    if (count === 1) return expire();
    chain.height = LAST_VALID - 50;
    land(bundle);
  };
  const result = await launchWithGroup(input);
  assert.equal(saved.length, 2);
  assert.deepEqual(lost, [saved[0].launchSignature]);
  assert.notEqual(saved[0].launchSignature, saved[1].launchSignature);
  assert.equal(result.launchSignature, saved[1].launchSignature);
});

test("while it can still land, the same bundle is handed in again, never a new one", async () => {
  const { input, saved, prepared } = setUp(2);
  onBundle = (bundle, count) => (count === 3 ? land(bundle) : undefined);
  await launchWithGroup(input);
  assert.equal(saved.length, 1);
  assert.equal(prepared(), 1);
  assert.equal(new Set(bundles.map((bundle) => bs58.encode(bundle[0].signature!))).size, 1);
});

test("after the last try it stops, says nobody was charged, and never launches alone", async () => {
  const { input, lost } = setUp(2);
  onBundle = expire;
  const error = await launchWithGroup(input).catch((thrown) => thrown);
  assert.ok(error instanceof LaunchStoppedError && !(error instanceof LaunchSentError));
  assert.match(error.message, /nobody was charged/);
  assert.equal(isRetryableLaunchJobError(error), false);
  assert.equal(lost.length, 3);
  assert.ok(bundles.every((bundle) => bundle.length === 2));
});

test("expired but the RPC has gone quiet: unknown, and never sent again", async () => {
  const { input, lost, saved } = setUp(2);
  onBundle = () => {
    expire();
    chain.down.add("getAccountInfo");
  };
  const error = await launchWithGroup(input).catch((thrown) => thrown);
  assert.ok(error instanceof LaunchSentError);
  assert.match(error.message, /check before launching again/);
  assert.equal(saved.length, 1);
  assert.deepEqual(lost, []);
});

test("an RPC that is behind can't be used as proof that nothing launched", async () => {
  const { input, saved } = setUp(1);
  onBundle = () => {
    expire();
    chain.readSlot = chain.slot - 1;
  };
  assert.ok((await launchWithGroup(input).catch((thrown) => thrown)) instanceof LaunchSentError);
  assert.equal(saved.length, 1);
});

test("the coin exists though its signature can't be found: it launched", async () => {
  const { input, mint, members } = setUp(2);
  onBundle = () => {
    expire();
    chain.accounts.add(mint.publicKey.toBase58());
    chain.accounts.add(tokenAccountOf(members[0].keypair.publicKey, mint.publicKey).toBase58());
  };
  const result = await launchWithGroup(input);
  // The first one's token account could also come from a buy they made themselves, so that isn't claimed.
  assert.deepEqual(result.members.map(({ outcome }) => outcome), ["unknown", "failed"]);
});

test("a bundle that was split: each member's own result, and no second try", async () => {
  const { input, saved } = setUp(6);
  onBundle = (bundle) => {
    land(bundle, 2);
    chain.statuses.set(bs58.encode(bundle[2].signature!), { confirmationStatus: "confirmed", err: { InstructionError: [1, { Custom: 6002 }] } });
    expire();
  };
  const result = await launchWithGroup(input);
  assert.deepEqual(result.members.map(({ outcome }) => outcome), ["bought", "bought", "failed", "failed", "failed", "failed"]);
  assert.equal(saved.length, 1);
});

test("the launch landed and the RPC won't say about a member: unknown, not a guess", async () => {
  const { input } = setUp(4);
  onBundle = (bundle) => {
    land(bundle, 2);
    expire();
    chain.down.add("getAccountInfo");
  };
  const result = await launchWithGroup(input);
  assert.deepEqual(result.members.map(({ outcome }) => outcome), ["bought", "bought", "unknown", "unknown"]);
});

test("a result in a block that can still be dropped decides nothing", async () => {
  const { input, saved } = setUp(1);
  onBundle = (bundle, count) => {
    const signature = bs58.encode(bundle[0].signature!);
    if (count === 1) chain.statuses.set(signature, { confirmationStatus: "processed", err: { InstructionError: [0, "Custom"] } });
    else land(bundle);
  };
  assert.equal((await launchWithGroup(input)).members[0].outcome, "bought");
  assert.equal(saved.length, 1);
});

test("a launch that failed on-chain stops there", async () => {
  const { input, saved, lost } = setUp(2);
  onBundle = (bundle) => void chain.statuses.set(bs58.encode(bundle[0].signature!), { confirmationStatus: "confirmed", err: { InstructionError: [2, "Custom"] } });
  await assert.rejects(launchWithGroup(input), /failed on-chain, so nobody in the group bought/);
  assert.equal(saved.length, 1);
  assert.equal(lost.length, 1);
});

test("Jito refuses the bundle as invalid: nothing went in, so it's rebuilt at once", async () => {
  const { input, lost } = setUp(2);
  onBundle = (bundle, count) => (count === 1 ? { status: 400, body: { error: { message: "bundle is malformed" } } } : land(bundle));
  await launchWithGroup(input);
  assert.equal(lost.length, 1);
});

test("Jito is busy or the connection breaks: the bundle may be in, so only the chain decides", async () => {
  for (const reply of [{ status: 429, body: { error: { message: "rate limited" } } }, { throws: true }, { status: 400, body: { error: { message: "already processed transaction" } } }]) {
    bundles = [];
    chain.statuses.clear();
    const { input, saved } = setUp(2);
    onBundle = (bundle) => {
      land(bundle);
      return reply;
    };
    await launchWithGroup(input);
    assert.equal(saved.length, 1);
  }
});

test("a member whose buy doesn't pass the test run is left out, and the rest go ahead", async () => {
  const { input, members, dropped, saved } = setUp(5);
  const culprit = members[3].keypair.publicKey;
  onTest = (bundle) => {
    const transaction = bundle.findIndex((one) => one.signatures.some(({ publicKey }) => publicKey.equals(culprit)));
    if (transaction < 0) return { result: { value: { summary: "succeeded" } } };
    const instruction = bundle[transaction].instructions.findIndex((one) => one.programId.equals(pump.PUMP_PROGRAM_ID) && one.keys[6].pubkey.equals(culprit));
    const err = { InstructionError: [instruction, { Custom: 1 }] };
    return { result: { value: { summary: { failed: { error: err } }, transactionResults: [...bundle.slice(0, transaction).map(() => ({ err: null })), { err, logs: ["insufficient lamports"] }] } } };
  };
  const result = await launchWithGroup(input);
  assert.deepEqual(dropped.map(({ name }) => name), ["@m4"]);
  assert.deepEqual(result.members.map(({ name }) => name), ["@m1", "@m2", "@m3", "@m5"]);
  assert.equal(saved.length, 1);
});

test("a test run that fails for another reason stops the launch before anything is sent", async () => {
  const { input, dropped } = setUp(2);
  onTest = () => ({ result: { value: { summary: { failed: {} }, transactionResults: [{ err: { InstructionError: [3, "Custom"] } }] } } });
  await assert.rejects(launchWithGroup(input), NonRetryableLaunchError);
  assert.equal(bundles.length, 0);
  assert.equal(dropped.length, 0);
});

test("an RPC that can't test bundles doesn't stop the launch", async () => {
  onTest = () => ({ error: { code: -32601, message: "Method not found" } });
  assert.equal((await launchWithGroup(setUp(2).input)).members.length, 2);
});

test("nobody left: nothing is launched", async () => {
  const { input, setLine } = setUp(1);
  setLine([]);
  await assert.rejects(launchWithGroup(input), /nothing was launched/);
  assert.equal(bundles.length, 0);
});

test("someone who spent their SOL between two tries isn't in the second one", async () => {
  const { input, members, setLine } = setUp(3);
  onBundle = (bundle, count) => {
    if (count > 1) return land(bundle);
    expire();
    setLine(members.slice(1));
    setTimeout(() => void (chain.height = LAST_VALID - 50), 40).unref();
  };
  const result = await launchWithGroup(input);
  assert.deepEqual(result.members.map(({ name }) => name), ["@m2", "@m3"]);
});
