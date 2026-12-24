import { readFile, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { DAY_MS, UserError, parseDate } from "../model.js";
import { NetError } from "../net.js";
import { clean, plural } from "../text.js";
import { ACTION_RUNTIMES, REVIEWED, RUNNER_RETIRED, RUNTIME_REMOVED, SHUT_OFF } from "./actions-table.js";
import { CheckFailure, type Checker } from "./types.js";

const MAX_FILES = 40;
const MAX_FILE_BYTES = 256_000;
const REMOTE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export interface Finding {
  file: string;
  line: number;
  /** A sentence, without the file and line. */
  what: string;
  /** YYYY-MM-DD: when it stopped working, or will. */
  date: string;
  source: string;
}

export interface Scan {
  findings: Finding[];
  /** How many `uses:` lines named an action at all. */
  references: number;
  /** Pinned to a commit with no version comment, so there is nothing to judge. */
  unjudged: number;
}

/** The major version in "v4", "v4.1.2" or "4". Null for a branch name or a bare commit. */
function majorOf(ref: string): number | null {
  const match = /^v?(\d{1,4})(?:\.\d+){0,2}$/.exec(ref);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/**
 * Reads one workflow file line by line. It is not a YAML parser: it looks for
 * `uses: owner/name@ref` and for retired runner labels on lines that are not
 * comments. A workflow assembled from expressions or anchors can hide from it.
 */
const MAX_LINE = 2000;

export function scanWorkflow(file: string, text: string): Scan {
  const scan: Scan = { findings: [], references: 0, unjudged: 0 };
  const lines = text.split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    // No line of a workflow that matters here is this long, and a very long
    // line is how a hostile file would try to keep a pattern busy.
    if (raw.length > MAX_LINE) continue;
    const line = raw.replace(/^\s*-\s*/, "").trim();
    if (line.startsWith("#")) continue;
    const at = { file, line: index + 1 };

    const uses = /^["']?uses["']?\s*:\s*["']?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/[^@\s"']*)?@([^\s"'#]+)["']?\s*(?:#\s*(\S+))?/.exec(line);
    if (uses?.[1] !== undefined && uses[2] !== undefined) {
      scan.references++;
      const action = uses[1].toLowerCase();
      const ref = uses[2];
      // A commit pin is judged by the version in the comment after it, the way pinning tools write it.
      const isCommit = /^[0-9a-f]{40}$/i.test(ref);
      const major = majorOf(isCommit ? (uses[3] ?? "") : ref);
      const shown = `${action}@${isCommit ? `${ref.slice(0, 7)} (${clean(uses[3] ?? "no version", 20)})` : clean(ref, 30)}`;
      if (major === null) {
        if (isCommit) scan.unjudged++;
        continue;
      }
      const off = SHUT_OFF.find(([name, upTo]) => name === action && major <= upTo);
      const runtime = ACTION_RUNTIMES.find(([name, from, to]) => name === action && major >= from && major <= to)?.[3];
      if (off) {
        scan.findings.push({ ...at, what: `${shown} was switched off by GitHub. The step fails.`, date: off[2], source: off[3] });
      } else if (runtime) {
        const removed = RUNTIME_REMOVED[runtime];
        scan.findings.push({
          ...at,
          what: `${shown} declares the ${runtime} runtime, which GitHub's runners no longer have.`,
          date: removed.date,
          source: removed.source,
        });
      }
      continue;
    }

    // Runner labels: after runs-on, and in the matrix lists that feed it.
    // Not a regular expression: /\s+#.*$/ is quadratic on a long run of spaces.
    const comment = line.search(/\s#/);
    const code = comment < 0 ? line : line.slice(0, comment);
    for (const [label, date, source] of RUNNER_RETIRED) {
      const pattern = new RegExp(`(^|[\\s\\[,"':])${label.replace(/[.]/g, "\\.")}(-arm|-large|-xlarge)?($|[\\s\\],"'])`);
      if (pattern.test(code)) scan.findings.push({ ...at, what: `The ${label} runner image`, date, source });
    }
  }
  return scan;
}

async function localFiles(dir: string): Promise<{ name: string; text: string }[]> {
  const workflows = join(dir, ".github", "workflows");
  let names: string[];
  try {
    names = (await readdir(workflows)).filter((n) => /\.ya?ml$/i.test(n)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new CheckFailure(`Could not read ${workflows}: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}.`);
  }
  const files: { name: string; text: string }[] = [];
  for (const name of names.slice(0, MAX_FILES)) {
    const path = join(workflows, name);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.size > MAX_FILE_BYTES) continue;
    files.push({ name, text: await readFile(path, "utf8") });
  }
  return files;
}

const isLocal = (target: string): boolean => !REMOTE.test(target);

/**
 * GitHub Actions workflows that use something GitHub has retired or is about
 * to: action versions built for a Node runtime the runners dropped, versions
 * that were switched off, and runner images past their date.
 *
 * It knows the common actions/* actions and the hosted runner images, from a
 * table in actions-table.ts with a source for every row. It does not know
 * third-party actions. A public repository is read without a token, which
 * GitHub limits to 60 requests an hour for each address.
 */
export const actions: Checker = {
  kind: "actions",
  targetHelp: "a public GitHub repository as owner/name, or a path to a checkout (./ or /abs/path)",
  normalise(target, { cwd, local }) {
    const text = target.trim();
    const fromUrl = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(text)?.[1];
    const remote = fromUrl ?? text;
    if (REMOTE.test(remote) && !remote.split("/").some((part) => part === "." || part === "..")) return remote;
    if (!local) {
      throw new UserError(`"${clean(target, 80)}" is not owner/name. Over MCP this checker reads public GitHub repositories only, not paths on this machine.`);
    }
    const looksLikePath = text.startsWith(".") || text.startsWith("~") || isAbsolute(text);
    if (!looksLikePath || text.length === 0) {
      throw new UserError(`"${clean(target, 80)}" is neither owner/name nor a path. Write a path starting with ./ or /, or a GitHub repository like ACHultman/use-by.`);
    }
    return resolve(cwd, text);
  },
  label: (target) => (isLocal(target) ? `GitHub Actions in ${target}` : `GitHub Actions in ${target}`),
  async check(target, { net, now }) {
    let files: { name: string; text: string }[];
    if (isLocal(target)) files = await localFiles(target);
    else {
      const listing = await net.get(`https://api.github.com/repos/${target}/contents/.github/workflows`, {
        maxBytes: 1_000_000,
        accept: "application/vnd.github+json",
      });
      if (listing.status === 403 || listing.status === 429) {
        throw new CheckFailure("GitHub is rate limiting this address. Without a token it allows 60 requests an hour. Try again later.");
      }
      if (listing.status !== 200 && listing.status !== 404) throw new CheckFailure(`GitHub answered ${listing.status} for ${target}.`);
      let entries: unknown = [];
      if (listing.status === 200) {
        try {
          entries = JSON.parse(listing.body);
        } catch {
          throw new NetError("protocol", "GitHub answered with something that is not JSON.");
        }
      }
      const names = (Array.isArray(entries) ? (entries as unknown[]) : [])
        .map((e) => (typeof e === "object" && e !== null ? (e as Record<string, unknown>) : {}))
        .filter((e) => e.type === "file" && typeof e.name === "string" && /^[A-Za-z0-9._-]{1,100}\.ya?ml$/i.test(e.name))
        .map((e) => e.name as string)
        .slice(0, MAX_FILES);
      files = [];
      for (const name of names) {
        // The address is built here from a checked name. The download_url in the listing is not used.
        const raw = await net.get(`https://raw.githubusercontent.com/${target}/HEAD/.github/workflows/${encodeURIComponent(name)}`, {
          maxBytes: MAX_FILE_BYTES,
          accept: "text/plain",
        });
        if (raw.status === 200) files.push({ name, text: raw.body });
      }
    }

    const total: Scan = { findings: [], references: 0, unjudged: 0 };
    for (const file of files) {
      const scan = scanWorkflow(clean(file.name, 60), file.text);
      total.findings.push(...scan.findings);
      total.references += scan.references;
      total.unjudged += scan.unjudged;
    }
    total.findings.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    const today = now.toISOString().slice(0, 10);
    const past = total.findings.filter((f) => f.date <= today);
    const future = total.findings.filter((f) => f.date > today);
    const where = (f: Finding) => `${f.file}:${f.line}`;
    const problems = past.slice(0, 12).map((f) => (f.what.endsWith(".") ? `${where(f)}: ${f.what} Since ${f.date}.` : `${where(f)}: ${f.what} was retired on ${f.date}.`));
    if (past.length > 12) problems.push(`And ${past.length - 12} more.`);

    let summary = `${plural(files.length, "workflow file")}, ${plural(total.references, "action reference")}.`;
    if (total.findings.length === 0) summary += " Nothing retired or scheduled to be.";
    for (const f of future.slice(0, 3)) summary += ` ${where(f)}: ${f.what.replace(/^The /, "the ")} retires on ${f.date}.`;
    if (total.unjudged > 0) summary += ` ${plural(total.unjudged, "reference")} pinned to a commit with no version comment, which I cannot judge.`;
    if (now.getTime() - Date.parse(REVIEWED) > 365 * DAY_MS) {
      summary += ` My table of retirements was last reviewed on ${REVIEWED} and will be missing newer ones.`;
    }
    const first = total.findings[0];
    return { expires: first ? parseDate(first.date) : null, summary, problems };
  },
};
