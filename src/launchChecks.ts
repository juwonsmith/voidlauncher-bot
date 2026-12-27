// Collects what's wrong with a launch before anything is spent, so people see every problem at once.
import { LaunchRetryError, NonRetryableLaunchError } from "./launchErrors.js";

export class LaunchChecks {
  private readonly problems: string[] = [];
  private readonly unreadable: string[] = [];

  /** Something that stops this launch until someone changes it. */
  problem(text: string): void {
    this.problems.push(text);
  }

  /** Something the bot couldn't check. The launch doesn't go ahead without it, but trying again soon may work. */
  couldNotCheck(what: string, error: unknown): void {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    this.unreadable.push(`couldn't check ${what} (${reason})`);
  }

  /** Throws if the launch can't go ahead. It's only worth retrying when nothing but failed checks is in the way. */
  finish(title: string): void {
    const all = [...this.problems, ...this.unreadable];
    if (all.length === 0) return;
    const text = [`${title}:`, ...all].join("\n- ");
    throw this.problems.length > 0 ? new NonRetryableLaunchError(text) : new LaunchRetryError(text);
  }
}
