import { UserError } from "../model.js";
import { jsonObject } from "../net.js";
import { clean } from "../text.js";
import { CheckFailure, type Checker } from "./types.js";

function parse(target: string): { name: string; version: string | null } {
  const text = target.trim();
  const at = text.lastIndexOf("@");
  const [name, version] = at > 0 ? [text.slice(0, at), text.slice(at + 1)] : [text, null];
  // npm's own rules for a new package name: lower case, URL-safe, at most 214 characters.
  const validName = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/.test(name) && name.length <= 214;
  const validVersion = version === null || /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(version);
  if (!validName || !validVersion) {
    throw new UserError(`"${clean(target, 80)}" is not a package. Write name or name@version, for example request or left-pad@1.3.0.`);
  }
  return { name, version };
}

/**
 * Whether a package version is marked deprecated on the npm registry.
 *
 * A deprecation has no date: it is true from the moment the maintainer sets
 * it. So this checker never produces an expiry, only a problem. It reads one
 * version (the one named, or whatever "latest" points at), not your lockfile.
 */
export const npm: Checker = {
  kind: "npm",
  targetHelp: "package or package@version, e.g. request or left-pad@1.3.0",
  normalise(target) {
    const { name, version } = parse(target);
    return version === null ? name : `${name}@${version}`;
  },
  label: (target) => `npm package ${target}`,
  async check(target, { net }) {
    const { name, version } = parse(target);
    const path = `${name.replace("/", "%2f")}/${encodeURIComponent(version ?? "latest")}`;
    const response = await net.get(`https://registry.npmjs.org/${path}`, { maxBytes: 4_000_000 });
    if (response.status === 404) {
      return {
        expires: null,
        summary: `The registry has no ${target}.`,
        problems: ["The registry has no such package or version. It was never published, or it was unpublished."],
      };
    }
    if (response.status !== 200) throw new CheckFailure(`The npm registry answered ${response.status} for ${target}.`);
    const manifest = jsonObject(response);
    const resolved = clean(manifest.version, 40);
    const what = `${name}@${resolved || (version ?? "latest")}`;
    if (typeof manifest.deprecated === "string" && manifest.deprecated.trim() !== "") {
      // The message is whatever the maintainer typed. It is quoted, cleaned and cut short.
      return {
        expires: null,
        summary: `${what} is deprecated.`,
        problems: [`Deprecated by its maintainer, who says: "${clean(manifest.deprecated, 160)}"`],
      };
    }
    return { expires: null, summary: `${what} is not deprecated.`, problems: [] };
  },
};
