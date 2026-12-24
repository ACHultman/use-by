import { UserError } from "../model.js";
import { NetError, jsonObject, normaliseHost, type Net } from "../net.js";
import { clean } from "../text.js";
import { CheckFailure, dateOnly, type Checker } from "./types.js";

const BOOTSTRAP = "https://data.iana.org/rdap/dns.json";
const WEEK_MS = 7 * 86_400_000;

/**
 * Registries that run RDAP but are not in IANA's bootstrap file. Each was
 * queried by hand on the date given and returned an expiration event.
 */
const UNLISTED: Readonly<Record<string, string>> = {
  // 2026-12-24: https://rdap.identitydigital.services/rdap/domain/github.io
  io: "https://rdap.identitydigital.services/rdap/",
};

/**
 * Finds the RDAP base URL for a name from IANA's bootstrap file (RFC 9224):
 * the entry with the longest matching suffix wins, and only an https URL is used.
 */
export function rdapBase(bootstrap: Record<string, unknown>, name: string): string | null {
  const services = Array.isArray(bootstrap.services) ? (bootstrap.services as unknown[]) : [];
  let best: { suffix: string; url: string } | null = null;
  for (const service of services) {
    if (!Array.isArray(service)) continue;
    const [suffixes, urls] = service as unknown[];
    if (!Array.isArray(suffixes) || !Array.isArray(urls)) continue;
    const url = urls.find((u): u is string => typeof u === "string" && u.startsWith("https://"));
    if (!url) continue;
    for (const raw of suffixes) {
      if (typeof raw !== "string") continue;
      const suffix = raw.toLowerCase();
      if ((name === suffix || name.endsWith(`.${suffix}`)) && (!best || suffix.length > best.suffix.length)) {
        best = { suffix, url: url.endsWith("/") ? url : `${url}/` };
      }
    }
  }
  return best?.url ?? null;
}

export interface RdapFinding {
  expires: string | null;
  registrar: string;
  status: string[];
}

/** Reads what matters out of an RDAP domain object (RFC 9083). Every field is somebody else's string. */
export function readRdap(body: Record<string, unknown>): RdapFinding {
  let expires: string | null = null;
  for (const event of Array.isArray(body.events) ? (body.events as unknown[]) : []) {
    if (typeof event !== "object" || event === null) continue;
    const { eventAction, eventDate } = event as Record<string, unknown>;
    if (typeof eventAction === "string" && eventAction.toLowerCase() === "expiration" && typeof eventDate === "string") {
      const time = Date.parse(eventDate);
      if (!Number.isNaN(time)) expires = new Date(time).toISOString();
    }
  }
  let registrar = "";
  for (const entity of Array.isArray(body.entities) ? (body.entities as unknown[]) : []) {
    if (typeof entity !== "object" || entity === null) continue;
    const { roles, vcardArray } = entity as Record<string, unknown>;
    if (!Array.isArray(roles) || !roles.includes("registrar") || !Array.isArray(vcardArray)) continue;
    const properties: unknown = vcardArray[1];
    for (const property of Array.isArray(properties) ? (properties as unknown[]) : []) {
      if (Array.isArray(property) && property[0] === "fn" && typeof property[3] === "string") registrar = clean(property[3], 80);
    }
  }
  const status = (Array.isArray(body.status) ? (body.status as unknown[]) : [])
    .filter((s): s is string => typeof s === "string")
    .map((s) => clean(s, 40).toLowerCase())
    .slice(0, 12);
  return { expires, registrar, status };
}

async function baseFor(net: Net, name: string): Promise<string> {
  const bootstrap = jsonObject(await net.get(BOOTSTRAP, { maxBytes: 2_000_000, cacheTtlMs: WEEK_MS }));
  const tld = name.split(".").at(-1) ?? "";
  const base = rdapBase(bootstrap, name) ?? UNLISTED[tld];
  if (!base) {
    throw new CheckFailure(
      `The .${tld} registry publishes no RDAP service, so I cannot read this date. Track it as a manual item with the date from your registrar.`,
    );
  }
  return base;
}

/**
 * Domain registration expiry, from the registry's RDAP service.
 *
 * This is the registry's date. It is not whether auto-renew is on, or whether
 * the card behind it still works. Track that as a manual item.
 */
export const domain: Checker = {
  kind: "domain",
  targetHelp: "the registered domain, e.g. example.com (not www.example.com)",
  normalise(target) {
    let host: string;
    try {
      host = normaliseHost(target.trim().replace(/^https?:\/\//i, "").replace(/[/:].*$/, ""));
    } catch (error) {
      throw new UserError(error instanceof NetError ? error.message : String(error));
    }
    if (!host.includes(".") || /^[\d.]+$/.test(host) || host.includes(":")) {
      throw new UserError(`"${clean(target, 80)}" is not a domain name. Write the registered domain, for example example.com.`);
    }
    return host;
  },
  label: (target) => `Domain ${target}`,
  async check(target, { net }) {
    const base = await baseFor(net, target);
    // Given www.example.com, the registry knows example.com. Walk up, a few times at most.
    let name = target;
    for (let tries = 0; tries < 3; tries++) {
      const response = await net.get(`${base}domain/${encodeURIComponent(name)}`, { maxBytes: 512_000, accept: "application/rdap+json" });
      if (response.status === 404) {
        const parent = name.split(".").slice(1).join(".");
        if (parent.split(".").length >= 2) {
          name = parent;
          continue;
        }
        return {
          expires: null,
          summary: `The registry has no record of ${target}.`,
          problems: ["The registry has no such domain. It was never registered, or it lapsed and was deleted."],
        };
      }
      if (response.status === 429) throw new CheckFailure(`The registry for ${target} is rate limiting me. Try again later.`);
      if (response.status !== 200) throw new CheckFailure(`The registry for ${target} answered ${response.status}.`);
      const found = readRdap(jsonObject(response));
      if (found.expires === null) {
        throw new CheckFailure(
          `The registry for ${target} does not publish an expiry date over RDAP. Track it as a manual item with the date from your registrar.`,
        );
      }
      const problems = found.status
        .filter((s) => s.includes("redemption") || s.includes("pending delete"))
        .map((s) => `The registry lists the domain as "${s}".`);
      const asked = name === target ? "" : ` (asked about ${target})`;
      const registrar = found.registrar ? ` Registrar: "${found.registrar}".` : "";
      return { expires: found.expires, summary: `${name}${asked} is registered until ${dateOnly(found.expires)}.${registrar}`, problems };
    }
    throw new CheckFailure(`The registry has no record of ${target} or the names above it.`);
  },
};
