// What a failed launch means for the money. Once a launch has gone out, losing contact with the network says nothing
// about whether it landed, so the bot must never answer that by launching again: it would create a second coin and
// spend the dev buy twice.

/** Don't try again automatically: trying again can't help, or it would spend again. */
export class LaunchStoppedError extends Error {}

/** Nothing was sent, but someone has to change something before this launch can work. */
export class NonRetryableLaunchError extends LaunchStoppedError {}

/** The launch went out and its outcome is unknown. People have to look before launching again. */
export class LaunchSentError extends LaunchStoppedError {
  constructor(
    /** Where to see whether it landed: the transaction, or the coin when there is no transaction id. */
    readonly explorerUrl: string,
    readonly mint?: string,
    detail?: string
  ) {
    super(
      "The launch was sent, but the bot couldn't confirm it. It may have launched, so check before launching again: " +
        `${explorerUrl}${mint ? ` CA: ${mint}` : ""}${detail ? ` (${detail})` : ""}`
    );
  }
}

/** Nothing was sent, and trying again soon may work, whatever the message says. */
export class LaunchRetryError extends Error {}

/** Whether a failed launch job may go back in the queue. Only for failures from before anything was sent. */
export function isRetryableLaunchJobError(error: unknown): boolean {
  if (error instanceof LaunchStoppedError) return false;
  if (error instanceof LaunchRetryError) return true;
  const message = error instanceof Error ? error.message : String(error);
  if (/submitted|signature|solscan|not confirmed|confirmed later|on-chain|already landed/i.test(message)) return false;
  if (/insufficient|needs more SOL|daily launch limit|MAX_DEV_BUY|missing|invalid|rejected|not found|expected approved/i.test(message)) {
    return false;
  }
  return isTransientNetworkError(error) || /fetch failed|timeout|ECONNRESET|(?<![\d.,])(429|500|502|503|504)(?![\d.,]*\d)/i.test(message);
}

/**
 * Runs a launch and records it if it fails. Recording can fail too, and that error must never replace the launch's own:
 * a database timeout reads as "try again", and would launch a second time after the first one was sent.
 */
export async function recordingFailure<T>(
  launch: () => Promise<T>,
  record: (error: unknown) => Promise<unknown>,
  onRecordError: (error: unknown) => void
): Promise<T> {
  try {
    return await launch();
  } catch (error) {
    try {
      await record(error);
    } catch (recordError) {
      onRecordError(recordError);
    }
    throw error;
  }
}

export function isTransientNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|aborted|ECONNRESET|ENOTFOUND|fetch failed|Connect Timeout/i.test(message);
}
