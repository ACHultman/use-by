import type { Report } from "./model.js";
import { ISSUE_MARKER, renderIssue } from "./render.js";

/**
 * One issue, kept true. Opened when something enters its warning window,
 * edited in place while anything is due, closed when nothing is. The issue
 * is the only state the Action has; there is no server and no database.
 */

export interface Issue {
  number: number;
  title: string;
  body: string;
}

/** The five things the Action does to GitHub. A fake of this is what the tests drive. */
export interface IssueTracker {
  /** Open issues carrying the label, oldest first. Pull requests excluded. */
  open(label: string): Promise<Issue[]>;
  create(title: string, body: string, label: string): Promise<Issue>;
  update(number: number, title: string, body: string): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  close(number: number): Promise<void>;
}

export type Outcome =
  | { action: "opened" | "updated" | "unchanged" | "closed"; number: number }
  | { action: "none" };

export async function syncIssue(report: Report, tracker: IssueTracker, label: string): Promise<Outcome> {
  // Only an issue this tool wrote is this tool's to edit: the label and the marker both have to be there.
  const mine = (await tracker.open(label)).filter((issue) => issue.body.includes(ISSUE_MARKER));
  const [current, ...duplicates] = mine;
  if (report.due.length === 0) {
    for (const issue of mine) {
      await tracker.comment(issue.number, `As of ${report.now.slice(0, 10)} nothing is expired, broken or inside its warning window. Closing.`);
      await tracker.close(issue.number);
    }
    return current ? { action: "closed", number: current.number } : { action: "none" };
  }
  const { title, body } = renderIssue(report);
  // Two runs racing can each open one. The older one wins and the rest are closed.
  for (const extra of duplicates) {
    await tracker.comment(extra.number, `Duplicate of #${current?.number ?? 0}. Closing.`);
    await tracker.close(extra.number);
  }
  if (!current) return { action: "opened", number: (await tracker.create(title, body, label)).number };
  if (current.title === title && current.body === body) return { action: "unchanged", number: current.number };
  await tracker.update(current.number, title, body);
  return { action: "updated", number: current.number };
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The tracker over GitHub's REST API. The token is the workflow's own GITHUB_TOKEN with issues: write. */
export function githubTracker(options: { api: string; repository: string; token: string; fetch: Fetch }): IssueTracker {
  if (!/^[\w.-]+\/[\w.-]+$/.test(options.repository)) throw new Error(`"${options.repository}" is not owner/name.`);
  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const response = await options.fetch(`${options.api}/repos/${options.repository}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${options.token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "use-by",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const hint = response.status === 403 || response.status === 404 ? " The workflow needs `permissions: issues: write`." : "";
      throw new Error(`GitHub answered ${response.status} to ${method} ${path}.${hint}`);
    }
    return response.json();
  };
  const toIssue = (value: unknown): Issue => {
    const v = value as { number?: unknown; title?: unknown; body?: unknown };
    return { number: Number(v.number), title: typeof v.title === "string" ? v.title : "", body: typeof v.body === "string" ? v.body : "" };
  };
  return {
    async open(label) {
      const list = (await call("GET", `/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc&per_page=50`)) as unknown[];
      return list.filter((entry) => !(entry as { pull_request?: unknown }).pull_request).map(toIssue);
    },
    async create(title, body, label) {
      return toIssue(await call("POST", "/issues", { title, body, labels: [label] }));
    },
    async update(number, title, body) {
      await call("PATCH", `/issues/${number}`, { title, body });
    },
    async comment(number, body) {
      await call("POST", `/issues/${number}/comments`, { body });
    },
    async close(number) {
      await call("PATCH", `/issues/${number}`, { state: "closed", state_reason: "completed" });
    },
  };
}
