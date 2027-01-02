// Which wizard buttons work at which step, on its own. Run with `npm test`; test/e2e/commands.mjs presses them for real.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answersEndedCashback, withoutCashback, wizardButtonFitsStep, type DraftStep } from "../src/wizardSteps.js";

/** Every step, with the buttons its question carries (src/index.ts wizardQuestion), besides Cancel. */
const BUTTONS: Record<DraftStep, string[]> = {
  launchpad: ["launchpad:pumpfun", "launchpad:bonk", "launchpad:bags", "launchpad:robinhood", "launchpad:elysium"],
  name: [],
  symbol: [],
  description: [],
  website: ["skip:website"],
  telegram: ["skip:telegram", "group_tg"],
  twitter: ["skip:twitter"],
  image: [],
  devBuy: ["devbuy:0", "devbuy:0.01", "devbuy:0.5", "devbuy_custom"],
  feeShares: ["fees:none", "fees:creator", "fees_custom"],
  feeShareWallet: [],
  feeSharePercent: ["fees_percent:10", "fees_percent:50", "fees_percent_custom"],
  customCa: ["customca:start", "customca:end", "customca:none"],
  customCaText: [],
  pair: ["pair:HYPE", "pair:USDC", "pair_custom"],
  rewards: ["rewards:0", "rewards:100", "rewards:300"],
  preview: ["submit"]
};
const STEPS = Object.keys(BUTTONS) as DraftStep[];

describe("wizardButtonFitsStep", () => {
  for (const step of STEPS) {
    it(`at ${step}, takes only that question's buttons`, () => {
      for (const from of STEPS) {
        for (const button of BUTTONS[from]) assert.equal(wizardButtonFitsStep(button, step), from === step, `${button} at ${step}`);
      }
    });
  }

  it("refuses every fee-sharing button while the wallet is being asked for", () => {
    for (const button of BUTTONS.feeShares) assert.equal(wizardButtonFitsStep(button, "feeShareWallet"), false);
  });
  it("takes Cancel at every step", () => {
    for (const step of STEPS) assert.equal(wizardButtonFitsStep("cancel", step), true);
  });
  it("refuses Skip on a question that is required, and made-up buttons", () => {
    assert.equal(wizardButtonFitsStep("skip:image", "image"), false);
    assert.equal(wizardButtonFitsStep("skip:name", "name"), false);
    for (const step of STEPS) assert.equal(wizardButtonFitsStep("nonsense", step), false);
  });
});

describe("drafts saved before cashback ended", () => {
  it("move on from the cashback question, and forget the answer", () => {
    assert.deepEqual(withoutCashback({ step: "cashback", data: { name: "Cat" } }), { step: "feeShares", data: { name: "Cat" } });
    assert.deepEqual(withoutCashback({ step: "preview", data: { name: "Cat", pumpfunCashback: true } }), { step: "preview", data: { name: "Cat" } });
  });
  it("take a press on the old question's buttons, but only there", () => {
    assert.equal(answersEndedCashback("cashback:on", "feeShares"), true);
    assert.equal(answersEndedCashback("cashback:on", "preview"), false);
    assert.equal(answersEndedCashback("fees:none", "feeShares"), false);
  });
});
