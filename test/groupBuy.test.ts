// The rules of a group first buy: prices against Pump.fun's own SDK, limits, order, who may have one, and the texts.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import BN from "bn.js";
import {
  amountsThatFit,
  coinFingerprint,
  formatShare,
  formatSolAmount,
  groupBuyRefusal,
  GROUP_BUY_AMOUNTS,
  launcherExtraSol,
  limitRefusal,
  mostCharged,
  ordinal,
  quoteInOrder,
  shareOf,
  sum,
  toLamports,
  walletNeeds,
  type OpeningPrice
} from "../src/groupBuy.js";

const pump = createRequire(import.meta.url)("@pump-fun/pump-sdk");
// Pump.fun's settings account as it was on mainnet on 2027-01-02.
const account = JSON.parse(fs.readFileSync(new URL("./fixtures/pump-global.json", import.meta.url), "utf8"));
const global = new pump.PumpSdk().decodeGlobal({ ...account, data: Buffer.from(account.data[0], "base64") });
const big = (value: BN) => BigInt(value.toString());
const opening: OpeningPrice = {
  virtualSol: big(global.initialVirtualSolReserves),
  virtualTokens: big(global.initialVirtualTokenReserves),
  sellableTokens: big(global.initialRealTokenReserves),
  supply: big(global.tokenTotalSupply),
  feeBps: big(global.feeBasisPoints) + big(global.creatorFeeBasisPoints)
};
const limits = { maxMembers: 8, memberPercent: 2, totalPercent: 10 };
const sol = toLamports;

test("the first order gets exactly what Pump.fun's SDK says", () => {
  for (const amount of [0.01, 0.05, 0.1, 0.25, 0.5, 1, 3, 200]) {
    const expected = pump.getBuyTokenAmountFromSolAmount({
      global,
      feeConfig: null,
      mintSupply: null,
      bondingCurve: null,
      amount: new BN(sol(amount).toString())
    });
    assert.equal(quoteInOrder(opening, [sol(amount)])[0], big(expected), `${amount} SOL`);
  }
});

test("each order after it gets what the SDK says for the curve the ones before it left", () => {
  const orders = [0.05, 0.5, 0.1, 0.25, 0.05].map(sol);
  const tokens = quoteInOrder(opening, orders);
  const curve = pump.newBondingCurve(global);
  // Without a creator the SDK leaves the creator's fee out; a launched coin always has one.
  curve.creator = Keypair.generate().publicKey;
  orders.forEach((lamports, index) => {
    const expected = pump.getBuyTokenAmountFromSolAmount({
      global,
      feeConfig: null,
      mintSupply: global.tokenTotalSupply,
      bondingCurve: curve,
      amount: new BN(lamports.toString())
    });
    assert.equal(tokens[index], big(expected), `order ${index + 1}`);
    const cost = expected.mul(curve.virtualQuoteReserves ?? curve.virtualSolReserves).div(curve.virtualTokenReserves.sub(expected)).addn(1);
    const key = curve.virtualQuoteReserves ? "virtualQuoteReserves" : "virtualSolReserves";
    curve[key] = curve[key].add(cost);
    curve.virtualTokenReserves = curve.virtualTokenReserves.sub(expected);
    curve.realTokenReserves = curve.realTokenReserves.sub(expected);
  });
  assert.ok(tokens[4] < tokens[0], "the same money buys less later");
});

test("no order costs more than was picked, fees included", () => {
  for (const orders of [[0.05, 0.05], [0.5, 0.5, 0.5], [0, 0.25]]) {
    const lamports = orders.map(sol);
    let { virtualSol, virtualTokens } = opening;
    quoteInOrder(opening, lamports).forEach((tokens, index) => {
      if (tokens === 0n) return;
      const cost = (tokens * virtualSol) / (virtualTokens - tokens) + 1n;
      const fees = (cost * opening.feeBps) / 10_000n + 2n;
      assert.ok(cost + fees <= lamports[index] + 2n, `order ${index + 1} costs ${cost + fees}`);
      virtualSol += cost;
      virtualTokens -= tokens;
    });
  }
});

test("one person can't pass the member limit", () => {
  assert.equal(limitRefusal(opening, limits, sol(0.05), [], sol(0.5)), undefined);
  assert.match(limitRefusal(opening, limits, sol(0.05), [], sol(0.6))!, /at most 2%/);
});

