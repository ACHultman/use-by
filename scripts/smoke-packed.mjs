#!/usr/bin/env node
// Pack the project the way npm would ship it, install the tarball somewhere
// clean, and use what got installed: --version through the bin shim, a real
// MCP session in both protocol eras, the CLI, and the dashboard. This is the test that notices a file
// missing from "files" in package.json. In Node, not bash, so it runs on Windows.
//
//   npm run smoke
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = fileURLToPath(new URL("..", import.meta.url));
const windows = process.platform === "win32";
// npm and the bin shims are .cmd files on Windows, which need a shell to start.
const run = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: "utf8", shell: windows, ...options });
const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const work = mkdtempSync(join(tmpdir(), `${name}-smoke-`));
try {
  // `npm pack` runs the prepare script, so the tarball is built from this source.
  const tarball = run("npm", ["pack", "--silent", "--pack-destination", work], { cwd: root }).trim().split(/\r?\n/).at(-1);
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "smoke", private: true }));
  run("npm", ["install", "--silent", "--no-audit", "--no-fund", `./${tarball}`], { cwd: work });

  const shim = join(work, "node_modules", ".bin", windows ? `${name}.cmd` : name);
  const reported = run(windows ? `"${shim}"` : shim, ["--version"]).trim();
  assert.equal(reported, version, "--version from the installed bin");

  const entry = join(work, "node_modules", name, "dist", "index.js");
  const env = { ...process.env, USE_BY_DATA_DIR: join(work, "data"), NO_COLOR: "1" };

  // The MCP face, in both protocol eras.
  for (const mode of [{ pin: "2026-07-28" }, "legacy"]) {
    const client = new Client({ name: "smoke", version: "0" }, { versionNegotiation: { mode } });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, "mcp"], env, stderr: "ignore" }));
    try {
      assert.deepEqual(client.getServerVersion()?.version, version);
      const added = await client.callTool({ name: "add_item", arguments: { kind: "manual", target: "From the tarball", expires: "2020-01-01" } });
      assert.notEqual(added.isError, true, JSON.stringify(added.content));
      const due = await client.callTool({ name: "whats_due", arguments: {} });
      assert.equal(due.structuredContent.due.length, 1);
      console.log(`ok: ${client.getNegotiatedProtocolVersion()} session against the installed package`);
    } finally {
      await client.close();
    }
  }

  // The CLI face, on the same store: the item the server added is due, and the exit code says so.
  const due = spawnSync(process.execPath, [entry, "due"], { encoding: "utf8", env });
  assert.equal(due.status, 1, due.stderr);
  assert.match(due.stdout, /From the tarball/);
  console.log("ok: the CLI sees what the server stored, and exits 1 because it is due");

  // The dashboard face. Its page, script and stylesheet are plain files that
  // have to be in the tarball; this is the only test that would notice them missing.
  const serve = spawn(process.execPath, [entry, "serve"], { env, stdio: ["ignore", "pipe", "inherit"] });
  try {
    const url = await new Promise((resolve, reject) => {
      let text = "";
      serve.stdout.setEncoding("utf8").on("data", (chunk) => {
        text += chunk;
        const found = /http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+/.exec(text);
        if (found) resolve(found[0]);
      });
      serve.once("exit", (code) => reject(new Error(`serve exited with ${code} before printing its address`)));
      setTimeout(() => reject(new Error("serve printed no address in 15 seconds")), 15_000).unref();
    });
    const entered = await fetch(url, { redirect: "manual" });
    assert.equal(entered.status, 303);
    const cookie = entered.headers.get("set-cookie").split(";")[0];
    const origin = new URL(url).origin;
    for (const path of ["/", "/app.js", "/style.css"]) {
      const response = await fetch(`${origin}${path}`, { headers: { cookie } });
      assert.equal(response.status, 200, path);
      assert.ok((await response.text()).length > 500, path);
    }
    const items = await (await fetch(`${origin}/api/items`, { headers: { cookie } })).json();
    assert.equal(items.items[0].label, "From the tarball");
    assert.equal((await fetch(`${origin}/api/items`)).status, 401);
    console.log("ok: the dashboard serves its page and the same store, and nothing without the token");
  } finally {
    serve.kill();
  }

  console.log(`ok: ${tarball} installs, reports ${reported}, and all three faces work`);
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
