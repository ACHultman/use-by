import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { Net } from "../src/net.js";
import { ITEMS_URI, SERVER_VERSION, createServer } from "../src/server.js";
import { FileStore } from "../src/store.js";
import { ERAS, call, internet, recordedRoutes, scratch, textOf, type Internet } from "./helpers.js";

/**
 * The server and an SDK client in one process, joined by an in-memory pipe.
 * It goes through serveStdio, the same entry the real binary uses, so the
 * era decision is under test too. Each test gets an empty store, a fixed
 * clock and the recorded internet.
 */
describe.each(ERAS)("the server over $era", ({ mode, negotiated }) => {
  let web: Internet;
  let client: Client;
  let handle: StdioServerHandle;
  let store: FileStore;
  let cleanup: () => void;
  const clock = new Date("2026-12-24T12:00:00Z");

  beforeAll(async () => {
    web = await internet(recordedRoutes());
    web.dns.set("intranet.example", ["10.1.2.3"]);
    web.dns.set("localhost", ["127.0.0.1", "::1"]);
  });
  afterAll(async () => {
    await web.close();
  });

  beforeEach(async () => {
    const { dir, remove } = scratch();
    cleanup = remove;
    store = new FileStore(dir);
    web.hits.length = 0;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    handle = serveStdio(() => createServer({ store, net: new Net(web.net), now: () => clock }), { transport: serverSide });
    client = new Client({ name: "test", version: "0" }, { versionNegotiation: { mode } });
    await client.connect(clientSide);
  });

  afterEach(async () => {
    await client.close();
    await handle.close();
    cleanup();
  });

  it("negotiates the era it was asked for and says who it is", () => {
    expect(client.getNegotiatedProtocolVersion()).toBe(negotiated);
    expect(client.getServerVersion()).toMatchObject({ name: "use-by", version: SERVER_VERSION });
    expect(client.getInstructions()).toMatch(/whats_due/);
    expect(client.getInstructions()).toMatch(/Never store a secret/);
    expect(client.getServerCapabilities()).toMatchObject({ tools: {}, resources: {}, prompts: {} });
  });

  it("lists six tools, each with a title, strict schemas and honest annotations", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["whats_due", "list_items", "check_items", "add_item", "update_item", "remove_item"]);
    for (const tool of tools) {
      expect(tool.title).toBeTruthy();
      expect(tool.description).toMatch(/Use (it |only )?(when|to)/);
      expect(tool.description).toMatch(/Do not|Never/);
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(tool.outputSchema?.type).toBe("object");
      for (const [name, property] of Object.entries(tool.inputSchema.properties ?? {})) {
        expect((property as { description?: string }).description, `${tool.name}.${name}`).toBeTruthy();
      }
    }
    const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    // The two that only read the local list may be called without asking.
    expect(hints.whats_due).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(hints.list_items).toEqual({ readOnlyHint: true, openWorldHint: false });
    // The one that leaves the machine says so, and does not claim to be read-only: it records what it finds.
    expect(hints.check_items).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(hints.add_item).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(hints.update_item).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(hints.remove_item).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });

  it("declares in the schema the limits on what a call may send", async () => {
    const { tools } = await client.listTools();
    const props = (name: string) => tools.find((t) => t.name === name)?.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props("whats_due").days).toMatchObject({ type: "integer", minimum: 0, maximum: 3650 });
    expect(props("add_item").target).toMatchObject({ minLength: 1, maxLength: 300 });
    expect(props("add_item").label).toMatchObject({ maxLength: 120 });
    expect(props("add_item").if_lapsed).toMatchObject({ maxLength: 300 });
    expect(props("add_item").lead_days).toMatchObject({ minimum: 0, maximum: 3650 });
    expect(props("check_items").ids).toMatchObject({ maxItems: 50, items: { maxLength: 320 } });
    expect(props("remove_item").id).toMatchObject({ maxLength: 320 });
    // No parameter anywhere is a place to put a credential.
    for (const tool of tools) expect(Object.keys(tool.inputSchema.properties ?? {}).join(" ")).not.toMatch(/token|secret|password|key|credential/i);
  });

  it("answers the whole question: add, check, what is due and what happens", async () => {
    const empty = await call(client, "whats_due");
    expect(textOf(empty)).toBe("Nothing is tracked yet. Use add_item.");

    const passport = await call(client, "add_item", { kind: "manual", target: "Passport", expires: "2027-02-01", lead_days: 180, if_lapsed: "No travel." });
    expect(passport.structuredContent).toMatchObject({ created: true, item: { id: "manual:passport", state: "due", days_left: 38 } });
    const node = await call(client, "add_item", { kind: "eol", target: "nodejs@20" });
    expect(textOf(node)).toMatch(/It has no date until it is checked: call check_items\.$/);
    await call(client, "add_item", { kind: "domain", target: "github.com" });
    await call(client, "add_item", { kind: "npm", target: "request" });
    // Adding touched the local list and nothing else.
    expect(web.hits).toEqual([]);

    const before = await call(client, "whats_due");
    expect((before.structuredContent as { unverified: { id: string }[] }).unverified.map((i) => i.id).sort()).toEqual(["domain:github.com", "eol:nodejs@20", "npm:request"]);
    expect(textOf(before)).toMatch(/Not verified, so unknown: .*Try check_items\./);

    const checked = await call(client, "check_items");
    expect(checked.isError).toBeUndefined();
    expect((checked.structuredContent as { checked: unknown[] }).checked.length).toBe(3);

    const due = await call(client, "whats_due", { days: 60 });
    const structured = due.structuredContent as { due: { id: string; state: string; days_left: number | null; if_lapsed: string }[]; unverified: unknown[]; total: number; days: number };
    expect(structured.due.map((i) => [i.id, i.state])).toEqual([
      ["eol:nodejs@20", "expired"],
      ["npm:request", "problem"],
      ["manual:passport", "due"],
    ]);
    expect(structured).toMatchObject({ total: 4, days: 60, unverified: [] });
    expect(structured.due[0]?.if_lapsed).toBe("No more security fixes for this version.");
    expect(textOf(due)).toMatch(/^3 items of 4 expired, broken or expiring in the next 60 days:\nEXPIRED 2026-04-30 \(expired 238 days ago\) nodejs 20 end of life \[eol:nodejs@20\]\n {2}If it lapses: No more security fixes/);
    expect(textOf(due)).toContain("If it lapses: No travel.");

    // A narrower window leaves the passport out; things already wrong stay.
    const week = await call(client, "whats_due", { days: 7 });
    expect((week.structuredContent as typeof structured).due.map((i) => i.id)).toEqual(["eol:nodejs@20", "npm:request"]);
  });

  it("adds the same thing twice without changing anything, and refuses a different second version", async () => {
    const args = { kind: "tls", target: "Example.com", lead_days: 21 };
    expect((await call(client, "add_item", args)).structuredContent).toMatchObject({ created: true, item: { id: "tls:example.com:443" } });
    const again = await call(client, "add_item", { ...args, target: "https://example.com/" });
    expect(again.structuredContent).toMatchObject({ created: false });
    expect(textOf(again)).toMatch(/^Already tracked, nothing changed/);
    const different = await call(client, "add_item", { ...args, lead_days: 5 });
    expect(different.isError).toBe(true);
    expect(textOf(different)).toMatch(/already tracked with different details\. Change it with update/);
    expect((await store.list()).length).toBe(1);
  });

  it("refuses a parameter the schema does not know, by name", async () => {
    const result = await call(client, "add_item", { kind: "manual", target: "Lease", expires: "2027-06-30", lead: 30 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/Unrecognized key: "lead"/);
    expect(await store.list()).toEqual([]);
  });

  it("tells the model what would be right when an argument is wrong", async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ kind: "manual", target: "Lease" }, /needs the date it expires, as YYYY-MM-DD/],
      [{ kind: "manual", target: "Lease", expires: "June 2027" }, /Write the date as YYYY-MM-DD/],
      [{ kind: "manual", target: "Lease", expires: "2027-02-31" }, /is not a date/],
      [{ kind: "domain", target: "example.com", expires: "2027-06-30" }, /gets its date from a check/],
      [{ kind: "eol", target: "node 22" }, /not product@release\. For example nodejs@22/],
      [{ kind: "tls", target: "not a host" }, /not a host/],
      [{ kind: "certificate", target: "example.com" }, /kind/],
    ];
    for (const [args, message] of cases) {
      const result = await call(client, "add_item", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(textOf(result)).toMatch(message);
    }
    expect(await store.list()).toEqual([]);
  });

  it("refuses to store a secret and says what to store instead", async () => {
    const result = await call(client, "add_item", { kind: "manual", target: "Deploy token", expires: "2027-06-30", if_lapsed: `Rotate ghp_${"a1B2".repeat(9)}` });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/looks like it contains a GitHub token\. I keep the fact that something expires, never the thing itself/);
    expect(await store.list()).toEqual([]);
  });

  it("will not read a path on this machine for a model", async () => {
    for (const target of ["/etc", "./", "~/.ssh", "../../secrets"]) {
      const result = await call(client, "add_item", { kind: "actions", target });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/Over MCP this checker reads public GitHub repositories only/);
    }
  });

  it("does not tell a model where the store is when the store is broken", async () => {
    mkdirSync(dirname(store.file), { recursive: true });
    writeFileSync(store.file, "not json");
    const result = await call(client, "whats_due", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("The store at its data directory is not one this version wrote. Move it aside to start again.");
    const read = await client.readResource({ uri: ITEMS_URI }).then(() => "read", (error: unknown) => String(error));
    expect(read).toContain("its data directory");
    expect(read).not.toContain(dirname(store.file));
  });

  it("will not connect to an internal host for a model, and has no argument that would make it", async () => {
    for (const target of ["127.0.0.1", "169.254.169.254", "intranet.example", "localhost:8080"]) await call(client, "add_item", { kind: "tls", target });
    const checked = await call(client, "check_items", { max_age_minutes: 0 });
    const items = (checked.structuredContent as { checked: { id: string; check_error: string | null; state: string }[] }).checked;
    expect(items.length).toBe(4);
    for (const item of items) {
      expect(item.check_error, item.id).toMatch(/internal address\. I do not connect to those unless I am started with --allow-internal/);
      expect(item.state).toBe("unknown");
    }
    expect(web.hits).toEqual([]);
    const refused = await call(client, "check_items", { allow_internal: true });
    expect(refused.isError).toBe(true);
  });

  it("marks something renewed by giving it a new date, and overwrites nothing else", async () => {
    await call(client, "add_item", { kind: "manual", target: "Passport", expires: "2027-01-10", if_lapsed: "No travel." });
    expect(((await call(client, "whats_due")).structuredContent as { due: unknown[] }).due.length).toBe(1);
    const renewed = await call(client, "update_item", { id: "manual:passport", expires: "2037-01-10" });
    expect(renewed.structuredContent).toMatchObject({ item: { expires: "2037-01-10T00:00:00.000Z", state: "ok", if_lapsed: "No travel." } });
    expect(((await call(client, "whats_due")).structuredContent as { due: unknown[] }).due).toEqual([]);

    expect(textOf(await call(client, "update_item", { id: "manual:passport" }))).toMatch(/Nothing to change/);
    expect(textOf(await call(client, "update_item", { id: "manual:nope", lead_days: 3 }))).toMatch(/no item manual:nope/);
    await call(client, "add_item", { kind: "domain", target: "github.com" });
    const fixed = await call(client, "update_item", { id: "domain:github.com", expires: "2030-01-01" });
    expect(fixed.isError).toBe(true);
    expect(textOf(fixed)).toMatch(/comes from its check, not from you/);
  });

  it("removes an item, and says so when there is nothing to remove", async () => {
    await call(client, "add_item", { kind: "manual", target: "Lease", expires: "2027-06-30" });
    expect((await call(client, "remove_item", { id: "manual:lease" })).structuredContent).toMatchObject({ removed: { id: "manual:lease" } });
    const again = await call(client, "remove_item", { id: "manual:lease" });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toBe("There is no item manual:lease. Call list_items to see the ids that exist.");
  });

  it("checks only what it is asked to, skips what is fresh, and names ids that do not exist", async () => {
    await call(client, "add_item", { kind: "eol", target: "nodejs@22" });
    await call(client, "add_item", { kind: "npm", target: "zod" });
    const one = await call(client, "check_items", { ids: ["eol:nodejs@22", "eol:missing@1"] });
    expect(one.structuredContent).toMatchObject({ checked: [{ id: "eol:nodejs@22", state: "ok" }], skipped: [], missing: ["eol:missing@1"] });
    expect(textOf(one)).toMatch(/No such item: eol:missing@1\. Call list_items/);
    const rest = await call(client, "check_items");
    expect(rest.structuredContent).toMatchObject({ checked: [{ id: "npm:zod" }], skipped: ["eol:nodejs@22"] });
  });

  it("lists everything, soonest first, filtered by kind when asked", async () => {
    await call(client, "add_item", { kind: "manual", target: "Later", expires: "2029-01-01" });
    await call(client, "add_item", { kind: "manual", target: "Sooner", expires: "2027-03-01" });
    await call(client, "add_item", { kind: "eol", target: "nodejs@22" });
    const all = await call(client, "list_items");
    expect((all.structuredContent as { items: { id: string }[] }).items.map((i) => i.id)).toEqual(["manual:sooner", "manual:later", "eol:nodejs@22"]);
    const manual = await call(client, "list_items", { kind: "manual" });
    expect((manual.structuredContent as { items: unknown[] }).items.length).toBe(2);
  });

  it("answers an unknown tool with a protocol error, not a result", async () => {
    await expect(client.callTool({ name: "no_such_tool", arguments: {} })).rejects.toMatchObject({ code: -32602 });
  });

  it("serves the list as a resource and offers a prompt that takes no arguments", async () => {
    await call(client, "add_item", { kind: "manual", target: "Lease", expires: "2027-06-30" });
    const { resources } = await client.listResources();
    expect(resources).toMatchObject([{ uri: ITEMS_URI, mimeType: "application/json" }]);
    expect(resources[0]?.description).toBeTruthy();
    const read = await client.readResource({ uri: ITEMS_URI });
    const first = read.contents[0] as { text: string };
    expect((JSON.parse(first.text) as { items: { id: string }[] }).items.map((i) => i.id)).toEqual(["manual:lease"]);
    await expect(client.readResource({ uri: "use-by://nope" })).rejects.toMatchObject({ code: -32602 });

    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["expiry-review"]);
    expect(prompts[0]?.description).toBeTruthy();
    const prompt = await client.getPrompt({ name: "expiry-review" });
    expect(JSON.stringify(prompt.messages)).toMatch(/check_items.*whats_due/);
  });

  it("tells the model nothing about a fault inside the server", async () => {
    const broken = { where: "nowhere", list: () => Promise.reject(new Error("EACCES: /Users/someone/private")), transact: () => Promise.reject(new Error("boom")) };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    const faulty = serveStdio(() => createServer({ store: broken, net: new Net(web.net) }), { transport: serverSide });
    const other = new Client({ name: "test", version: "0" }, { versionNegotiation: { mode } });
    await other.connect(clientSide);
    try {
      const result = await call(other, "whats_due");
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("Something went wrong inside the server. The details are in its log (stderr), not here.");
      expect(errors.length).toBe(1);
    } finally {
      console.error = original;
      await other.close();
      await faulty.close();
    }
  });
});
