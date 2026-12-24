#!/usr/bin/env node
// Builds an MCP Bundle (.mcpb): the compiled server, its runtime dependencies
// and a manifest, zipped. Hosts that install bundles take this file, and it is
// what the MCP Registry can point at for a server that is not on npm.
//
//   npm run mcpb            writes build/<name>-<version>.mcpb and build/server.json
//
// build/server.json is the committed server.json with the bundle's SHA-256
// filled in. It cannot be committed: it names the hash of a file built from
// the commit. Nothing is published; the release workflow attaches both files.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

// The packer is Anthropic's own CLI, pinned. It validates the manifest too.
const MCPB_CLI = "@anthropic-ai/mcpb@2.1.2";

const root = fileURLToPath(new URL("..", import.meta.url));
const windows = process.platform === "win32";
const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, stdio: "inherit", shell: windows });
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const registry = JSON.parse(readFileSync(join(root, "server.json"), "utf8"));

const out = join(root, "build");
const stage = join(out, "bundle");
const bundle = join(out, `${pkg.name}-${pkg.version}.mcpb`);

run("npm", ["run", "build"]);
rmSync(out, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(root, "dist"), join(stage, "dist"), { recursive: true });
for (const file of ["LICENSE", "README.md", "package-lock.json"]) cpSync(join(root, file), join(stage, file));
// Only what the runtime needs. No scripts, so nothing runs when the dependencies are installed.
const runtime = { name: pkg.name, version: pkg.version, license: pkg.license, type: pkg.type, engines: pkg.engines, dependencies: pkg.dependencies };
writeFileSync(join(stage, "package.json"), `${JSON.stringify(runtime, null, 2)}\n`);
run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stage);

// The manifest lists the tools. Ask the server, so the list cannot drift.
const { createServer } = await import(new URL("../dist/server.js", import.meta.url).href);
const { MemoryStore } = await import(new URL("../dist/store.js", import.meta.url).href);
const { Net } = await import(new URL("../dist/net.js", import.meta.url).href);
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "build-mcpb", version: "0" });
await Promise.all([createServer({ store: new MemoryStore(), net: new Net() }).connect(serverSide), client.connect(clientSide)]);
const { tools } = await client.listTools();
await client.close();

const manifest = {
  manifest_version: "0.3",
  name: pkg.name,
  display_name: registry.title,
  version: pkg.version,
  description: registry.description,
  author: { name: pkg.author },
  repository: { type: "git", url: registry.repository.url },
  homepage: pkg.homepage,
  support: pkg.bugs,
  license: pkg.license,
  keywords: pkg.keywords,
  server: {
    type: "node",
    entry_point: "dist/index.js",
    mcp_config: { command: "node", args: ["${__dirname}/dist/index.js", "mcp"] },
  },
  // The first sentence of each description is enough for an install dialog.
  tools: tools.map((tool) => ({ name: tool.name, description: tool.description.split(/(?<=\.)\s/)[0] })),
  compatibility: { runtimes: { node: pkg.engines.node } },
};
writeFileSync(join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

run("npx", ["-y", MCPB_CLI, "validate", join(stage, "manifest.json")]);
run("npx", ["-y", MCPB_CLI, "pack", stage, bundle]);
rmSync(stage, { recursive: true, force: true });

const sha256 = createHash("sha256").update(readFileSync(bundle)).digest("hex");
const [entry] = registry.packages;
if (!entry?.identifier.endsWith(`/v${pkg.version}/${pkg.name}-${pkg.version}.mcpb`)) {
  throw new Error(`server.json should point at the v${pkg.version} release file ${pkg.name}-${pkg.version}.mcpb.`);
}
entry.fileSha256 = sha256;
writeFileSync(join(out, "server.json"), `${JSON.stringify(registry, null, 2)}\n`);

console.log(`\n${bundle}\nsha256 ${sha256}\nbuild/server.json has that hash filled in. Nothing was published.`);
