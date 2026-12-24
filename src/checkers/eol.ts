import { UserError, parseDate } from "../model.js";
import { jsonObject } from "../net.js";
import { clean } from "../text.js";
import { CheckFailure, type Checker } from "./types.js";

const HALF_DAY_MS = 12 * 3_600_000;

function parse(target: string): { product: string; cycle: string } {
  const match = /^([a-z0-9][a-z0-9.+-]{0,63})@([A-Za-z0-9][A-Za-z0-9._-]{0,31})$/.exec(target.trim().toLowerCase());
  if (!match?.[1] || !match[2]) {
    throw new UserError(`"${clean(target, 80)}" is not product@release. For example nodejs@22, python@3.11 or ubuntu@22.04, with names as endoflife.date spells them.`);
  }
  return { product: match[1], cycle: match[2] };
}

const dateOrNull = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  try {
    return parseDate(value);
  } catch {
    return null;
  }
};

/**
 * End of life for a release of a runtime, framework, OS or database, from
 * the endoflife.date API.
 *
 * The data is maintained by volunteers from vendors' announcements. A date
 * can move, which is the reason to check it again and not write it down once.
 */
export const eol: Checker = {
  kind: "eol",
  targetHelp: "product@release as endoflife.date names them, e.g. nodejs@22 or python@3.11",
  normalise(target) {
    const { product, cycle } = parse(target);
    return `${product}@${cycle}`;
  },
  label: (target) => `${target.replace("@", " ")} end of life`,
  async check(target, { net }) {
    const { product, cycle } = parse(target);
    const response = await net.get(`https://endoflife.date/api/v1/products/${encodeURIComponent(product)}`, {
      maxBytes: 2_000_000,
      cacheTtlMs: HALF_DAY_MS,
    });
    if (response.status === 404) {
      throw new CheckFailure(`endoflife.date has no product called "${product}". The names are in the address of its page there: nodejs, python, ubuntu.`);
    }
    if (response.status !== 200) throw new CheckFailure(`endoflife.date answered ${response.status} for ${product}.`);
    const result = jsonObject(response).result;
    const releases = typeof result === "object" && result !== null ? (result as Record<string, unknown>).releases : undefined;
    if (!Array.isArray(releases)) throw new CheckFailure(`endoflife.date's answer for ${product} has no list of releases.`);
    const all = (releases as unknown[]).filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null);
    const release = all.find((r) => typeof r.name === "string" && r.name.toLowerCase() === cycle);
    if (!release) {
      const known = all.slice(0, 8).map((r) => clean(r.name, 20)).filter(Boolean).join(", ");
      throw new CheckFailure(`endoflife.date lists no release "${cycle}" of ${product}. Recent ones: ${known}.`);
    }
    const name = clean(release.label ?? release.name, 40);
    const latest = typeof release.latest === "object" && release.latest !== null ? clean((release.latest as Record<string, unknown>).name, 30) : "";
    const expires = dateOrNull(release.eolFrom);
    const problems: string[] = [];
    let summary: string;
    if (expires !== null) summary = `${product} ${name} reaches end of life on ${expires.slice(0, 10)}.`;
    else if (release.isEol === true) {
      summary = `${product} ${name} is past end of life.`;
      problems.push("It is already past end of life. No date is published.");
    } else summary = `${product} ${name} has no end-of-life date announced.`;
    const activeEnds = dateOrNull(release.eoasFrom);
    if (activeEnds !== null && expires !== null) summary += ` Active support ends ${activeEnds.slice(0, 10)}.`;
    if (latest) summary += ` Latest is ${latest}.`;
    return { expires, summary, problems };
  },
};
