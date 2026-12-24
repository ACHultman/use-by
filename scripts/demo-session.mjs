#!/usr/bin/env node
// Prints the MCP session shown in the README: the built server over stdio,
// driven by the SDK client, in one protocol era or the other.
//
//   USE_BY_DATA_DIR=$(mktemp -d) node scripts/demo-session.mjs [legacy]
//
// check_items goes to the real network.
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const mode = process.argv[2] === "legacy" ? "legacy" : { pin: "2026-07-28" };
const client = new Client({ name: "demo", version: "0" }, { versionNegotiation: { mode } });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, "mcp"], env: process.env, stderr: "ignore" }));

const info = client.getServerVersion();
console.log(`== ${info.name} ${info.version}, protocol ${client.getNegotiatedProtocolVersion()}`);
const { tools } = await client.listTools();
const hint = (a) => (a.readOnlyHint ? " (read-only)" : a.destructiveHint ? " (destructive)" : a.openWorldHint ? " (open world)" : "");
console.log(`tools: ${tools.map((t) => `${t.name}${hint(t.annotations ?? {})}`).join(", ")}`);

const calls = [
  ["add_item", { kind: "tls", target: "github.com" }],
  ["add_item", { kind: "eol", target: "nodejs@20" }],
  ["add_item", { kind: "manual", target: "Office lease", expires: "2027-01-31", lead_days: 60, if_lapsed: "We move out." }],
  ["add_item", { kind: "manual", target: "Deploy key", expires: "2027-06-01", label: `ghp_${"a1B2".repeat(9)}` }],
  ["add_item", { kind: "tls", target: "169.254.169.254" }],
  ["check_items", {}],
  ["whats_due", { days: 45 }],
  ["update_item", { id: "manual:office-lease", expires: "2029-01-31" }],
  ["remove_item", { id: "tls:169.254.169.254:443" }],
  ["remove_item", { id: "tls:169.254.169.254:443" }],
  ["add_item", { kind: "manual", target: "Lease", expire: "2027-01-31" }],
];
for (const [name, args] of calls) {
  console.log(`> ${name} ${JSON.stringify(args)}`);
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content.map((block) => block.text ?? "").join("\n");
    console.log(`${result.isError ? "[isError] " : ""}${text}`);
  } catch (error) {
    console.log(`[JSON-RPC error ${error.code}] ${error.message}`);
  }
}
await client.close();
