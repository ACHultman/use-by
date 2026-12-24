import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import * as z from "zod/v4";

import { draftItem, runChecks } from "./checkers/index.js";
import { KINDS, MAX_CONSEQUENCE, MAX_LABEL, MAX_LEAD_DAYS, MAX_TARGET, UserError, bySoonest, parseDate, toWire } from "./model.js";
import type { Net } from "./net.js";
import { addItem, removeItem, updateItem, type ItemStore } from "./store.js";
import { clean } from "./text.js";

/**
 * The dashboard: a page and a small JSON API on 127.0.0.1, for the person at
 * this machine and nobody else. A local web server is reachable by every web
 * page the user has open, so:
 *
 *   - It listens on 127.0.0.1 only.
 *   - The Host header must be this server's own address. That defeats DNS
 *     rebinding: a hostile page can point its own name at 127.0.0.1, but the
 *     browser then sends that name as Host.
 *   - Nothing answers without the session cookie, which is set by opening the
 *     address printed in the terminal. That address carries a random token.
 *   - A write must also come from this origin (the Origin header, which
 *     includes the port), carry a header a plain form cannot set, and be JSON.
 *   - No CORS headers, ever. The page loads nothing from anywhere else, and a
 *     Content-Security-Policy says so.
 */

const STATIC: Readonly<Record<string, { file: string; type: string }>> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "cache-control": "no-store",
} as const;

const MAX_BODY = 16_384;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const id = z.string().min(3).max(320);

const bodies = {
  add: z.strictObject({
    kind: z.enum(KINDS),
    target: z.string().min(1).max(MAX_TARGET),
    expires: date.optional(),
    label: z.string().max(MAX_LABEL).optional(),
    lead_days: z.number().int().min(0).max(MAX_LEAD_DAYS).optional(),
    if_lapsed: z.string().max(MAX_CONSEQUENCE).optional(),
  }),
  renew: z.strictObject({ id, expires: date }),
  remove: z.strictObject({ id }),
  check: z.strictObject({ ids: z.array(id).max(50).optional() }),
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface DashboardOptions {
  store: ItemStore;
  net: Net;
  /** 0, the default, lets the OS pick a free port. */
  port?: number;
  now?: () => Date;
}

export interface Dashboard {
  /** The address to open, with the token in it. */
  url: string;
  origin: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type, "content-length": Buffer.byteLength(body), ...extra });
  res.end(body);
}

const json = (res: ServerResponse, status: number, value: unknown): void => {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
};

function same(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "The request is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "The request body is not JSON.");
  }
}

