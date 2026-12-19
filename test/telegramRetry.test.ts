// Waiting out Telegram's rate limits, on its own. Run with `npm test`; test/e2e/commands.mjs runs it through the bot.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { retryAfterSeconds, withTelegramRetry } from "../src/telegramRetry.js";

/** Shaped like Telegraf's TelegramError for a 429. */
const tooManyRequests = (retryAfter?: number) =>
  Object.assign(new Error("429: Too Many Requests"), {
    code: 429,
    response: { ok: false, error_code: 429, parameters: retryAfter === undefined ? undefined : { retry_after: retryAfter } },
    parameters: retryAfter === undefined ? undefined : { retry_after: retryAfter }
  });

function recorder() {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
}

describe("retryAfterSeconds", () => {
  it("reads the wait from a 429", () => assert.equal(retryAfterSeconds(tooManyRequests(7)), 7));
  it("reads it from the response when that's all there is", () =>
    assert.equal(retryAfterSeconds({ response: { error_code: 429, parameters: { retry_after: 3 } } }), 3));
  it("waits a second when a 429 doesn't say", () => assert.equal(retryAfterSeconds(tooManyRequests()), 1));
  it("ignores other errors", () => {
    assert.equal(retryAfterSeconds(Object.assign(new Error("400: Bad Request"), { code: 400 })), undefined);
    assert.equal(retryAfterSeconds(new Error("fetch failed")), undefined);
    assert.equal(retryAfterSeconds(undefined), undefined);
  });
});

describe("withTelegramRetry", () => {
  it("returns at once when Telegram takes the call", async () => {
    const { waits, sleep } = recorder();
    assert.equal(await withTelegramRetry(async () => "sent", { attempts: 3, maxWaitSeconds: 30, sleep }), "sent");
    assert.deepEqual(waits, []);
  });

  it("waits what Telegram asks, then sends again", async () => {
    const { waits, sleep } = recorder();
    let calls = 0;
    const result = await withTelegramRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw tooManyRequests(2);
        return "sent";
      },
      { attempts: 3, maxWaitSeconds: 30, sleep }
    );
    assert.equal(result, "sent");
    assert.equal(calls, 3);
    assert.deepEqual(waits, [2250, 2250]);
  });

  it("gives up after its attempts", async () => {
    const { sleep } = recorder();
    let calls = 0;
    await assert.rejects(
      withTelegramRetry(
        async () => {
          calls += 1;
          throw tooManyRequests(1);
        },
        { attempts: 3, maxWaitSeconds: 30, sleep }
      ),
      /429/
    );
    assert.equal(calls, 3);
  });

  it("doesn't sit out a wait longer than it allows", async () => {
    const { waits, sleep } = recorder();
    await assert.rejects(withTelegramRetry(async () => Promise.reject(tooManyRequests(120)), { attempts: 5, maxWaitSeconds: 60, sleep }), /429/);
    assert.deepEqual(waits, []);
  });

  it("never retries other errors: a message Telegram refused for its content would be refused again", async () => {
    const { sleep } = recorder();
    let calls = 0;
    await assert.rejects(
      withTelegramRetry(
        async () => {
          calls += 1;
          throw Object.assign(new Error("400: Bad Request: can't parse entities"), { code: 400 });
        },
        { attempts: 5, maxWaitSeconds: 60, sleep }
      ),
      /parse entities/
    );
    assert.equal(calls, 1);
  });
});
