import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { startDashboard, type Dashboard } from "../src/dashboard.js";
import { Net } from "../src/net.js";
import { FileStore } from "../src/store.js";

/**
 * The page itself, in Chromium, in the light and the dark colour scheme
 * (the two projects in playwright.config.ts). The store is a temp directory
 * seeded with one item in every state; the clock is fixed; and the network
 * layer is given a resolver that knows no names, so "Check now" runs for
 * real and reaches nothing.
 */
const NOW = new Date("2026-12-24T12:00:00Z");
const at = (iso: string) => ({ at: iso, ok: true, error: null });
const base = { leadDays: 30, createdAt: "2026-11-01T00:00:00.000Z", check: null, verifiedAt: null };
const SEED = [
  {
    ...base, id: "tls:shop.example.com:443", kind: "tls", target: "shop.example.com:443", label: "TLS certificate for shop.example.com",
    expires: "2026-12-20T23:59:59.000Z", leadDays: 14, consequence: "Browsers and API clients refuse the connection.",
    check: { ...at("2026-12-24T09:00:00.000Z"), summary: 'Issued by "R11", valid to 2026-12-20. 3 certificates in the chain, TLSv1.3.', problems: [] }, verifiedAt: "2026-12-24T09:00:00.000Z",
  },
  {
    ...base, id: "npm:request", kind: "npm", target: "request", label: "npm package request", expires: null, consequence: "The package is unmaintained. Installs warn, and nothing gets fixed.",
    check: { ...at("2026-12-24T09:00:00.000Z"), summary: "request@2.88.2 is deprecated.", problems: ['Deprecated by its maintainer, who says: "request has been deprecated, see https://github.com/request/request/issues/3142"'] }, verifiedAt: "2026-12-24T09:00:00.000Z",
  },
  { ...base, id: "manual:passport", kind: "manual", target: "Passport", label: "Passport", expires: "2027-02-01T00:00:00.000Z", leadDays: 180, consequence: "No travel. Renewal takes six weeks." },
  {
    ...base, id: "eol:nodejs@22", kind: "eol", target: "nodejs@22", label: "nodejs 22 end of life", expires: "2027-04-30T00:00:00.000Z", leadDays: 90, consequence: "No more security fixes for this version.",
    check: { ...at("2026-12-10T09:00:00.000Z"), summary: "nodejs 22 (LTS) reaches end of life on 2027-04-30.", problems: [] }, verifiedAt: "2026-12-10T09:00:00.000Z",
  },
  {
    ...base, id: "domain:example.com", kind: "domain", target: "example.com", label: "Domain example.com", expires: "2027-08-13T04:00:00.000Z", consequence: "The site and its email go down.",
    check: { ...at("2026-12-24T09:00:00.000Z"), summary: "example.com is registered until 2027-08-13.", problems: [] }, verifiedAt: "2026-12-24T09:00:00.000Z",
  },
  { ...base, id: "domain:example.de", kind: "domain", target: "example.de", label: "Domain example.de", expires: null, consequence: "The site goes down.", check: { at: "2026-12-24T09:00:00.000Z", ok: false, summary: "", problems: [], error: "The .de registry publishes no RDAP service, so I cannot read this date." } },
  // Whatever somebody typed, or a registry sent, is text. It must stay text.
  { ...base, id: "manual:hostile", kind: "manual", target: "hostile", label: '<img src=x onerror="window.pwned=1"> Lease <script>window.pwned=1</script>', expires: "2028-06-30T00:00:00.000Z", consequence: "<b>Nowhere to live.</b>" },
];

let dir: string;
let dashboard: Dashboard;
let store: FileStore;

