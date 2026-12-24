/**
 * Everything that came from somewhere else (a certificate, a registry, a
 * package manifest, a workflow file, the store on disk) is a string somebody
 * else chose. These are the functions it goes through before a terminal, a
 * model or an issue sees it.
 */

// C0 and C1 controls (which include ESC, the start of every terminal escape
// sequence), DEL, bidirectional overrides and isolates, zero-width characters,
// line and paragraph separators, and the byte order mark.
// eslint-disable-next-line no-control-regex -- control characters are the point
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** One line of plain text: no control characters, collapsed whitespace, a length cap. */
export function clean(value: unknown, max = 200): string {
  const text = (typeof value === "string" ? value : "").replace(/[\t\r\n]+/g, " ").replace(UNSAFE, "").replace(/ {2,}/g, " ").trim();
  // Cut on code points, not UTF-16 units, so a cap cannot leave half a surrogate pair.
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : text;
}

/** Text for a GitHub issue body: cleaned, then nothing in it is markup or a mention. */
export function markdownText(value: unknown, max = 200): string {
  return clean(value, max)
    .replace(/[\\`*_{}[\]()#+!|<>~&]/g, (c) => `\\${c}`)
    // A zero-width joiner would be stripped by clean(); an escaped @ still notifies. Break the mention instead.
    .replace(/@/g, "@\u2060");
}

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/, "a GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}\b/, "a GitHub token"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/, "an API key"],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/, "an API key"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key id"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/, "a Slack token"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, "a JSON Web Token"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "a Google API key"],
];

/**
 * Says what kind of secret a string looks like, or null. This is a seat belt,
 * not a scanner: it knows a handful of well-known formats and one generic
 * shape (a long run of mixed letters and digits with no spaces).
 */
export function looksLikeSecret(value: string): string | null {
  for (const [pattern, what] of SECRET_PATTERNS) if (pattern.test(value)) return what;
  for (const run of value.match(/[A-Za-z0-9+/=_-]{32,}/g) ?? []) {
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((c) => c.test(run)).length;
    if (classes === 3 && new Set(run).size >= 16) return "a key or token";
  }
  return null;
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
