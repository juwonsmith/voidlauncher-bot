// Telegram refuses messages over its rate limits (about 30 a second across all chats, about 20 a minute in one group)
// with a 429 that says how many seconds to wait. Telegraf passes that straight back as an error, so a busy bot would
// drop replies and launch results. This waits the time Telegram asks for and tries again.

export interface TelegramRetryOptions {
  /** Tries in all, the first one included. */
  attempts: number;
  /** A longer wait than this is passed back as the error rather than waited out. */
  maxWaitSeconds: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (waitSeconds: number, attempt: number) => void;
}

/** The seconds a Telegram 429 asks the bot to wait, or undefined for any other error. */
export function retryAfterSeconds(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { code, parameters, response } = error as {
    code?: number;
    parameters?: { retry_after?: number };
    response?: { error_code?: number; parameters?: { retry_after?: number } };
  };
  if ((code ?? response?.error_code) !== 429) return undefined;
  const seconds = parameters?.retry_after ?? response?.parameters?.retry_after;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds : 1;
}

export async function withTelegramRetry<T>(call: () => Promise<T>, options: TelegramRetryOptions): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      const seconds = retryAfterSeconds(error);
      if (seconds === undefined || attempt >= options.attempts || seconds > options.maxWaitSeconds) throw error;
      options.onRetry?.(seconds, attempt);
      // A little extra, so the retry doesn't land just before Telegram's window reopens.
      await sleep(seconds * 1000 + 250);
    }
  }
}