test.beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "use-by-e2e-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "items.json"), JSON.stringify({ version: 1, items: SEED }));
  store = new FileStore(dir);
  const offline = new Net({ lookup: (host) => Promise.reject(Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" })), minIntervalMs: 0 });
  dashboard = await startDashboard({ store, net: offline, now: () => NOW });
});
test.afterEach(async () => {
  await dashboard.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function open(page: Page): Promise<string[]> {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.goto(dashboard.url);
  await expect(page.locator("#rows tr")).toHaveCount(SEED.length);
  return requests;
}

test("opens from the address in the terminal, and the token does not stay in the address bar", async ({ page }) => {
  await open(page);
  expect(page.url()).toBe(`${dashboard.origin}/`);
  await expect(page.getByRole("heading", { name: "use-by", level: 1 })).toBeVisible();
  await expect(page.locator("#as-of")).toHaveText("As of 2026-12-24 12:00 UTC.");
});

test("shows nothing to a browser that never had the token", async ({ browser }) => {
  const stranger = await browser.newContext();
  const page = await stranger.newPage();
  const response = await page.goto(`${dashboard.origin}/`);
  expect(response?.status()).toBe(401);
  await expect(page.locator("body")).toContainText("Open the address use-by printed in the terminal");
  await stranger.close();
});

test("puts what is overdue and broken first, with what happens and when it was verified", async ({ page }) => {
  await open(page);
  const cards = page.locator("#attention article");
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toContainText("expired");
  await expect(cards.nth(0)).toContainText("TLS certificate for shop.example.com");
  await expect(cards.nth(0)).toContainText("2026-12-20, expired 3 days ago");
  await expect(cards.nth(0)).toContainText("If it lapses: Browsers and API clients refuse the connection.");
  await expect(cards.nth(0)).toContainText("Verified 3 hours ago.");
  await expect(cards.nth(1)).toContainText("problem");
  await expect(cards.nth(1)).toContainText("Deprecated by its maintainer");
  await expect(cards.nth(2)).toContainText("Passport");
  await expect(cards.nth(2)).toContainText("in 38 days");
  await expect(cards.nth(2)).toContainText("Not machine-checked. The date is the one you gave.");

  await expect(page.locator("#counts li")).toHaveText(["1Expired", "1Problems", "1Due", "3OK", "1Unverified"]);
  // The timeline has the dated items inside a year, soonest first. The 2028 lease is past the edge.
  await expect(page.locator("#timeline .lane .name")).toHaveText([
    /TLS certificate for shop\.example\.com: 2026-12-20, expired 3 days ago/,
    /Passport: 2027-02-01, in 38 days/,
    /nodejs 22 end of life: 2027-04-30, in 126 days/,
    /Domain example\.com: 2027-08-13, in 231 days/,
  ]);
  await expect(page.locator("#timeline-note")).toHaveText("1 more expires later than that. 2 have no date.");
  // A date that is two weeks old says so, and a check that failed says why.
  await expect(page.locator("#rows tr", { hasText: "nodejs 22" })).toContainText("Verified 14 days ago (stale).");
  await expect(page.locator("#rows tr", { hasText: "example.de" })).toContainText("Could not check 3 hours ago: The .de registry publishes no RDAP service");
});

test("has no accessibility violations that axe can detect", async ({ page }, testInfo) => {
  await open(page);
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  expect(results.passes.length).toBeGreaterThan(20);
  await page.screenshot({ path: `docs/screenshots/dashboard-${testInfo.project.name}.png`, fullPage: true });
});

test("shows markup in a label as the characters it is made of", async ({ page }) => {
  let dialogs = 0;
  page.on("dialog", () => dialogs++);
  await open(page);
  const row = page.locator("#rows tr", { hasText: "Lease" });
  await expect(row.locator("strong")).toHaveText('<img src=x onerror="window.pwned=1"> Lease <script>window.pwned=1</script>');
  await expect(row).toContainText("<b>Nowhere to live.</b>");
  expect(await page.locator("main img, main b, main script").count()).toBe(0);
  expect(await page.evaluate("window.pwned")).toBeUndefined();
  expect(dialogs).toBe(0);
});

test("talks to its own origin and nothing else", async ({ page }) => {
  const requests = await open(page);
  await page.getByRole("button", { name: "Check now" }).click();
  await expect(page.locator("#status")).toHaveText("Checked.");
  expect(requests.length).toBeGreaterThan(4);
  for (const url of requests) expect(url.startsWith(`${dashboard.origin}/`), url).toBe(true);
});

test("adds a manual item from the form", async ({ page }) => {
  await open(page);
  await page.getByLabel("Name").fill("Office lease");
  await page.getByLabel("Expires").fill("2027-01-10");
  await page.getByLabel("Warn this many days before").fill("60");
  await page.getByLabel("If it lapses").fill("We move out.");
  await page.getByRole("button", { name: "Track it" }).click();
  await expect(page.locator("#status")).toHaveText("Tracking manual:office-lease.");
  await expect(page.locator("#attention article", { hasText: "Office lease" })).toContainText("If it lapses: We move out.");
  await expect(page.getByLabel("Name")).toHaveValue("");
  expect((await store.list()).find((i) => i.id === "manual:office-lease")).toMatchObject({ expires: "2027-01-10T00:00:00.000Z", leadDays: 60 });

  // The same again changes nothing, and says so.
  await page.getByLabel("Name").fill("Office lease");
  await page.getByLabel("Expires").fill("2027-01-10");
  await page.getByLabel("Warn this many days before").fill("60");
  await page.getByLabel("If it lapses").fill("We move out.");
  await page.getByRole("button", { name: "Track it" }).click();
  await expect(page.locator("#status")).toHaveText("manual:office-lease was already tracked. Nothing changed.");
});

test("adds a checked item, hides the date field for it, and shows why the check could not run", async ({ page }) => {
  await open(page);
  await page.getByLabel("Kind").selectOption("tls");
  await expect(page.getByLabel("Expires")).toBeHidden();
  await page.getByLabel("Host, or host:port").fill("127.0.0.1:8443");
  await page.getByRole("button", { name: "Track it" }).click();
  await expect(page.locator("#status")).toHaveText("Tracking tls:127.0.0.1:8443.");
  await expect(page.locator("#rows tr", { hasText: "127.0.0.1:8443" })).toContainText("internal address. I do not connect to those unless I am started with --allow-internal.");
});

test("refuses a secret, and says why, in the page", async ({ page }) => {
  await open(page);
  await page.getByLabel("Name").fill(`ghp_${"a1B2".repeat(9)}`);
  await page.getByLabel("Expires").fill("2027-01-10");
  await page.getByRole("button", { name: "Track it" }).click();
  await expect(page.locator("#status")).toContainText("looks like it contains a GitHub token");
  await expect(page.locator("#status")).toHaveClass("error");
  expect((await store.list()).length).toBe(SEED.length);
});

test("marks a manual item renewed with a new date", async ({ page }) => {
  await open(page);
  page.once("dialog", (dialog) => void dialog.accept("2037-02-01"));
  await page.getByRole("button", { name: /set a new date for Passport/ }).click();
  await expect(page.locator("#status")).toHaveText("Passport now expires 2037-02-01.");
  await expect(page.locator("#attention article")).toHaveCount(2);
  await expect(page.locator("#rows tr", { hasText: "Passport" })).toContainText("ok");
  // Only manual items can be given a date by hand.
  await expect(page.locator("#rows tr", { hasText: "Domain example.com" }).getByRole("button", { name: /set a new date/ })).toHaveCount(0);
});

test("removes an item only after being asked twice", async ({ page }) => {
  await open(page);
  page.once("dialog", (dialog) => void dialog.dismiss());
  await page.getByRole("button", { name: "Remove Passport" }).click();
  await expect(page.locator("#rows tr")).toHaveCount(SEED.length);
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toBe("Stop tracking Passport? There is no undo.");
    void dialog.accept();
  });
  await page.getByRole("button", { name: "Remove Passport" }).click();
  await expect(page.locator("#status")).toHaveText("Stopped tracking Passport.");
  await expect(page.locator("#rows tr")).toHaveCount(SEED.length - 1);
});

test("can be used from the keyboard alone", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Check now" })).toBeFocused();
  await page.getByLabel("Name").focus();
  await page.keyboard.type("Keyboard item");
  // How a date is typed depends on the browser's locale, so the date is set directly.
  await page.getByLabel("Expires").fill("2027-01-10");
  await page.getByLabel("If it lapses").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#status")).toHaveText("Tracking manual:keyboard-item.");
});

