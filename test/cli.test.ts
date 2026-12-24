import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { run, type Io } from "../src/cli.js";
import { fixture, internet, recordedRoutes, scratch, type Internet } from "./helpers.js";

/**
 * The CLI in-process, with the recorded internet in place of the real one
 * and a fixed clock. test/stdio.test.ts runs the compiled binary for the
 * things only a real process shows.
 */
describe("the cli", () => {
  let web: Internet;
  let dir: string;
  let cleanup: () => void;
  let out: string;
  let err: string;
  let clock: Date;

  beforeAll(async () => {
    web = await internet(recordedRoutes());
  });
  afterAll(async () => {
    await web.close();
  });
  beforeEach(() => {
    ({ dir, remove: cleanup } = scratch());
    out = "";
    err = "";
    clock = new Date("2026-12-24T12:00:00Z");
    web.hits.length = 0;
  });
  afterEach(() => {
    cleanup();
  });

  const io = (over: Partial<Io> = {}): Io => ({
    out: (text) => (out += text),
    err: (text) => (err += text),
    env: { USE_BY_DATA_DIR: join(dir, "data") },
    cwd: dir,
    color: false,
    now: () => clock,
    net: web.net,
    ...over,
  });
  const cli = async (...args: string[]): Promise<number> => {
    out = "";
    err = "";
    return run(args, io());
  };

  it("adds a checked item, checks it at once and says what it found", async () => {
    expect(await cli("add", "domain", "GitHub.com")).toBe(0);
    expect(out).toBe(
      [
        "Tracking it.",
        "  ok       2028-10-09  in 655 days            Domain github.com",
        "           domain:github.com, verified just now",
        '           github.com is registered until 2028-10-09. Registrar: "MarkMonitor Inc.".',
        "",
      ].join("\n"),
    );
  });

  it("adds a manual item with a date, a lead time and a consequence, and touches no network", async () => {
    expect(await cli("add", "manual", "Passport", "--expires", "2027-02-01", "--lead", "180", "--if-lapsed", "No travel.")).toBe(0);
    expect(out).toContain("DUE      2027-02-01  in 38 days             Passport");
    expect(out).toContain("not machine-checked: the date is the one you gave");
    expect(web.hits).toEqual([]);
    expect(await cli("add", "manual", "Passport", "--expires", "2027-02-01", "--lead", "180", "--if-lapsed", "No travel.")).toBe(0);
    expect(out).toMatch(/^Already tracked, nothing changed\./);
  });

  it("answers what is due, soonest first, with what happens, and exits 1", async () => {
    await cli("add", "manual", "Passport", "--expires", "2027-02-01", "--lead", "180", "--if-lapsed", "No travel.");
    await cli("add", "eol", "nodejs@20");
    await cli("add", "eol", "nodejs@22");
    await cli("add", "npm", "request");
    await cli("add", "domain", "github.com");
    expect(await cli("due")).toBe(1);
    expect(out).toBe(
      [
        "3 things need attention (expired, broken, or expiring inside its lead time). 5 items tracked.",
        "",
        "  EXPIRED  2026-04-30  expired 238 days ago   nodejs 20 end of life",
        "           nodejs 20 (LTS) reaches end of life on 2026-04-30. Active support ends 2024-10-22. Latest is 20.20.2.",
        "           If it lapses: No more security fixes for this version.",
        "           eol:nodejs@20, verified just now",
        "",
        "  PROBLEM              no date                npm package request",
        '           Deprecated by its maintainer, who says: "request has been deprecated, see https://github.com/request/request/issues/3142"',
        "           request@2.88.2 is deprecated.",
        "           If it lapses: The package is unmaintained. Installs warn, and nothing gets fixed.",
        "           npm:request, verified just now",
        "",
        "  DUE      2027-02-01  in 38 days             Passport",
        "           If it lapses: No travel.",
        "           manual:passport, not machine-checked: the date is the one you gave",
        "",
      ].join("\n"),
    );
    // "The next N days" replaces each item's own lead time.
    expect(await cli("due", "--days", "200", "--json")).toBe(1);
    expect((JSON.parse(out) as { due: { id: string }[] }).due.map((i) => i.id)).toEqual(["eol:nodejs@20", "npm:request", "manual:passport", "eol:nodejs@22"]);
  });

  it("checks again later, and shows how old a date is when it cannot", async () => {
    await cli("add", "domain", "github.com");
    clock = new Date("2027-01-10T12:00:00Z");
    web.dns.delete("rdap.verisign.com");
    try {
      expect(await cli("check")).toBe(3);
      expect(out).toMatch(/Could not verify 1 item, so its date is unknown or old:/);
      expect(out).toMatch(/could not check just now: rdap\.verisign\.com does not resolve \(ENOTFOUND\)\. Last verified 17 days ago\./);
      expect(out).toContain("2028-10-09");
    } finally {
      web.dns.set("rdap.verisign.com", ["93.184.216.11"]);
    }
  });

  it("runs from a config file without keeping anything", async () => {
    writeFileSync(
      join(dir, "use-by.json"),
      JSON.stringify({
        items: [
          { kind: "domain", target: "github.com", lead_days: 700, if_lapsed: "The site goes." },
          { kind: "eol", target: "nodejs@22" },
          { kind: "manual", target: "Apple developer programme", expires: "2027-01-05", if_lapsed: "The app leaves the store." },
          { kind: "actions", target: "." },
        ],
      }),
    );
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "ci.yml"), fixture("workflow-current.yml"));
    expect(await cli("check", "--config", "use-by.json", "--json")).toBe(1);
    const report = JSON.parse(out) as { due: { id: string; if_lapsed: string }[]; unverified: unknown[]; total: number };
    expect(report.due.map((i) => i.id)).toEqual(["manual:apple-developer-programme", "domain:github.com"]);
    expect(report.due[1]?.if_lapsed).toBe("The site goes.");
    expect(report).toMatchObject({ total: 4, unverified: [] });
    // Nothing was written to the store: the file is the list.
    expect(await cli("list")).toBe(0);
    expect(out).toMatch(/^Nothing is tracked yet/);
  });

  it("explains a config file it cannot use, with the item number", async () => {
    const cases: [unknown, RegExp][] = [
      [{ items: [{ kind: "domain", target: "example.com" }, { kind: "manual", target: "Lease" }] }, /item 2: A manual item needs the date/],
      [{ items: [{ kind: "tls", target: "example.com" }, { kind: "tls", target: "EXAMPLE.com:443" }] }, /item 2: tls:example\.com:443 is listed twice/],
      [{ items: [{ kind: "tls", target: "example.com", lead: 3 }] }, /not a use-by config\. At items\.0: Unrecognized key: "lead"/],
      [{ things: [] }, /not a use-by config/],
    ];
    for (const [config, message] of cases) {
      writeFileSync(join(dir, "bad.json"), JSON.stringify(config));
      expect(await cli("check", "--config", "bad.json")).toBe(2);
      expect(err).toMatch(message);
    }
    writeFileSync(join(dir, "bad.json"), "{ not json");
    expect(await cli("check", "--config", "bad.json")).toBe(2);
    expect(err).toMatch(/is not JSON/);
    expect(await cli("check", "--config", "missing.json")).toBe(2);
    expect(err).toMatch(/Could not read the config file .*ENOENT/);
  });

  it("imports a config file into the local store once", async () => {
    writeFileSync(join(dir, "use-by.json"), JSON.stringify({ items: [{ kind: "eol", target: "nodejs@22" }, { kind: "manual", target: "Lease", expires: "2027-06-30" }] }));
    expect(await cli("import", "use-by.json")).toBe(0);
    expect(out).toBe("Imported 2 items; 0 already tracked. Run use-by check to verify them.\n");
    expect(await cli("import", "use-by.json")).toBe(0);
    expect(out).toMatch(/^Imported 0 items; 2 already tracked/);
    expect(await cli("list", "--json")).toBe(0);
    expect((JSON.parse(out) as { items: unknown[] }).items.length).toBe(2);
  });

  it("updates and removes by id", async () => {
    await cli("add", "manual", "Lease", "--expires", "2027-01-05");
    expect(await cli("due")).toBe(1);
    expect(await cli("update", "manual:lease", "--expires", "2028-01-05", "--lead", "60")).toBe(0);
    expect(out).toContain("2028-01-05");
    expect(await cli("due")).toBe(0);
    expect(await cli("remove", "manual:lease")).toBe(0);
    expect(out).toBe("Stopped tracking Lease (manual:lease).\n");
    expect(await cli("remove", "manual:lease")).toBe(2);
    expect(err).toMatch(/There is no item manual:lease/);
  });

  it("never exits 1 for a store it cannot read, because 1 means something is due", async () => {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "items.json"), "not json");
    for (const command of ["due", "check", "list"]) {
      expect(await cli(command)).toBe(2);
      expect(err).toMatch(/is not one this version wrote\. Move it aside to start again\./);
    }
  });

  it("refuses a secret on the command line", async () => {
    expect(await cli("add", "manual", "API key", "--expires", "2027-01-05", "--label", `sk-${"abcDEF123456".repeat(3)}`)).toBe(2);
    expect(err).toMatch(/looks like it contains an API key/);
    expect(await cli("list")).toBe(0);
    expect(out).toMatch(/^Nothing is tracked yet/);
  });

  it("says what is wrong with a command, and exits 2", async () => {
    const cases: [string[], RegExp][] = [
      [["add"], /add needs a kind and a target/],
      [["add", "cert", "example.com"], /"cert" is not a kind\. The kinds are domain, tls, eol, npm, actions, manual\./],
      [["add", "manual", "My", "passport", "--expires", "2030-01-01"], /Quote a name that has spaces/],
      [["add", "manual", "Passport"], /needs the date it expires/],
      [["add", "manual", "Passport", "--expires", "next year"], /is not a date/],
      [["due", "--days", "soon"], /--days takes a whole number/],
      [["update", "manual:x"], /update needs something to change/],
      [["check", "tls:nope:443"], /There is no item tls:nope:443/],
      [["list", "--kind", "cert"], /"cert" is not a kind/],
      [["serve", "--port", "99999"], /--port takes a whole number from 0 to 65535/],
    ];
    for (const [args, message] of cases) {
      expect(await cli(...args), args.join(" ")).toBe(2);
      expect(err).toMatch(message);
      expect(out).toBe("");
    }
  });

  it("refuses an internal host by default, allows it with the flag or the environment variable", async () => {
    web.dns.set("nas.home.example", ["192.168.1.20"]);
    expect(await cli("add", "tls", "nas.home.example")).toBe(0);
    expect(out).toMatch(/UNKNOWN.*\n.*192\.168\.1\.20, which is a private, loopback or otherwise internal address/);
    // With the flag the address passes the rule. Nothing plays this address here, so the connection is refused instead.
    expect(await cli("check", "--allow-internal")).toBe(3);
    expect(out).toMatch(/No TLS handshake with nas\.home\.example:443/);
    out = "";
    expect(await run(["check"], io({ env: { USE_BY_DATA_DIR: join(dir, "data"), USE_BY_ALLOW_INTERNAL: "1" } }))).toBe(3);
    expect(out).toMatch(/No TLS handshake with nas\.home\.example:443/);
  });

  it("strips control characters from stored text before it reaches the terminal", async () => {
    // The store is a file. Somebody else, or something else, can write to it.
    mkdirSync(join(dir, "data"), { recursive: true });
    const hostile = {
      id: "manual:x\u001b]0;owned\u0007",
      kind: "manual",
      target: "x",
      label: "Passport\u001b[2J\u001b[1;1H\u202egnp",
      expires: "2020-01-01T00:00:00.000Z",
      leadDays: 30,
      consequence: "Nothing\r\nSPOOFED LINE",
      createdAt: clock.toISOString(),
      check: null,
      verifiedAt: null,
    };
    writeFileSync(join(dir, "data", "items.json"), JSON.stringify({ version: 1, items: [hostile] }));
    for (const command of ["due", "list"]) {
      expect(await cli(command)).toBe(command === "due" ? 1 : 0);
      expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
      expect(out).not.toMatch(/\nSPOOFED LINE/);
    }
  });

  it("uses colour only when told the output is a terminal", async () => {
    await cli("add", "manual", "Lapsed", "--expires", "2020-01-01");
    out = "";
    await run(["due"], io({ color: true }));
    expect(out).toContain("\u001b[31mEXPIRED");
    await cli("due");
    expect(out).not.toContain("\u001b");
  });
});
