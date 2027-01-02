// The one-message launch. Whatever it can't read it has to refuse: a guess here launches the wrong coin, or spends the
// wrong amount.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import { test } from "node:test";

// The settings module reads .env from the working directory, and the repo's .env is production.
process.chdir(os.tmpdir());
Object.assign(process.env, {
  TELEGRAM_BOT_TOKEN: "1:fake",
  ADMIN_TELEGRAM_IDS: "1",
  DATABASE_URL: "postgres://fake:fake@127.0.0.1:1/fake",
  WALLET_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
  DEFAULT_DEV_BUY_SOL: "0.03",
  PUMPFUN_CASHBACK: "true"
});
const { isLaunchCaption, launchCommandKind, parseOneShot } = await import("../src/oneShot.js");
const { launchCardKeyboard, launchCardText } = await import("../src/launchCard.js");

const PICTURE = "telegram:pic";
const read = (text: string) => {
  const idea = parseOneShot(text, PICTURE);
  return Object.fromEntries(Object.entries(idea).filter(([, value]) => value !== undefined));
};

test("a name and a ticker are enough", () => {
  const expected = { launchpad: "pumpfun", name: "Void Cat", symbol: "VCAT", description: "Meet Void Cat ($VCAT).", image: PICTURE };
  for (const text of ["/launch Void Cat $VCAT", "/launch Void Cat $vcat", "/launch Void Cat VCAT", "/launch@VoidLauncherBot  pumpfun  Void Cat VCAT"]) {
    assert.deepEqual(read(text), expected, text);
  }
});

test("everything in one go", () => {
  assert.deepEqual(read("/launch bonk Void Cat $VCAT\nThe cat that jumped\ninto the void.\nx.com/voidcat t.me/voidcat\nhttps://voidcat.xyz\nbuy: 0.05"), {
    launchpad: "bonk",
    name: "Void Cat",
    symbol: "VCAT",
    description: "The cat that jumped into the void.",
    website: "https://voidcat.xyz",
    telegram: "https://t.me/voidcat",
    twitter: "https://x.com/voidcat",
    image: PICTURE,
    devBuySol: 0.05
  });
  assert.equal(read("/launch Void Cat $VCAT the cat that jumped https://voidcat.xyz").description, "the cat that jumped");
  assert.equal(read("/launch elysium Void Cat $VCAT\nPair: USDC\nHolderRewards: 3%").holderRewardBps, 300);
  assert.equal(read("/launch\nName: Bonk Cat\nTicker: $BCAT").name, "Bonk Cat", "a name that starts like a launchpad");
});

test("the first buy is read however it's written, in the launchpad's own coin", () => {
  for (const text of ["buy:0.05", "buy: 0.05", "BUY = 0.05 SOL", "buy 0.05", "buy .05 sol", "buy 0.05SOL"]) {
    assert.equal(read(`/launch Void Cat $VCAT ${text}`).devBuySol, 0.05, text);
    assert.equal(read(`/launch Void Cat $VCAT\n${text}`).devBuySol, 0.05, `${text}, on its own line`);
  }
  assert.equal(read("/launch Void Cat VCAT buy 0.05").symbol, "VCAT");
  assert.equal(read("/launch robinhood Void Cat $VCAT buy:0.01").devBuyEth, 0.01);
  assert.equal(read("/launch elysium Void Cat $VCAT buy:0").devBuyEth, 0);
  assert.equal(read("/launch Void Cat $VCAT buy:0.05 the cat that jumped").description, "the cat that jumped");
  assert.equal(read("/launch Void Cat $VCAT").devBuySol, undefined);
});

test("an amount it can't be sure of is refused, never dropped", () => {
  for (const text of ["buy:0x10", "buy:1,5", "buy:lots", "buy:-1", "buy:0", "buy:6", "buy: 0.05 ETH", "buy:0.05\nbuy:0.5", "buy:0.05\nDevBuySol: 0.5", "\nbuy = lots", "\nbuy: 5 dollars"]) {
    let idea: Record<string, unknown> | undefined;
    try {
      idea = read(`/launch Void Cat $VCAT ${text}`);
    } catch {
      continue;
    }
    assert.fail(`${JSON.stringify(text)} was read as ${JSON.stringify(idea)}`);
  }
});

test("a message that doesn't say which word is the ticker is refused", () => {
  for (const text of ["/launch Void Cat", "/launch VCAT", "/launch $VCAT", "/launch the cat that jumped", "/launch bonk BONK", "/launch Void Cat V-CAT", "/launch voidcat.xyz"]) {
    assert.throws(() => read(text), /ticker after the name/, text);
  }
  assert.throws(() => read("/launch Void Cat $VERYLONGTICKER"), /2-10/);
});