test("another origin cannot write to it, even from this machine with the cookie", async ({ page, context }) => {
  await open(page);
  const before = (await store.list()).length;
  // A page from somewhere else, in the same browser, with the same cookie jar.
  const other = await context.newPage();
  await other.route("https://attacker.example/", (route) => route.fulfill({ contentType: "text/html", body: "<title>attacker</title>" }));
  await other.goto("https://attacker.example/");
  const outcome = await other.evaluate(async (origin) => {
    const attempts: string[] = [];
    const body = JSON.stringify({ id: "manual:passport" });
    for (const init of [
      { method: "POST", credentials: "include" as const, headers: { "content-type": "application/json", "x-use-by": "1" }, body },
      { method: "POST", credentials: "include" as const, mode: "no-cors" as const, headers: { "content-type": "text/plain" }, body },
    ]) {
      try {
        const response = await fetch(`${origin}/api/remove`, init);
        attempts.push(`${response.type} ${response.status}`);
      } catch {
        attempts.push("blocked");
      }
    }
    try {
      attempts.push(`read ${(await fetch(`${origin}/api/items`, { credentials: "include" })).status}`);
    } catch {
      attempts.push("blocked");
    }
    return attempts;
  }, dashboard.origin);
  // The preflighted write and the read never get an answer. The form-like one is
  // either stopped by the browser (a public page reaching for loopback) or sent
  // and refused by the server; the page cannot tell which, and nothing is removed.
  expect(outcome[0]).toBe("blocked");
  expect(["blocked", "opaque 0"]).toContain(outcome[1]);
  expect(outcome[2]).toBe("blocked");
  expect((await store.list()).length).toBe(before);
});
