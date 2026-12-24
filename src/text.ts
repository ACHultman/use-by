/**
 * Everything that came from somewhere else (a certificate, a registry, a
 * package manifest, a workflow file, the store on disk) is a string somebody
 * else chose. These are the functions it goes through before a terminal, a
 * model or an issue sees it.
 */

// What nobody can see but something still reads:
// - C0 and C1 controls (which include ESC, the start of every terminal escape
//   sequence) and DEL;
// - every format character (\p{Cf}): bidirectional overrides and isolates,
//   zero-width characters, the soft hyphen, the byte order mark, and the
//   "tag" block U+E0000-E007F, which is invisible on a screen and plain
//   ASCII to a language model;
// - line and paragraph separators, variation selectors, and the fillers
//   that render as nothing.
// The u flag matters: without it the class cannot see past U+FFFF.
// eslint-disable-next-line no-control-regex, no-misleading-character-class -- control and combining characters are the point
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\p{Cf}\u2028\u2029\u115f\u1160\u3164\uffa0\ufe00-\ufe0f\ufff9-\ufffb\u{e0000}-\u{e0fff}]/gu;

/** One line of plain text: no control characters, collapsed whitespace, a length cap. */
export function clean(value: unknown, max = 200): string {
  const text = (typeof value === "string" ? value : "").replace(/[\t\r\n]+/g, " ").replace(UNSAFE, "").replace(/ {2,}/g, " ").trim();
  // Cut on code points, not UTF-16 units, so a cap cannot leave half a surrogate pair.
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : text;
}

/**
 * Text for a GitHub issue body: cleaned, then nothing in it is markup, a
 * mention, a link or a reference. GitHub links bare URLs, www. names, @names,
 * #123 and GH-123 without being asked, and a link to somebody else's issue
 * leaves a note on it. A word joiner (U+2060, invisible) in the right place
 * stops each of those; an escape alone does not.
 */
export function markdownText(value: unknown, max = 200): string {
  return clean(value, max)
    .replace(/[\\`*_{}[\]()#+!|<>~&]/g, (c) => `\\${c}`)
    .replace(/@/g, "@\u2060")
    .replace(/#/g, "#\u2060")
    .replace(/:\/\//g, ":\u2060//")
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}\u2060.`)
    .replace(/\bGH-/gi, (m) => `${m.slice(0, 2)}\u2060-`);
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
