#!/usr/bin/env node
import { run } from "./cli.js";
import { SERVER_NAME } from "./server.js";

// One process, three faces. `use-by mcp` is the MCP server; `use-by serve`
// is the dashboard; everything else is a command that prints and exits.
const command = process.argv[2];
// Only the two that stay up take over the signals. Ctrl-C on anything else just stops it.
const stop =
  command === "serve" || command === "mcp"
    ? new Promise<void>((resolve) => {
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, resolve);
      })
    : undefined;

run(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  cwd: process.cwd(),
  color: process.stdout.isTTY && !process.env.NO_COLOR,
  now: () => new Date(),
  // The dashboard runs until a signal. The MCP server runs until stdin
  // closes, which the transport notices by itself; a signal just exits.
  ...(command === "serve" && stop && { until: stop }),
}).then(
  (code) => {
    // No process.exit(): it can cut off output still on its way down a pipe.
    process.exitCode = code;
    if (command === "mcp") void stop?.then(() => process.exit(0));
  },
  (error: unknown) => {
    console.error(`${SERVER_NAME}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
