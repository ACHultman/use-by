import { DAY_MS, type Report, type WireItem } from "./model.js";
import { clean, markdownText, plural } from "./text.js";

/**
 * What a person reads: the terminal report and the body of the GitHub issue.
 * Every string in an item is cleaned again here on the way out. The store is
 * a file anyone can edit, and a label is whatever somebody typed.
 */

const CODES = { red: 31, yellow: 33, green: 32, dim: 2, bold: 1 } as const;
type Paint = (style: keyof typeof CODES, text: string) => string;
const painter = (color: boolean): Paint => (style, text) => (color ? `\u001b[${CODES[style]}m${text}\u001b[0m` : text);

/** "in 9 days", "today", "41 days ago". */
export function when(daysLeft: number | null): string {
  if (daysLeft === null) return "no date";
  if (daysLeft === 0) return "today";
  if (daysLeft === 1) return "tomorrow";
  if (daysLeft > 1) return `in ${daysLeft} days`;
  // The day it expired counts as day 0 of being expired: -1 is "within the last day".
  return daysLeft === -1 ? "expired today" : `expired ${-daysLeft - 1 === 1 ? "1 day" : `${-daysLeft - 1} days`} ago`;
}

export function ago(iso: string | null, now: Date): string {
  if (iso === null) return "never";
  const ms = now.getTime() - Date.parse(iso);
  if (ms < 90_000) return "just now";
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} minutes ago`;
  if (ms < 2 * DAY_MS) return `${plural(Math.round(ms / 3_600_000), "hour")} ago`;
  return `${Math.round(ms / DAY_MS)} days ago`;
}

const date = (iso: string | null): string => (iso === null ? "          " : iso.slice(0, 10));

function tag(item: WireItem): { text: string; style: keyof typeof CODES } {
  switch (item.state) {
    case "expired":
      return { text: "EXPIRED", style: "red" };
    case "problem":
      return { text: "PROBLEM", style: "red" };
    case "due":
      return { text: "DUE", style: "yellow" };
    case "unknown":
      return { text: "UNKNOWN", style: "dim" };
    case "ok":
      return { text: "ok", style: "green" };
  }
}

function verified(item: WireItem, now: Date): string {
  if (item.kind === "manual") return "not machine-checked: the date is the one you gave";
  if (item.check_error !== null) {
    return `could not check ${ago(item.last_checked_at, now)}: ${clean(item.check_error, 400)}${item.last_verified_at ? ` Last verified ${ago(item.last_verified_at, now)}.` : ""}`;
  }
  if (item.last_verified_at === null) return "never checked. Run: use-by check";
  return `verified ${ago(item.last_verified_at, now)}${item.stale ? " (stale)" : ""}`;
}

function block(item: WireItem, now: Date, paint: Paint, detail: boolean): string[] {
  const t = tag(item);
  const head = `  ${paint(t.style, t.text.padEnd(8))} ${date(item.expires)}  ${when(item.days_left).padEnd(22)} ${paint("bold", clean(item.label, 120))}`;
  const lines = [head];
  const indent = "           ";
  if (detail) {
    for (const problem of item.problems) lines.push(`${indent}${paint("red", clean(problem, 300))}`);
    if (item.summary) lines.push(`${indent}${clean(item.summary, 600)}`);
    lines.push(`${indent}If it lapses: ${clean(item.if_lapsed, 300)}`);
  }
  lines.push(`${indent}${paint("dim", `${clean(item.id, 320)}, ${verified(item, now)}`)}`);
  return lines;
}

export function renderReport(report: Report, options: { color: boolean }): string {
  const paint = painter(options.color);
  const now = new Date(report.now);
  const out: string[] = [];
  const scope = report.days === null ? "inside its lead time" : `in the next ${plural(report.days, "day")}`;
  if (report.total === 0) {
    return "Nothing is tracked yet. Add something:\n  use-by add domain example.com\n  use-by add manual \"Passport\" --expires 2031-04-02 --lead 180\n";
  }
  if (report.due.length === 0) out.push(`Nothing expires ${scope}. ${plural(report.total, "item")} tracked.`);
  else {
    out.push(`${plural(report.due.length, "thing")} ${report.due.length === 1 ? "needs" : "need"} attention (expired, broken, or expiring ${scope}). ${plural(report.total, "item")} tracked.`, "");
    for (const item of report.due) out.push(...block(item, now, paint, true), "");
  }
  const silent = report.unverified.filter((u) => !report.due.some((d) => d.id === u.id));
  if (silent.length > 0) {
    out.push("", `Could not verify ${plural(silent.length, "item")}, so ${silent.length === 1 ? "its date is" : "their dates are"} unknown or old:`, "");
    for (const item of silent) out.push(...block(item, now, paint, false), "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

export function renderList(items: readonly WireItem[], nowIso: string, options: { color: boolean }): string {
  if (items.length === 0) return renderReport({ now: nowIso, days: null, due: [], unverified: [], total: 0 }, options);
  const paint = painter(options.color);
  const now = new Date(nowIso);
  return `${items.flatMap((item) => block(item, now, paint, false)).join("\n")}\n`;
}

// ---- the GitHub issue --------------------------------------------------------

export const ISSUE_MARKER = "<!-- use-by:report -->";

/** The issue's title and body for a report with something due. Everything from an item is escaped. */
export function renderIssue(report: Report): { title: string; body: string } {
  const now = new Date(report.now);
  const n = report.due.length;
  const title = `use-by: ${plural(n, "thing")} ${n === 1 ? "needs" : "need"} attention`;
  const rows = report.due.map((item) => {
    const detail = [...item.problems.map((p) => markdownText(p, 300)), item.summary ? markdownText(item.summary, 400) : ""].filter(Boolean).join("<br>");
    return `| ${item.state} | ${date(item.expires).trim() || "none"} | ${when(item.days_left)} | **${markdownText(item.label, 120)}**${detail ? `<br>${detail}` : ""} | ${markdownText(item.if_lapsed, 300)} | ${markdownText(verified(item, now), 300)} |`;
  });
  const silent = report.unverified.filter((u) => !report.due.some((d) => d.id === u.id));
  const body = [
    ISSUE_MARKER,
    `As of ${report.now.slice(0, 10)}, ${plural(n, "thing")} tracked in this repository ${n === 1 ? "is" : "are"} expired, broken or inside ${n === 1 ? "its" : "their"} warning window. Soonest first.`,
    "",
    "| State | Expires | When | What | If it lapses | Checked |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    ...(silent.length > 0
      ? ["", `Could not verify ${plural(silent.length, "item")}:`, "", ...silent.map((item) => `- **${markdownText(item.label, 120)}**: ${markdownText(verified(item, now), 500)}`)]
      : []),
    "",
    "This issue is kept up to date by [use-by](https://github.com/ACHultman/use-by). It is edited in place each run and closed when nothing is due.",
  ].join("\n");
  return { title, body };
}
