import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ERAS, call, scratch, textOf } from "./helpers.js";

/**
 * The compiled program as a real child process, the way a client or a cron
 * job starts it. test/build.ts has already compiled it. Everything a host
 * depends on and an in-memory test cannot see is here: the shebang file, the
 * arguments, what goes to stdout, exit codes, and what happens when stdin closes.
 * Nothing here touches the network: the items are manual, or never checked.
 */
const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

let dir: string;
let cleanup: () => void;
beforeEach(() => {
  ({ dir, remove: cleanup } = scratch());
});
afterEach(() => {
  cleanup();
});

const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  ...(process.env as Record<string, string>),
  USE_BY_DATA_DIR: dir,
  NO_COLOR: "1",
  ...extra,
});
const run = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: env() });

async function connect(mode: (typeof ERAS)[number]["mode"]): Promise<Client> {
  const client = new Client({ name: "stdio-test", version: "0" }, { versionNegotiation: { mode } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp"], env: env(), stderr: "ignore" }));
  return client;
}

describe("the command line", () => {
  it("prints its version and exits", () => {
    expect(run("--version")).toMatchObject({ status: 0, stdout: `${version}\n`, stderr: "" });
  });

  it("prints help that names its environment variables, with or without being asked", () => {
    for (const help of [run("--help"), run()]) {
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("USE_BY_DATA_DIR");
      expect(help.stdout).toContain("USE_BY_ALLOW_INTERNAL");
      expect(help.stdout).toContain("never stores a secret");
    }
  });

  it("refuses what it does not know with exit code 2 and nothing on stdout", () => {
    expect(run("--verison")).toMatchObject({ status: 2, stdout: "" });
    expect(run("--verison").stderr).toMatch(/Unknown option '--verison'/);
    expect(run("chekc")).toMatchObject({ status: 2, stdout: "", stderr: 'use-by: There is no command "chekc". Try --help.\n' });
    expect(run("mcp", "extra")).toMatchObject({ status: 2, stdout: "" });
    expect(run("due", "--port", "1").stderr).toMatch(/due does not take --port/);
  });

  it("refuses a relative data directory, in words", () => {
    const result = spawnSync(process.execPath, [BIN, "mcp"], { encoding: "utf8", env: env({ USE_BY_DATA_DIR: "notes" }) });
    expect(result).toMatchObject({ status: 2, stdout: "" });
    expect(result.stderr).toMatch(/has to be an absolute path/);
  });

  it("exits 0, 1 or 3 from due, so cron and CI can act on it", () => {
    expect(run("due")).toMatchObject({ status: 0 });
    expect(run("add", "manual", "Far away", "--expires", "2099-01-01")).toMatchObject({ status: 0 });
    expect(run("due")).toMatchObject({ status: 0, stdout: "Nothing expires inside its lead time. 1 item tracked.\n" });
    // Tracked but never verified: nothing is known to be due, and that is not the same as fine.
    expect(run("add", "domain", "example.com", "--no-check")).toMatchObject({ status: 0 });
    expect(run("due").status).toBe(3);
    expect(run("add", "manual", "Lapsed", "--expires", "2020-01-01", "--if-lapsed", "Everything stops.")).toMatchObject({ status: 0 });
    const due = run("due");
    expect(due.status).toBe(1);
    expect(due.stdout).toMatch(/^1 thing needs attention/);
    expect(due.stdout).toContain("If it lapses: Everything stops.");
    expect(JSON.parse(run("due", "--json").stdout)).toMatchObject({ exit_code: 1, total: 3, due: [{ id: "manual:lapsed", state: "expired" }], unverified: [{ id: "domain:example.com" }] });
  });

  it("writes no colour codes into a pipe", () => {
    run("add", "manual", "Lapsed", "--expires", "2020-01-01");
    const piped = spawnSync(process.execPath, [BIN, "due"], { encoding: "utf8", env: { ...env(), NO_COLOR: "" } });
    expect(piped.stdout).not.toContain("\u001b");
  });
});

describe.each(ERAS)("the built server over stdio, $era", ({ mode, negotiated }) => {
  it("serves the same session a host would have", async () => {
    const client = await connect(mode);
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(negotiated);
      expect(client.getServerVersion()).toMatchObject({ name: "use-by", version });
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["whats_due", "list_items", "check_items", "add_item", "update_item", "remove_item"]);

      const added = await call(client, "add_item", { kind: "manual", target: "Over a real pipe", expires: "2020-01-01" });
      expect(added.structuredContent).toMatchObject({ created: true, item: { id: "manual:over-a-real-pipe" } });
      const due = await call(client, "whats_due", { days: 30 });
      expect(due.structuredContent).toMatchObject({ total: 1, due: [{ state: "expired" }] });

      const refused = await call(client, "remove_item", { id: "manual:nope" });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toMatch(/no item manual:nope/);
      // The CLI and the server are two faces of one store.
      expect(run("list").stdout).toContain("Over a real pipe");
    } finally {
      await client.close();
    }
  });
});

describe("the process", () => {
  it("writes only protocol messages to stdout, and exits when stdin closes", async () => {
    const child = spawn(process.execPath, [BIN, "mcp"], { env: env(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));

    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
    };
    child.stdin.write(`${JSON.stringify(request)}\n`);
    await once(child.stdout, "data");
    // Closing stdin is the transport's shutdown signal. No kill, no timeout.
    child.stdin.end();
    const [code] = (await once(child, "exit")) as [number | null];

    expect(code).toBe(0);
    const lines = stdout.split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const text of lines) expect(JSON.parse(text)).toMatchObject({ jsonrpc: "2.0" });
    expect(stderr).toContain(`use-by ${version} on stdio`);
    // Starting and stopping wrote nothing.
    expect(existsSync(`${dir}/items.json`)).toBe(false);
  });

  // Two clients on one machine means two of these processes and one store.
  it("loses nothing when several server processes write at the same moment", async () => {
    const clients = await Promise.all(Array.from({ length: 6 }, () => connect("legacy")));
    const [reader] = clients;
    try {
      const results = await Promise.all(
        clients.flatMap((client, i) => [0, 1, 2].map((n) => call(client, "add_item", { kind: "manual", target: `from process ${i} number ${n}`, expires: "2030-01-01" }))),
      );
      expect(results.filter((result) => result.isError)).toEqual([]);
      if (!reader) throw new Error("no clients");
      const all = await call(reader, "list_items");
      expect((all.structuredContent as { items: unknown[] }).items.length).toBe(18);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});
