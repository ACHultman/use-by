import { describe, expect, it } from "vitest";

import { UserError, bySoonest, exitCodeFor, parseDate, report, statusOf, type Item } from "../src/model.js";
import { when } from "../src/render.js";

const now = new Date("2026-12-24T12:00:00Z");
const item = (over: Partial<Item>): Item => ({
  id: "manual:x",
  kind: "manual",
  target: "x",
  label: "x",
  expires: "2027-06-01T00:00:00.000Z",
  leadDays: 30,
  consequence: "",
  createdAt: now.toISOString(),
  check: null,
  verifiedAt: null,
  ...over,
});
const okCheck = (problems: string[] = [], at = now.toISOString()) => ({ at, ok: true, summary: "s", problems, error: null });

describe("dates", () => {
  it("reads a calendar date as the start of that day in UTC", () => {
    expect(parseDate("2027-03-31")).toBe("2027-03-31T00:00:00.000Z");
  });
  it.each(["2027-02-31", "2027-13-01", "31/03/2027", "tomorrow", "2027-3-1", ""])("refuses %j", (text) => {
    expect(() => parseDate(text)).toThrow(UserError);
  });
});

describe("the state of one item", () => {
  it("is ok outside its lead time and due inside it", () => {
    expect(statusOf(item({ expires: "2027-02-01T00:00:00.000Z" }), now)).toMatchObject({ state: "ok", daysLeft: 38 });
    expect(statusOf(item({ expires: "2027-01-20T00:00:00.000Z" }), now)).toMatchObject({ state: "due", daysLeft: 26 });
  });
  it("lets a question about N days replace the item's own lead time", () => {
    expect(statusOf(item({ expires: "2027-02-01T00:00:00.000Z" }), now, 60).state).toBe("due");
    expect(statusOf(item({ expires: "2027-01-20T00:00:00.000Z" }), now, 7).state).toBe("ok");
  });
  it("is expired from the instant it passes", () => {
    expect(statusOf(item({ expires: "2026-12-24T11:59:59.000Z" }), now)).toMatchObject({ state: "expired", daysLeft: -1 });
    expect(statusOf(item({ expires: "2026-12-24T12:00:01.000Z" }), now)).toMatchObject({ state: "due", daysLeft: 0 });
  });
  it("is a problem when the last good check found something wrong, whatever the date", () => {
    const broken = item({ kind: "tls", id: "tls:x:443", check: okCheck(["wrong host"]), verifiedAt: now.toISOString() });
    expect(statusOf(broken, now).state).toBe("problem");
  });
  it("is unknown until a check has succeeded once, and never for a manual item", () => {
    expect(statusOf(item({ kind: "domain", id: "domain:x.com", expires: null }), now).state).toBe("unknown");
    expect(statusOf(item({}), now).state).toBe("ok");
  });
  it("keeps the last known date when a later check fails, and says the check failed", () => {
    const flaky = item({
      kind: "tls",
      id: "tls:x:443",
      expires: "2027-01-01T00:00:00.000Z",
      verifiedAt: "2026-12-01T00:00:00.000Z",
      check: { at: now.toISOString(), ok: false, summary: "", problems: [], error: "timed out" },
    });
    expect(statusOf(flaky, now)).toMatchObject({ state: "due", daysLeft: 7, checkFailed: true, stale: true });
  });
});

describe("the report", () => {
  const items = [
    item({ id: "manual:far", expires: "2028-01-01T00:00:00.000Z" }),
    item({ id: "manual:soon", expires: "2027-01-02T00:00:00.000Z" }),
    item({ id: "manual:gone", expires: "2026-11-01T00:00:00.000Z" }),
    item({ id: "npm:bad", kind: "npm", expires: null, check: okCheck(["deprecated"]), verifiedAt: now.toISOString() }),
    item({ id: "domain:never.com", kind: "domain", expires: null }),
    item({ id: "manual:sooner", expires: "2026-12-30T00:00:00.000Z" }),
  ];

  it("puts what is already wrong first, then the soonest", () => {
    expect([...items].sort(bySoonest(now)).map((i) => i.id)).toEqual(["manual:gone", "npm:bad", "manual:sooner", "manual:soon", "manual:far", "domain:never.com"]);
  });
  it("answers with what is due, and separately what it could not verify", () => {
    const r = report(items, now);
    expect(r.due.map((i) => i.id)).toEqual(["manual:gone", "npm:bad", "manual:sooner", "manual:soon"]);
    expect(r.unverified.map((i) => i.id)).toEqual(["domain:never.com"]);
    expect(r).toMatchObject({ total: 6, days: null });
  });
  it("maps to exit codes a cron job can act on", () => {
    expect(exitCodeFor(report(items, now))).toBe(1);
    expect(exitCodeFor(report(items.slice(0, 1), now))).toBe(0);
    expect(exitCodeFor(report([items[0], items[4]].filter((i) => i !== undefined), now))).toBe(3);
    expect(exitCodeFor(report([], now))).toBe(0);
  });
});

describe("saying when", () => {
  it.each([[0, "today"], [1, "tomorrow"], [9, "in 9 days"], [-1, "expired today"], [-2, "expired 1 day ago"], [-42, "expired 41 days ago"], [null, "no date"]] as const)("%s is %s", (days, text) => {
    expect(when(days)).toBe(text);
  });
});
