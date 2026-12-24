import type { Kind } from "../model.js";
import type { Net } from "../net.js";

/** What a successful check found. */
export interface CheckResult {
  /** ISO 8601 UTC, or null when the thing has no date (a package that is not deprecated, a release with no end announced). */
  expires: string | null;
  /** One line a person can read. Anything in it that came from the network has been cleaned. */
  summary: string;
  /** Things that are wrong now, whatever the date says. */
  problems: string[];
}

/**
 * A check that could not be done: the host did not answer, the registry has
 * no such service, the answer made no sense. The message is a sentence and
 * safe to show. It is not a finding about the thing being checked.
 */
export class CheckFailure extends Error {
  override name = "CheckFailure";
}

export interface CheckContext {
  net: Net;
  now: Date;
}

/**
 * The whole interface a checker implements. To add one: write this object,
 * add the kind to KINDS in model.ts, and register it in checkers/index.ts.
 *
 * A checker reads. It never needs a credential, never writes anywhere, and
 * reaches the network only through ctx.net.
 */
export interface Checker {
  readonly kind: Exclude<Kind, "manual">;
  /** One line for --help and the README: what the target looks like. */
  readonly targetHelp: string;
  /**
   * Validates a target and puts it in its one canonical spelling, which
   * becomes the item's id. Throws UserError with a sentence when it is not one.
   * `local` says whether a path on this machine is acceptable; over MCP it is not.
   */
  normalise(target: string, options: { cwd: string; local: boolean }): string;
  /** A label for when the user gave none. */
  label(target: string): string;
  check(target: string, ctx: CheckContext): Promise<CheckResult>;
}

export const dateOnly = (iso: string): string => iso.slice(0, 10);
