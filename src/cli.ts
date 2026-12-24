import { join, resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { CHECKERS, draftItem, runChecks } from "./checkers/index.js";
import { loadConfig } from "./config.js";
import { startDashboard } from "./dashboard.js";
import { KINDS, UserError, bySoonest, exitCodeFor, parseDate, report, toWire, type Kind } from "./model.js";
import { Net, type NetOptions } from "./net.js";
import { renderList, renderReport } from "./render.js";
import { SERVER_NAME, SERVER_VERSION, createServer } from "./server.js";
import { FileStore, MemoryStore, StoreError, addItem, defaultDataDir, removeItem, updateItem, type ItemStore } from "./store.js";
import { clean, plural } from "./text.js";

export const HELP = `${SERVER_NAME} ${SERVER_VERSION}
Knows when your things expire and tells you before they do.

Usage:
  use-by add <kind> <target> [--expires YYYY-MM-DD] [--lead DAYS] [--if-lapsed TEXT] [--label TEXT]
  use-by check [id...] [--config FILE] [--days N] [--max-age MINUTES]
  use-by due [--days N]          what needs attention, from the last check. No network.
  use-by list [--kind KIND]      everything tracked
  use-by update <id> [--expires YYYY-MM-DD] [--lead DAYS] [--if-lapsed TEXT] [--label TEXT]
  use-by remove <id>
  use-by import <FILE>           copy a config file's items into the local store
  use-by serve [--port N]        the dashboard, on 127.0.0.1 only
  use-by mcp                     the MCP server, on stdio

Kinds:
  domain   ${CHECKERS.domain.targetHelp}
  tls      ${CHECKERS.tls.targetHelp}
  eol      ${CHECKERS.eol.targetHelp}
  npm      ${CHECKERS.npm.targetHelp}
  actions  ${CHECKERS.actions.targetHelp}
  manual   a name for something only you know the date of, with --expires

Options:
  --json             machine-readable output (check, due, list)
  --days N           ask about the next N days instead of each item's own lead time
  --allow-internal   let checks connect to private, loopback and link-local
                     addresses. Off by default. For monitoring your own network.
  --data-dir DIR     where the store is kept, for this run
  --version, --help

Exit codes (check, due):
  0  nothing is due
  1  something is expired, broken or due
  2  the command was wrong, or could not be carried out
  3  nothing is known to be due, but something could not be verified

Environment:
  USE_BY_DATA_DIR        Where the store is kept. An absolute path, or one
                         starting with ~/. Defaults to the XDG data directory,
                         or %LOCALAPPDATA% on Windows.
  USE_BY_ALLOW_INTERNAL  Set to 1 for --allow-internal. This is the only way
                         to set it for the MCP server besides the flag.
  NO_COLOR               Set to anything to turn colour off.

This tool never asks for and never stores a secret. It keeps the fact that
something expires, not the thing.

https://github.com/ACHultman/use-by
`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  color: boolean;
  now: () => Date;
  /** Test seams for the network layer. Never set by the real entry point. */
  net?: Partial<NetOptions>;
  /** Resolves when a long-running command (serve, mcp) should stop. */
  until?: Promise<void>;
}

class Usage extends UserError {
  override name = "Usage";
}

const OPTIONS = {
  json: { type: "boolean" },
  days: { type: "string" },
  "allow-internal": { type: "boolean" },
  "data-dir": { type: "string" },
  config: { type: "string" },
  "max-age": { type: "string" },
  expires: { type: "string" },
  lead: { type: "string" },
  "if-lapsed": { type: "string" },
  label: { type: "string" },
  kind: { type: "string" },
  port: { type: "string" },
  "no-check": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const satisfies ParseArgsConfig["options"];

type Flag = keyof typeof OPTIONS;

/** Which flags each command takes. A flag that does nothing is a mistake, so it is refused. */
const ALLOWED: Readonly<Record<string, readonly Flag[]>> = {
  add: ["expires", "lead", "if-lapsed", "label", "no-check", "allow-internal", "data-dir"],
  check: ["config", "days", "max-age", "json", "allow-internal", "data-dir"],
  due: ["days", "json", "data-dir"],
  list: ["kind", "json", "data-dir"],
  update: ["expires", "lead", "if-lapsed", "label", "data-dir"],
  remove: ["data-dir"],
  import: ["data-dir"],
  serve: ["port", "allow-internal", "data-dir"],
  mcp: ["allow-internal", "data-dir"],
};

function wholeNumber(value: string | undefined, name: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d{1,6}$/.test(value) || Number(value) > max) throw new Usage(`--${name} takes a whole number from 0 to ${max}, not "${clean(value, 20)}".`);
  return Number(value);
}

