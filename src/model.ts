import { clean } from "./text.js";

/** What can be tracked. Every kind but "manual" has a checker that verifies it over the network. */
export const KINDS = ["domain", "tls", "eol", "npm", "actions", "manual"] as const;
export type Kind = (typeof KINDS)[number];

/** The last attempt to verify an item, whether or not it worked. */
export interface CheckRecord {
  /** ISO 8601 UTC. */
  at: string;
  ok: boolean;
  /** One line about what was found. Empty when the check failed. */
  summary: string;
  /** Things that are wrong now, whatever the date says: a certificate for the wrong host, a deprecated package. */
  problems: string[];
  /** Why the check could not be done. Null when it worked. */
  error: string | null;
}

export interface Item {
  /** `<kind>:<normalised target>`. Adding the same thing twice gives the same id. */
  id: string;
  kind: Kind;
  target: string;
  label: string;
  /** ISO 8601 UTC instant, or null when no date is known (yet, or at all). */
  expires: string | null;
  /** How many days before expiry the item starts counting as due. */
  leadDays: number;
  /** What happens if it lapses. */
  consequence: string;
  createdAt: string;
  check: CheckRecord | null;
  /** When a check last succeeded. Null for manual items and for items never verified. */
  verifiedAt: string | null;
}

export const DEFAULT_LEAD: Record<Kind, number> = { domain: 30, tls: 14, eol: 90, npm: 30, actions: 30, manual: 30 };

export const DEFAULT_CONSEQUENCE: Record<Kind, string> = {
  domain: "The domain stops resolving. The site and its email go down, and anyone can register the name.",
  tls: "Browsers and API clients refuse the connection.",
  eol: "No more security fixes for this version.",
  npm: "The package is unmaintained. Installs warn, and nothing gets fixed.",
  actions: "The step fails, or runs on a Node version the action was not written for.",
  manual: "Not recorded.",
};

export const MAX_LEAD_DAYS = 3650;
export const MAX_LABEL = 120;
export const MAX_CONSEQUENCE = 300;
export const MAX_TARGET = 300;
export const DAY_MS = 86_400_000;
/** A successful check older than this is shown as stale. */
export const STALE_AFTER_DAYS = 7;

/** An error whose message is a sentence for the person or model that caused it. */
export class UserError extends Error {
  override name = "UserError";
}

/**
 * A calendar date, YYYY-MM-DD, as the instant that day begins in UTC.
 * Dates are whole days in UTC everywhere in this tool; that is close enough
 * for a reminder and the same on every machine.
 */
export function parseDate(text: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (match) {
    const date = new Date(`${text.trim()}T00:00:00.000Z`);
    // Date accepts 2027-02-31 and quietly makes it March. Refuse it instead.
    if (!Number.isNaN(date.getTime()) && date.toISOString().startsWith(text.trim())) return date.toISOString();
  }
  throw new UserError(`"${clean(text, 40)}" is not a date. Write it as YYYY-MM-DD, for example 2027-03-31.`);
}

/** Whole days from now until an instant, rounded down. Negative once it has passed. */
export function daysUntil(expires: string, now: Date): number {
  return Math.floor((Date.parse(expires) - now.getTime()) / DAY_MS);
}

export type State = "expired" | "problem" | "due" | "ok" | "unknown";

export interface Status {
  state: State;
  /** Null when no date is known. */
  daysLeft: number | null;
  /** The last check failed, so what is shown is the last thing that was known. */
  checkFailed: boolean;
  /** Verified, but not recently. */
  stale: boolean;
}

/**
 * The one judgement the whole tool makes. `days` replaces the item's own lead
 * time when the question is "what expires in the next N days".
 */
export function statusOf(item: Item, now: Date, days?: number): Status {
  const daysLeft = item.expires === null ? null : daysUntil(item.expires, now);
  const window = days ?? item.leadDays;
  const checked = item.kind !== "manual";
  const checkFailed = checked && item.check !== null && !item.check.ok;
  const stale = checked && item.verifiedAt !== null && now.getTime() - Date.parse(item.verifiedAt) > STALE_AFTER_DAYS * DAY_MS;
  const problems = item.check?.ok ? item.check.problems.length : 0;
  let state: State;
  if (item.expires !== null && Date.parse(item.expires) <= now.getTime()) state = "expired";
  else if (problems > 0) state = "problem";
  else if (daysLeft !== null && daysLeft <= window) state = "due";
  else if (checked && item.verifiedAt === null) state = "unknown";
  else state = "ok";
  return { state, daysLeft, checkFailed, stale };
}

const RANK: Record<State, number> = { expired: 0, problem: 1, due: 2, unknown: 3, ok: 4 };

/** Soonest first. Things already wrong come before things about to be. */
export function bySoonest(now: Date, days?: number): (a: Item, b: Item) => number {
  return (a, b) => {
    const [sa, sb] = [statusOf(a, now, days), statusOf(b, now, days)];
    const urgent = (s: Status) => (s.state === "expired" || s.state === "problem" ? 0 : 1);
    if (urgent(sa) !== urgent(sb)) return urgent(sa) - urgent(sb);
    const [da, db] = [sa.daysLeft ?? Infinity, sb.daysLeft ?? Infinity];
    if (da !== db) return da - db;
    if (RANK[sa.state] !== RANK[sb.state]) return RANK[sa.state] - RANK[sb.state];
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
}

/** The shape every face shows: the CLI's --json, the MCP tools and the dashboard's API. */
export interface WireItem {
  id: string;
  kind: Kind;
  target: string;
  label: string;
  expires: string | null;
  days_left: number | null;
  state: State;
  lead_days: number;
  if_lapsed: string;
  problems: string[];
  summary: string;
  last_checked_at: string | null;
  last_verified_at: string | null;
  check_error: string | null;
  stale: boolean;
}

export function toWire(item: Item, now: Date, days?: number): WireItem {
  const status = statusOf(item, now, days);
  return {
    id: item.id,
    kind: item.kind,
    target: item.target,
    label: item.label,
    expires: item.expires,
    days_left: status.daysLeft,
    state: status.state,
    lead_days: item.leadDays,
    if_lapsed: item.consequence,
    problems: item.check?.ok ? item.check.problems : [],
    summary: item.check?.ok ? item.check.summary : "",
    last_checked_at: item.check?.at ?? null,
    last_verified_at: item.verifiedAt,
    check_error: item.check && !item.check.ok ? item.check.error : null,
    stale: status.stale,
  };
}

/** Is this item part of the answer to "what needs attention"? */
export const needsAttention = (state: State): boolean => state === "expired" || state === "problem" || state === "due";

export interface Report {
  now: string;
  /** The N in "the next N days", or null when each item's own lead time was used. */
  days: number | null;
  /** Expired, broken or inside the window. Soonest first. */
  due: WireItem[];
  /** Items whose last check failed or that were never verified. */
  unverified: WireItem[];
  total: number;
}

export function report(items: readonly Item[], now: Date, days?: number): Report {
  const sorted = [...items].sort(bySoonest(now, days));
  const wire = sorted.map((item) => toWire(item, now, days));
  return {
    now: now.toISOString(),
    days: days ?? null,
    due: wire.filter((w) => needsAttention(w.state)),
    unverified: wire.filter((w) => w.kind !== "manual" && (w.check_error !== null || w.last_verified_at === null)),
    total: items.length,
  };
}

/** 0: nothing due. 1: something is due, expired or broken. 3: nothing known to be due, but something could not be verified. */
export function exitCodeFor(r: Report): 0 | 1 | 3 {
  if (r.due.length > 0) return 1;
  if (r.unverified.length > 0) return 3;
  return 0;
}