export async function startDashboard({ store, net, port = 0, now = () => new Date() }: DashboardOptions): Promise<Dashboard> {
  const token = randomBytes(24).toString("base64url");
  const assets = new Map<string, Buffer>();
  for (const { file } of Object.values(STATIC)) {
    assets.set(file, await readFile(new URL(`./dashboard/${file}`, import.meta.url)));
  }
  let origins: string[] = [];
  let hosts: string[] = [];
  let cookieName = "use_by";

  const items = async () => {
    const at = now();
    return { as_of: at.toISOString(), items: (await store.list()).sort(bySoonest(at)).map((i) => toWire(i, at)) };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 1. The Host header has to be ours.
    if (!hosts.includes(req.headers.host ?? "")) throw new HttpError(421, "This server only answers to its own address.");
    let url: URL;
    try {
      url = new URL(req.url ?? "/", origins[0]);
    } catch {
      throw new HttpError(400, "That is not an address this server understands.");
    }
    // "//x" and "http://x/" are addresses of other hosts. Nothing here lives at one.
    if (url.origin !== origins[0]) throw new HttpError(400, "That is not an address this server understands.");
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "POST") throw new HttpError(405, "GET and POST only.");

    // 2. The way in: the address from the terminal. It sets the cookie and
    //    redirects, so the token does not stay in the address bar or history.
    const offered = url.searchParams.get("token");
    if (method === "GET" && url.pathname === "/" && offered !== null) {
      if (!same(offered, token)) throw new HttpError(403, "That token is not the one this run printed. Use the address from the terminal.");
      send(res, 303, "text/plain; charset=utf-8", "", {
        location: "/",
        "set-cookie": `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`,
      });
      return;
    }

    // 3. Everything else needs the cookie.
    const cookies = (req.headers.cookie ?? "").split(";").map((c) => c.trim().split("="));
    const presented = cookies.find(([name]) => name === cookieName)?.[1] ?? "";
    if (!same(presented, token)) {
      throw new HttpError(401, "Open the address use-by printed in the terminal. It carries the token for this run.");
    }

    // 4. A browser says where a request came from. Another site is never welcome.
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") throw new HttpError(403, "Cross-site requests are refused.");

    if (method === "GET") {
      const asset = STATIC[url.pathname];
      if (asset) {
        send(res, 200, asset.type, assets.get(asset.file) ?? "");
        return;
      }
      if (url.pathname === "/api/items") {
        json(res, 200, await items());
        return;
      }
      throw new HttpError(404, "There is nothing at that address.");
    }

    // 5. Writes: from this origin, with a header a form cannot send, as JSON.
    if (!origins.includes(req.headers.origin ?? "")) throw new HttpError(403, "Writes are accepted from the dashboard's own page only.");
    if (req.headers["x-use-by"] !== "1") throw new HttpError(403, "Writes need the X-Use-By header.");
    if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      throw new HttpError(415, "Writes have to be application/json.");
    }
    const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new HttpError(400, `Invalid request: ${clean(parsed.error.issues[0]?.message, 200)}.`);
      return parsed.data;
    };
    const body = await readJson(req);
    const at = now();
    switch (url.pathname) {
      case "/api/add": {
        const input = parse(bodies.add, body);
        const draft = draftItem(
          { kind: input.kind, target: input.target, expires: input.expires, label: input.label, leadDays: input.lead_days, consequence: input.if_lapsed },
          { cwd: process.cwd(), local: true },
        );
        const { item, created } = await addItem(store, draft, at);
        if (created && item.kind !== "manual") await runChecks(store, net, { ids: [item.id], now });
        json(res, 200, { created, id: item.id, ...(await items()) });
        return;
      }
      case "/api/renew": {
        const input = parse(bodies.renew, body);
        await updateItem(store, input.id, { expires: parseDate(input.expires) });
        json(res, 200, await items());
        return;
      }
      case "/api/remove": {
        const input = parse(bodies.remove, body);
        await removeItem(store, input.id);
        json(res, 200, await items());
        return;
      }
      case "/api/check": {
        const input = parse(bodies.check, body);
        await runChecks(store, net, { ids: input.ids, now });
        json(res, 200, await items());
        return;
      }
      default:
        throw new HttpError(404, "There is nothing at that address.");
    }
  };

  const server: Server = createHttpServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      // A sentence for the person; the details of a bug stay in the terminal.
      const known = error instanceof HttpError || error instanceof UserError;
      if (!known) console.error("use-by: unexpected error in the dashboard:", error);
      const status = error instanceof HttpError ? error.status : error instanceof UserError ? 400 : 500;
      const message = known ? error.message : "Something went wrong inside use-by. The details are in the terminal.";
      if (!res.headersSent) json(res, status, { error: message });
      else res.end();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // Loopback only. Not 0.0.0.0, not "localhost" (which can be both families).
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const bound = (server.address() as AddressInfo).port;
  hosts = [`127.0.0.1:${bound}`, `localhost:${bound}`];
  origins = hosts.map((h) => `http://${h}`);
  // Cookies ignore ports, so the name carries it: two dashboards do not log each other out.
  cookieName = `use_by_${bound}`;

  return {
    url: `${origins[0] ?? ""}/?token=${token}`,
    origin: origins[0] ?? "",
    port: bound,
    token,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
