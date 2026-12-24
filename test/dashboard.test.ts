import { request, type IncomingHttpHeaders } from "node:http";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startDashboard, type Dashboard } from "../src/dashboard.js";
import { Net } from "../src/net.js";
import { FileStore } from "../src/store.js";
import { internet, recordedRoutes, scratch, type Internet } from "./helpers.js";

/**
 * The dashboard's HTTP surface, from the point of view of things that are
 * not the dashboard's own page: another site, another host name, a form, a
 * script without the token. e2e/dashboard.spec.ts drives the page itself.
 */
interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

describe("the dashboard server", () => {
  let web: Internet;
  let dashboard: Dashboard;
  let store: FileStore;
  let cleanup: () => void;
  let cookie: string;
  const clock = new Date("2026-12-24T12:00:00Z");

  beforeAll(async () => {
    web = await internet(recordedRoutes());
  });
  afterAll(async () => {
    await web.close();
  });
  beforeEach(async () => {
    const { dir, remove } = scratch();
    cleanup = remove;
    store = new FileStore(dir);
    dashboard = await startDashboard({ store, net: new Net(web.net), now: () => clock });
    cookie = `use_by_${dashboard.port}=${dashboard.token}`;
  });
  afterEach(async () => {
    await dashboard.close();
    cleanup();
  });

  /** A raw request, so the test controls every header, Host included. */
  const http = (method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: dashboard.port, method, path, headers: { host: `127.0.0.1:${dashboard.port}`, ...headers } }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text });
        });
      });
      req.on("error", reject);
      req.end(body);
    });
  const write = (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Answer> =>
    http("POST", path, { cookie, origin: dashboard.origin, "x-use-by": "1", "content-type": "application/json", ...headers }, typeof body === "string" ? body : JSON.stringify(body));
  const lease = { kind: "manual", target: "Lease", expires: "2027-01-05" };

  it("listens on loopback and nowhere else", () => {
    expect(dashboard.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]{32}$/);
  });

  it("lets nobody in without the token from the terminal", async () => {
    for (const path of ["/", "/app.js", "/style.css", "/api/items"]) {
      const answer = await http("GET", path);
      expect(answer.status, path).toBe(401);
      expect(answer.body).toMatch(/Open the address use-by printed/);
    }
    expect((await http("GET", "/?token=wrong")).status).toBe(403);
    expect((await http("GET", "/", { cookie: `use_by_${dashboard.port}=wrong` })).status).toBe(401);
    expect((await write("/api/add", lease, { cookie: "" })).status).toBe(401);
    expect(await store.list()).toEqual([]);
  });

  it("trades the token for a cookie no script can read and no other site sends, then drops it from the address", async () => {
    const answer = await http("GET", `/?token=${dashboard.token}`);
    expect(answer.status).toBe(303);
    expect(answer.headers.location).toBe("/");
    expect(answer.headers["set-cookie"]).toEqual([`use_by_${dashboard.port}=${dashboard.token}; HttpOnly; SameSite=Strict; Path=/`]);
    const page = await http("GET", "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain("<title>use-by</title>");
    expect(page.body).not.toContain(dashboard.token);
  });

  it("only answers to its own name: a rebinding page's Host is refused", async () => {
    for (const host of ["evil.example", `evil.example:${dashboard.port}`, "127.0.0.1", `127.0.0.1.evil.example:${dashboard.port}`, `[::1]:${dashboard.port}`]) {
      const answer = await http("GET", "/api/items", { host, cookie });
      expect(answer.status, host).toBe(421);
    }
    expect((await http("GET", "/api/items", { host: `localhost:${dashboard.port}`, cookie })).status).toBe(200);
  });

  // Found in review: these threw before any check and came back as a 500 with a stack trace in the terminal.
  it("answers an address that is not a path with a plain 400", async () => {
    for (const path of ["//", "//evil.example/api/items", "http://[", "http://evil.example/api/items"]) {
      for (const headers of [{}, { cookie }]) {
        const answer = await http("GET", path, headers);
        expect(answer.status, path).toBe(400);
        expect(answer.body).toBe(JSON.stringify({ error: "That is not an address this server understands." }));
      }
    }
  });

  it("sends no CORS headers, on anything, including a preflight", async () => {
    const answers = [
      await http("GET", "/api/items", { cookie, origin: "https://evil.example" }),
      await http("OPTIONS", "/api/add", { cookie, origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "x-use-by,content-type" }),
      await write("/api/add", lease),
    ];
    for (const answer of answers) {
      expect(Object.keys(answer.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
    }
    expect(answers[1]?.status).toBe(405);
  });

  it("refuses a write from another origin, even with the cookie", async () => {
    for (const origin of ["https://evil.example", "http://127.0.0.1:1", `http://127.0.0.1.evil.example:${dashboard.port}`, "null", ""]) {
      const answer = await write("/api/add", lease, origin === "" ? { origin: "" } : { origin });
      expect(answer.status, origin).toBe(403);
    }
    // Another page on this machine is the same site but a different origin. The port is part of the check.
    expect((await write("/api/add", lease, { origin: `http://localhost:${dashboard.port + 1}` })).status).toBe(403);
    expect(await store.list()).toEqual([]);
  });

  it("refuses what a plain HTML form could send", async () => {
    // A form cannot set a custom header, and cannot send application/json.
    expect((await write("/api/add", lease, { "x-use-by": "" })).status).toBe(403);
    expect((await write("/api/add", JSON.stringify(lease), { "content-type": "text/plain" })).status).toBe(415);
    expect((await write("/api/add", "kind=manual&target=Lease", { "content-type": "application/x-www-form-urlencoded" })).status).toBe(415);
    expect((await http("GET", "/api/add?kind=manual&target=Lease&expires=2027-01-05", { cookie })).status).toBe(404);
    expect(await store.list()).toEqual([]);
  });

  it("refuses a request the browser marks as cross-site", async () => {
    expect((await http("GET", "/api/items", { cookie, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await http("GET", "/api/items", { cookie, "sec-fetch-site": "same-site" })).status).toBe(403);
    expect((await http("GET", "/api/items", { cookie, "sec-fetch-site": "same-origin" })).status).toBe(200);
  });

  it("tells the browser to load nothing from anywhere else and to frame it nowhere", async () => {
    for (const path of ["/", "/app.js", "/api/items"]) {
      const { headers } = await http("GET", path, { cookie });
      expect(headers["content-security-policy"]).toBe("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      expect(headers).toMatchObject({ "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "cache-control": "no-store" });
    }
  });

  it("ships a page with no inline script, no inline style and no address outside itself", async () => {
    const page = (await http("GET", "/", { cookie })).body;
    expect(page).not.toMatch(/<script(?![^>]*\ssrc="\/app\.js")/);
    expect(page).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
    const script = (await http("GET", "/app.js", { cookie })).body;
    for (const text of [page, script, (await http("GET", "/style.css", { cookie })).body]) expect(text).not.toMatch(/https?:\/\/|\/\/[a-z]/i);
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  });

  it("adds, renews and removes through the API, and validates what it is sent", async () => {
    const added = await write("/api/add", { ...lease, if_lapsed: "<img src=x onerror=alert(1)>" });
    expect(added.status).toBe(200);
    expect(added.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(added.body)).toMatchObject({ created: true, id: "manual:lease", items: [{ id: "manual:lease", state: "due", if_lapsed: "<img src=x onerror=alert(1)>" }] });
    expect(JSON.parse((await write("/api/add", { ...lease, if_lapsed: "<img src=x onerror=alert(1)>" })).body)).toMatchObject({ created: false });

    expect((await write("/api/renew", { id: "manual:lease", expires: "2028-01-05" })).status).toBe(200);
    expect((await store.list())[0]?.expires).toBe("2028-01-05T00:00:00.000Z");

    const bad: [string, unknown, RegExp][] = [
      ["/api/add", { kind: "manual", target: "x" }, /needs the date it expires/],
      ["/api/add", { kind: "manual", target: "x", expires: "2027-01-05", extra: 1 }, /Invalid request/],
      ["/api/add", { kind: "manual", target: "k", expires: "2027-01-05", label: `ghp_${"a1B2".repeat(9)}` }, /looks like it contains a GitHub token/],
      ["/api/renew", { id: "manual:nope", expires: "2028-01-05" }, /no item manual:nope/],
      ["/api/renew", { id: "manual:lease", expires: "soon" }, /Invalid request/],
      ["/api/add", "{ not json", /not JSON/],
      ["/api/nothing", {}, /nothing at that address/],
    ];
    for (const [path, body, message] of bad) {
      const answer = await write(path, body);
      expect(answer.status, path).toBeGreaterThanOrEqual(400);
      expect(answer.status).toBeLessThan(500);
      expect((JSON.parse(answer.body) as { error: string }).error).toMatch(message);
    }
    expect((await write("/api/add", { kind: "manual", target: "x".repeat(20_000), expires: "2027-01-05" })).status).toBe(413);

    expect((await write("/api/remove", { id: "manual:lease" })).status).toBe(200);
    expect(await store.list()).toEqual([]);
  });

  it("checks through the same guarded network layer as everything else", async () => {
    web.dns.set("router.example", ["192.168.0.1"]);
    const added = await write("/api/add", { kind: "tls", target: "router.example" });
    expect((JSON.parse(added.body) as { items: { check_error: string }[] }).items[0]?.check_error).toMatch(/192\.168\.0\.1.*--allow-internal/);
    await write("/api/add", { kind: "eol", target: "nodejs@22" });
    const checked = await write("/api/check", {});
    expect((JSON.parse(checked.body) as { items: { id: string; state: string }[] }).items.map((i) => [i.id, i.state])).toEqual([
      ["eol:nodejs@22", "ok"],
      ["tls:router.example:443", "unknown"],
    ]);
  });

  it("keeps the details of a fault in the terminal", async () => {
    await dashboard.close();
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    const broken = { where: "x", list: () => Promise.reject(new Error("EACCES /Users/someone/secret-path")), transact: () => Promise.reject(new Error("no")) };
    dashboard = await startDashboard({ store: broken, net: new Net(web.net) });
    cookie = `use_by_${dashboard.port}=${dashboard.token}`;
    try {
      const answer = await http("GET", "/api/items", { cookie });
      expect(answer.status).toBe(500);
      expect(answer.body).toBe('{"error":"Something went wrong inside use-by. The details are in the terminal."}');
      expect(errors.length).toBe(1);
    } finally {
      console.error = original;
    }
  });
});