test("everyone together, the coin's own first buy included, can't pass the total", () => {
  const ahead = [0.5, 0.5, 0.5, 0.5, 0.5].map(sol);
  assert.equal(limitRefusal(opening, limits, 0n, ahead, sol(0.5)), undefined);
  assert.match(limitRefusal(opening, limits, sol(0.5), ahead, sol(0.5))!, /over 10%/);
  const all = quoteInOrder(opening, [sol(0.05), ...ahead, sol(0.25)]);
  assert.ok(shareOf(sum(all), opening) <= 10);
});

test("the ninth person finds no place, whatever the settings say", () => {
  const eight = Array.from({ length: 8 }, () => sol(0.05));
  assert.match(limitRefusal(opening, { ...limits, maxMembers: 50 }, 0n, eight, sol(0.05))!, /All 8 places/);
  assert.equal(limitRefusal(opening, limits, 0n, eight.slice(1), sol(0.05)), undefined);
});

test("only amounts that fit are offered", () => {
  assert.deepEqual(amountsThatFit(opening, limits, sol(0.05), []), GROUP_BUY_AMOUNTS);
  assert.deepEqual(amountsThatFit(opening, limits, sol(0.5), [0.5, 0.5, 0.5, 0.5, 0.4].map(sol)), [sol(0.05), sol(0.1)]);
  assert.deepEqual(amountsThatFit(opening, limits, sol(4), []), []);
});

test("what a wallet has to hold covers the price room and the accounts", () => {
  assert.equal(mostCharged(sol(0.1)), sol(0.103));
  assert.equal(walletNeeds(sol(0.1)), sol(0.108));
  assert.equal(launcherExtraSol(0, 0.00005), 0);
  assert.equal(launcherExtraSol(1, 0.00005), 0.000065);
  assert.equal(launcherExtraSol(8, 0.00005), 0.00011);
});

test("where a group first buy is possible", () => {
  const idea = { launchpad: "pumpfun" as const, status: "pending" as const, chatId: "-100" };
  const here = { chatId: "-100", inGroupChat: true };
  assert.equal(groupBuyRefusal(idea, here, true), undefined);
  for (const launchpad of ["bonk", "bags", "robinhood", "elysium"] as const) {
    assert.match(groupBuyRefusal({ ...idea, launchpad }, here, true)!, /Pump\.fun coins only/);
  }
  assert.match(groupBuyRefusal({ ...idea, status: "launched" }, here, true)!, /launched/);
  assert.match(groupBuyRefusal(idea, { chatId: "-200", inGroupChat: true }, true)!, /group the idea came from/);
  assert.match(groupBuyRefusal({ ...idea, chatId: "7" }, { chatId: "7", inGroupChat: false }, true)!, /group the idea came from/);
  assert.match(groupBuyRefusal({ ...idea, customCaPattern: "void" }, here, false)!, /isn't ready/);
  assert.equal(groupBuyRefusal({ ...idea, customCaPattern: "void" }, here, true), undefined);
});

test("any change to what people agreed to changes the fingerprint", () => {
  const idea = { name: "Void Cat", symbol: "VCAT", description: "A cat.", image: "telegram:a" };
  const settings = { firstBuySol: 0.05, feeShares: "none" };
  const before = coinFingerprint(idea, settings);
  assert.equal(coinFingerprint({ ...idea, website: undefined }, { ...settings }), before);
  const changed = [
    ...Object.entries({ name: "Void Dog", symbol: "VDOG", description: "A dog.", image: "telegram:b", website: "https://x.test", telegram: "t", twitter: "x", customCaPattern: "ab" }).map(
      ([key, value]) => coinFingerprint({ ...idea, [key]: value }, settings)
    ),
    coinFingerprint(idea, { ...settings, firstBuySol: 0.1 }),
    coinFingerprint(idea, { ...settings, feeShares: "creator:10000" })
  ];
  assert.equal(new Set([before, ...changed]).size, changed.length + 1);
});

test("amounts, shares and places read well", () => {
  assert.deepEqual([50_000_000n, 1_250_000_000n, 1_000_000_000n, 1n].map(formatSolAmount), ["0.05", "1.25", "1", "0.000000001"]);
  assert.deepEqual([4.2, 0.004, 0, 10, 1.005].map(formatShare), ["4.2%", "<0.01%", "0%", "10%", "1%"]);
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22].map(ordinal), ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd"]);
});