test("things given twice, misspelt or broken are named", () => {
  assert.throws(() => read("/launch Void Cat $VCAT x.com/a x.com/b"), /Twitter is in there twice/);
  assert.throws(() => read("/launch Void Cat $VCAT\nName: Other Cat"), /Name is in there twice/);
  assert.throws(() => read("/launch Void Cat $VCAT\nTicker: OTHER"), /Symbol is in there twice/);
  assert.throws(() => read("/launch Void Cat $VCAT\nWebiste: https://a.xyz"), /Webiste/);
  assert.throws(() => read("/launch Void Cat $VCAT\nImage: https://a.xyz/b.png"), /one picture/);
  assert.throws(() => read("/launch bonk Void Cat $VCAT\nCashback: on"), /only for Pump\.fun/);
  assert.throws(() => read("/launch Void Cat $VCAT\nCashback: on"), /no longer accepts new cashback coins/);
});

test("a picture link works in place of an upload", () => {
  const idea = parseOneShot("/launch Void Cat $VCAT https://a.xyz/cat.png https://a.xyz");
  assert.equal(idea.image, "https://a.xyz/cat.png");
  assert.equal(idea.website, "https://a.xyz");
  assert.equal(parseOneShot("/launch Void Cat $VCAT").image, undefined);
});

test("/launch 42 still means idea 42", () => {
  assert.deepEqual(launchCommandKind("/launch 42"), { proposalId: 42 });
  assert.deepEqual(launchCommandKind("/launch@VoidLauncherBot 42 "), { proposalId: 42 });
  assert.equal(launchCommandKind("/launch"), "usage");
  assert.equal(launchCommandKind("/launch@VoidLauncherBot\n"), "usage");
  assert.equal(launchCommandKind("/launch\nName: Void Cat"), "one-shot");
});

test("only captions that start with this bot's /launch count", () => {
  for (const caption of ["/launch Void Cat $VCAT", "/launch", "/LAUNCH@voidlauncherbot x", "/launch\nName: x"]) assert.equal(isLaunchCaption(caption, "VoidLauncherBot"), true, caption);
  for (const caption of [undefined, "", "look /launch", "/launchme 4", "/launchgroup 4", "/launch@OtherBot Void Cat $VCAT"]) assert.equal(isLaunchCaption(caption, "VoidLauncherBot"), false, caption);
});

test("the card shows what will really be spent, and only buttons that can work", () => {
  const proposal = { ...parseOneShot("/launch <b>Cat & Co $VCAT", PICTURE), id: 42, status: "pending" as const, createdBy: 7, createdAt: "" };
  const group = { inGroup: true, hasCreator: true };
  const data = (...args: Parameters<typeof launchCardKeyboard>) => launchCardKeyboard(...args).flat().map((button) => ("callback_data" in button ? button.callback_data : ""));
  const text = launchCardText(proposal, "ready", group);
  assert.match(text, /FIRST BUY {2}0\.03 SOL/, "the default buy is shown as an amount");
  assert.match(text, /&lt;b&gt;Cat &amp; Co/);
  assert.match(text, /no approval needed/);
  assert.deepEqual(data(proposal, "ready", group).filter((value) => /launch_me|launch_group|approve/.test(value)), ["launch_me:42", "approve:42"]);
  assert.ok(data({ ...proposal, status: "approved" }, "ready", group).includes("launch_group:42"));
  assert.ok(!data({ ...proposal, launchpad: "bonk" }, "ready", group).includes("launch_me:42"), "Bonk has no personal launches");
  assert.ok(!data(proposal, "ready", { ...group, hasCreator: false }).includes("launch_me:42"), "an anonymous admin has no wallet");
  assert.ok(!data(proposal, "ready", { ...group, inGroup: false }).some((value) => /approve|group/.test(value)));
  for (const stage of ["queued", "launching", "retrying", "unconfirmed", "rejected", "discarded"] as const) assert.deepEqual(data(proposal, stage, group), [], stage);

  const long = { ...proposal, name: "N".repeat(32), description: "d".repeat(500), website: "https://a.xyz", telegram: "https://t.me/a", twitter: "https://x.com/a" };
  const visible = launchCardText(long, "live", group, { launchpad: "pumpfun", dryRun: false, message: "", mint: "M".repeat(44) }).replace(/<[^>]+>/g, "").replace(/&\w+;/g, "&");
  assert.ok(visible.length <= 1024, `a caption holds 1024 characters, this is ${visible.length}`);
});
