import { DEFAULT_CONSEQUENCE, DEFAULT_LEAD, MAX_CONSEQUENCE, MAX_LABEL, MAX_LEAD_DAYS, MAX_TARGET, UserError, parseDate, type Item, type Kind } from "../model.js";
import { NetError, type Net } from "../net.js";
import { recordCheck, type ItemStore, type NewItem } from "../store.js";
import { clean, looksLikeSecret } from "../text.js";
import { actions } from "./actions.js";
import { domain } from "./domain.js";
import { eol } from "./eol.js";
import { npm } from "./npm.js";
import { tls } from "./tls.js";
import { CheckFailure, type Checker } from "./types.js";

export { CheckFailure, type Checker, type CheckResult } from "./types.js";

/** Every checker there is. Adding one is adding it here. */
export const CHECKERS: Readonly<Record<Exclude<Kind, "manual">, Checker>> = { domain, tls, eol, npm, actions };

export interface Draft {
  kind: Kind;
  target: string;
  label?: string | undefined;
  /** YYYY-MM-DD. Required for a manual item and refused for any other. */
  expires?: string | undefined;
  leadDays?: number | undefined;
  consequence?: string | undefined;
}

const NO_SECRETS = "I keep the fact that something expires, never the thing itself. Describe it instead, for example \"Stripe API key (in 1Password)\".";

function refuseSecret(field: string, value: string): void {
  const what = looksLikeSecret(value);
  if (what) throw new UserError(`The ${field} looks like it contains ${what}. ${NO_SECRETS}`);
}

/**
 * Turns what a person, a config file or a model wrote into an item ready to
 * store. Every face adds items through this, so the rules are the same in all three.
 */
export function draftItem(draft: Draft, options: { cwd: string; local: boolean }): NewItem {
  const rawTarget = draft.target.trim();
  if (rawTarget.length === 0 || rawTarget.length > MAX_TARGET) {
    throw new UserError(`The target has to be between 1 and ${MAX_TARGET} characters.`);
  }
  refuseSecret("target", rawTarget);
  const label = draft.label === undefined ? undefined : clean(draft.label, MAX_LABEL);
  const consequence = draft.consequence === undefined ? undefined : clean(draft.consequence, MAX_CONSEQUENCE);
  if (label !== undefined) refuseSecret("label", label);
  if (consequence !== undefined) refuseSecret("description of what happens", consequence);
  const leadDays = draft.leadDays ?? DEFAULT_LEAD[draft.kind];
  if (!Number.isInteger(leadDays) || leadDays < 0 || leadDays > MAX_LEAD_DAYS) {
    throw new UserError(`The lead time has to be a whole number of days from 0 to ${MAX_LEAD_DAYS}.`);
  }

  if (draft.kind === "manual") {
    const name = clean(rawTarget, MAX_LABEL);
    const slug = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
    if (slug.length === 0) throw new UserError("A manual item needs a name with at least one letter or digit, for example \"Passport\".");
    if (draft.expires === undefined) {
      throw new UserError("A manual item needs the date it expires, as YYYY-MM-DD. Nothing can look it up, which is what makes it manual.");
    }
    return {
      id: `manual:${slug}`,
      kind: "manual",
      target: name,
      label: label && label.length > 0 ? label : name,
      expires: parseDate(draft.expires),
      leadDays,
      consequence: consequence && consequence.length > 0 ? consequence : DEFAULT_CONSEQUENCE.manual,
    };
  }

  const checker = CHECKERS[draft.kind];
  if (draft.expires !== undefined) {
    throw new UserError(`A ${draft.kind} item gets its date from a check, so it does not take one. Leave the date out, or make it a manual item.`);
  }
  const target = checker.normalise(rawTarget, options);
  return {
    id: `${draft.kind}:${target}`,
    kind: draft.kind,
    target,
    label: label && label.length > 0 ? label : checker.label(target),
    expires: null,
    leadDays,
    consequence: consequence && consequence.length > 0 ? consequence : DEFAULT_CONSEQUENCE[draft.kind],
  };
}

export interface CheckOptions {
  /** Only these ids. Default: every item that has a checker. */
  ids?: readonly string[] | undefined;
  /** Skip items verified more recently than this many minutes ago. */
  maxAgeMinutes?: number | undefined;
  /** How many checks run at once. Requests to one host are still spaced out by Net. */
  concurrency?: number;
  now?: () => Date;
  onResult?: (item: Item) => void;
}

export interface CheckRun {
  checked: Item[];
  /** Items that were fresh enough to leave alone. */
  skipped: Item[];
  /** Ids that were asked for and do not exist. */
  missing: string[];
}

/**
 * Runs the checker for each item and records what it found. The store is
 * locked only for the moment each result is written, never across a request.
 */
export async function runChecks(store: ItemStore, net: Net, options: CheckOptions = {}): Promise<CheckRun> {
  const now = options.now ?? (() => new Date());
  const all = await store.list();
  const wanted = options.ids && options.ids.length > 0 ? new Set(options.ids) : null;
  const missing = wanted ? [...wanted].filter((id) => !all.some((i) => i.id === id)) : [];
  const candidates = all.filter((i) => i.kind !== "manual" && (!wanted || wanted.has(i.id)));
  const maxAge = options.maxAgeMinutes === undefined ? null : options.maxAgeMinutes * 60_000;
  const fresh = (i: Item) => maxAge !== null && i.check?.ok === true && now().getTime() - Date.parse(i.check.at) < maxAge;
  const skipped = candidates.filter(fresh);
  const queue = candidates.filter((i) => !fresh(i));
  const checked: Item[] = [];

  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const at = now();
      let outcome: Parameters<typeof recordCheck>[2];
      try {
        const result = await CHECKERS[item.kind as Exclude<Kind, "manual">].check(item.target, { net, now: at });
        outcome = {
          expires: result.expires,
          record: { at: at.toISOString(), ok: true, summary: clean(result.summary, 600), problems: result.problems.map((p) => clean(p, 300)).slice(0, 20), error: null },
        };
      } catch (error) {
        // A failure the checker or the network layer expected is already a
        // sentence. Anything else is a bug: say so, and keep its details out of the store.
        const expected = error instanceof CheckFailure || error instanceof NetError;
        if (!expected) console.error(`use-by: unexpected error checking ${item.id}:`, error);
        const message = expected ? clean(error.message, 400) : "The checker failed in a way it should not have. That is a bug in use-by.";
        outcome = { record: { at: at.toISOString(), ok: false, summary: "", problems: [], error: message } };
      }
      const saved = await recordCheck(store, item.id, outcome);
      if (saved) {
        checked.push(saved);
        options.onResult?.(saved);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 4, queue.length) }, worker));
  return { checked, skipped, missing };
}