export async function run(argv: readonly string[], io: Io): Promise<number> {
  try {
    return await dispatch(argv, io);
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`${SERVER_NAME}: ${error.message} Try --help.\n`);
      return 2;
    }
    if (error instanceof UserError) {
      // Never 1: that means "something is due", and a cron job acts on it.
      io.err(`${SERVER_NAME}: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

async function dispatch(argv: readonly string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new Usage(clean((error as Error).message, 200).replace(/\.$/, "") + ".");
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.version) {
    io.out(`${SERVER_VERSION}\n`);
    return 0;
  }
  if (values.help || command === undefined || command === "help") {
    io.out(HELP);
    return 0;
  }
  const allowed = ALLOWED[command];
  if (!allowed) throw new Usage(`There is no command "${clean(command, 40)}".`);
  for (const flag of Object.keys(values) as Flag[]) {
    if (!allowed.includes(flag)) throw new Usage(`${command} does not take --${flag}.`);
  }

  const dataDir = values["data-dir"] ? defaultDataDir({ USE_BY_DATA_DIR: values["data-dir"] }) : defaultDataDir(io.env);
  const allowInternal = values["allow-internal"] === true || io.env.USE_BY_ALLOW_INTERNAL === "1";
  const store: ItemStore = new FileStore(dataDir);
  const net = () => new Net({ allowInternal, cacheDir: join(dataDir, "cache"), userAgent: `use-by/${SERVER_VERSION} (+https://github.com/ACHultman/use-by)`, now: io.now, ...io.net });
  const days = wholeNumber(values.days, "days", 3650);
  const lead = wholeNumber(values.lead, "lead", 3650);
  const one = (what: string): string => {
    const [value, extra] = rest;
    if (value === undefined) throw new Usage(`${command} needs ${what}.`);
    if (extra !== undefined) throw new Usage(`${command} takes one argument, and "${clean(extra, 40)}" is a second. Quote a name that has spaces in it.`);
    return value;
  };
  const show = (r: ReturnType<typeof report>): number => {
    const code = exitCodeFor(r);
    io.out(values.json ? `${JSON.stringify({ ...r, exit_code: code }, null, 2)}\n` : renderReport(r, io));
    return code;
  };

  switch (command) {
    case "add": {
      const [kind, target, extra] = rest;
      if (kind === undefined || target === undefined) throw new Usage("add needs a kind and a target, for example: use-by add domain example.com.");
      if (extra !== undefined) throw new Usage(`add takes a kind and one target, and "${clean(extra, 40)}" is a third word. Quote a name that has spaces in it.`);
      if (!(KINDS as readonly string[]).includes(kind)) throw new Usage(`"${clean(kind, 40)}" is not a kind. The kinds are ${KINDS.join(", ")}.`);
      const draft = draftItem(
        { kind: kind as Kind, target, expires: values.expires, leadDays: lead, consequence: values["if-lapsed"], label: values.label },
        { cwd: io.cwd, local: true },
      );
      const { item, created } = await addItem(store, draft, io.now());
      if (!created) {
        io.out(`Already tracked, nothing changed.\n${renderList([toWire(item, io.now())], io.now().toISOString(), io)}`);
        return 0;
      }
      if (item.kind !== "manual" && !values["no-check"]) await runChecks(store, net(), { ids: [item.id], now: io.now });
      const saved = (await store.list()).find((i) => i.id === item.id) ?? item;
      const wire = toWire(saved, io.now());
      io.out(`Tracking it.\n${renderList([wire], io.now().toISOString(), io)}`);
      if (wire.summary) io.out(`           ${wire.summary}\n`);
      for (const problem of wire.problems) io.out(`           ${problem}\n`);
      return 0;
    }
    case "check": {
      const target: ItemStore = values.config ? new MemoryStore(await loadConfig(resolve(io.cwd, values.config), io.now())) : store;
      const maxAge = wholeNumber(values["max-age"], "max-age", 10_080);
      const result = await runChecks(target, net(), { ids: rest, maxAgeMinutes: maxAge, now: io.now });
      if (result.missing.length > 0) throw new Usage(`There is no item ${result.missing.map((id) => clean(id, 80)).join(", ")}. Run use-by list to see the ids.`);
      return show(report(await target.list(), io.now(), days));
    }
    case "due":
      if (rest.length > 0) throw new Usage("due takes no arguments.");
      return show(report(await store.list(), io.now(), days));
    case "list": {
      if (rest.length > 0) throw new Usage("list takes no arguments.");
      if (values.kind !== undefined && !(KINDS as readonly string[]).includes(values.kind)) {
        throw new Usage(`"${clean(values.kind, 40)}" is not a kind. The kinds are ${KINDS.join(", ")}.`);
      }
      const at = io.now();
      const items = (await store.list())
        .filter((i) => values.kind === undefined || i.kind === values.kind)
        .sort(bySoonest(at))
        .map((i) => toWire(i, at));
      io.out(values.json ? `${JSON.stringify({ as_of: at.toISOString(), items }, null, 2)}\n` : renderList(items, at.toISOString(), io));
      return 0;
    }
    case "update": {
      const id = one("an id");
      if (values.expires === undefined && lead === undefined && values["if-lapsed"] === undefined && values.label === undefined) {
        throw new Usage("update needs something to change: --expires, --lead, --if-lapsed or --label.");
      }
      const item = await updateItem(store, id, {
        expires: values.expires === undefined ? undefined : parseDate(values.expires),
        leadDays: lead,
        consequence: values["if-lapsed"] === undefined ? undefined : clean(values["if-lapsed"], 300),
        label: values.label === undefined ? undefined : clean(values.label, 120),
      });
      io.out(`Updated.\n${renderList([toWire(item, io.now())], io.now().toISOString(), io)}`);
      return 0;
    }
    case "remove": {
      const id = one("an id");
      const removed = await removeItem(store, id);
      if (!removed) throw new StoreError(`There is no item ${clean(id, 80)}. Run use-by list to see the ids.`);
      io.out(`Stopped tracking ${clean(removed.label, 120)} (${clean(removed.id, 320)}).\n`);
      return 0;
    }
    case "import": {
      const items = await loadConfig(resolve(io.cwd, one("a config file")), io.now());
      let added = 0;
      for (const item of items) {
        const { created } = await addItem(store, item, io.now());
        if (created) added++;
      }
      io.out(`Imported ${plural(added, "item")}; ${items.length - added} already tracked. Run use-by check to verify them.\n`);
      return 0;
    }
    case "serve": {
      if (rest.length > 0) throw new Usage("serve takes no arguments.");
      const port = wholeNumber(values.port, "port", 65535);
      const dashboard = await startDashboard({ store, net: net(), port: port ?? 0, now: io.now });
      io.out(`The dashboard is at:\n\n  ${dashboard.url}\n\nIt listens on 127.0.0.1 only, and that address carries the token for this run. Ctrl-C stops it.\n`);
      await (io.until ?? new Promise<void>(() => undefined));
      await dashboard.close();
      return 0;
    }
    case "mcp": {
      if (rest.length > 0) throw new Usage("mcp takes no arguments.");
      const shared = net();
      // serveStdio reads the client's opening message and serves whichever
      // protocol era it speaks: 2026-07-28, or the 2025 initialize handshake.
      // It also closes when stdin does, which is how a client says goodbye.
      const handle = serveStdio(() => createServer({ store, net: shared, now: io.now }), {
        onerror: (error) => {
          io.err(`${SERVER_NAME}: ${error.message}\n`);
        },
      });
      // stdout belongs to the protocol. Anything for a human goes to stderr.
      io.err(`${SERVER_NAME} ${SERVER_VERSION} on stdio, store in ${dataDir}${allowInternal ? ", internal addresses allowed" : ""}\n`);
      if (io.until) {
        await io.until;
        await handle.close();
      }
      return 0;
    }
    default:
      throw new Usage(`There is no command "${clean(command, 40)}".`);
  }
}
