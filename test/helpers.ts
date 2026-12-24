import { webcrypto } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Client } from "@modelcontextprotocol/client";
import "reflect-metadata";
import * as x509 from "@peculiar/x509";

import type { LookupAll, NetOptions } from "../src/net.js";

/**
 * The two protocol eras a server has to serve today. The SDK client defaults
 * to the 2025 handshake, so a test that does not ask for 2026-07-28 never
 * exercises it.
 */
export const ERAS = [
  { era: "2026-07-28", mode: { pin: "2026-07-28" }, negotiated: "2026-07-28" },
  { era: "the 2025 handshake", mode: "legacy", negotiated: "2025-11-25" },
] as const;

/** A throwaway directory, removed by the returned function. Tests never touch the real data directory. */
export function scratch(): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "use-by-test-"));
  return { dir, remove: () => { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } };
}

export interface ToolResult {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

export const textOf = (result: ToolResult): string => result.content.map((block) => block.text ?? "").join("\n");

export const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

// ---- certificates ------------------------------------------------------------

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
x509.cryptoProvider.set(webcrypto as never);

export interface Issued {
  name: string;
  pem: string;
  keyPem: string;
  keys: webcrypto.CryptoKeyPair;
}

const DAY = 86_400_000;
export const daysFromNow = (days: number): Date => new Date(Math.floor(Date.now() / 1000) * 1000 + days * DAY);

/**
 * Makes a certificate. With no issuer it signs itself. `ca` makes it able to
 * sign others. These are generated for every test run and never written to disk.
 */
export async function issue(options: {
  name: string;
  issuer?: Issued;
  ca?: boolean;
  names?: string[];
  notBefore?: Date;
  notAfter: Date;
}): Promise<Issued> {
  const keys = await webcrypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
  const signer = options.issuer ?? { name: options.name, keys };
  const extensions: x509.Extension[] = [
    new x509.BasicConstraintsExtension(options.ca ?? false, undefined, true),
    new x509.KeyUsagesExtension(
      // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment -- two flags of one enum
      options.ca ? x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign : x509.KeyUsageFlags.digitalSignature,
      true,
    ),
    await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    await x509.AuthorityKeyIdentifierExtension.create(signer.keys.publicKey),
  ];
  if (options.names) {
    extensions.push(new x509.SubjectAlternativeNameExtension(options.names.map((value) => ({ type: /^[\d.]+$/.test(value) ? "ip" : "dns", value }))));
  }
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: Buffer.from(webcrypto.getRandomValues(new Uint8Array(8))).toString("hex").replace(/^[89a-f]/, "1"),
    subject: `CN=${options.name}`,
    issuer: `CN=${signer.name}`,
    notBefore: options.notBefore ?? daysFromNow(-30),
    notAfter: options.notAfter,
    signingAlgorithm: ALG,
    publicKey: keys.publicKey,
    signingKey: signer.keys.privateKey,
    extensions,
  });
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", keys.privateKey)).toString("base64");
  // A throwaway key for a throwaway certificate, in memory only.
  const pem = (kind: string, body: string) => `-----BEGIN ${kind}-----\n${body.match(/.{1,64}/g)?.join("\n") ?? ""}\n-----END ${kind}-----\n`;
  const keyPem = pem("PRIVATE KEY", pkcs8);
  return { name: options.name, pem: cert.toString("pem"), keyPem, keys };
}

// ---- a pretend internet ------------------------------------------------------

export interface Reply {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  /** Hold the response this long, for timeout tests. */
  delayMs?: number;
}
export type Route = (path: string, req: IncomingMessage) => Reply;

export interface Internet {
  /** Options for a Net that sees this internet and nothing else. */
  net: NetOptions;
  /** "host path" for every request that reached a server, in order. */
  hits: string[];
  /** Every name that was looked up, in order. */
  lookups: string[];
  /** The address each name resolves to. Change it mid-test to act out a rebinding. */
  dns: Map<string, string[]>;
  root: Issued;
  /** Start a TLS server for one host with its own certificate chain. Returns the fake public address it lives at. */
  host(name: string, chain: Issued[], handler?: Route): Promise<string>;
  close(): Promise<void>;
}

/**
 * HTTPS servers on loopback that the code under test believes are public
 * hosts. Names resolve, through a scripted resolver, to public-looking
 * addresses; `dial` lands a connection for such an address on the local port
 * that plays it. The address rules run for real on the public-looking address.
 */
export async function internet(routes: Record<string, Route> = {}): Promise<Internet> {
  const root = await issue({ name: "use-by test root", ca: true, notAfter: daysFromNow(3650) });
  const servers: Server[] = [];
  const ports = new Map<string, number>();
  const dns = new Map<string, string[]>();
  const hits: string[] = [];
  const lookups: string[] = [];
  let next = 10;

  const host: Internet["host"] = async (name, chain, handler) => {
    const leaf = chain[0];
    if (!leaf) throw new Error("a host needs a certificate");
    const server = createHttpsServer({ key: leaf.keyPem, cert: chain.map((c) => c.pem.trim()).join("\n") }, (req: IncomingMessage, res: ServerResponse) => {
      const path = req.url ?? "/";
      hits.push(`${req.headers.host ?? ""} ${path}`);
      const reply = handler?.(path, req) ?? { status: 404, body: "{}" };
      const send = () => {
        res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
        res.end(reply.body ?? "");
      };
      if (reply.delayMs) setTimeout(send, reply.delayMs);
      else send();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const address = `93.184.216.${next++}`;
    ports.set(address, (server.address() as AddressInfo).port);
    dns.set(name, [address]);
    return address;
  };

  for (const [name, handler] of Object.entries(routes)) {
    await host(name, [await issue({ name, issuer: root, names: [name], notAfter: daysFromNow(365) })], handler);
  }

  const lookup: LookupAll = (name) => {
    lookups.push(name);
    const addresses = dns.get(name);
    if (!addresses) return Promise.reject(Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" }));
    return Promise.resolve(addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  };

  return {
    net: {
      lookup,
      ca: root.pem,
      minIntervalMs: 0,
      timeoutMs: 2000,
      dial: (address) => {
        const port = ports.get(address);
        // An address nothing plays: a closed port, so the test fails loudly instead of reaching the real network.
        return { host: "127.0.0.1", port: port ?? 1 };
      },
    },
    hits,
    lookups,
    dns,
    root,
    host,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise((resolve) => { s.closeAllConnections(); s.close(resolve); })));
    },
  };
}

/** The recorded answers of the services the checkers talk to, as routes. */
export function recordedRoutes(): Record<string, Route> {
  const json = (name: string): Reply => ({ body: fixture(name) });
  return {
    "data.iana.org": (path) => (path === "/rdap/dns.json" ? json("rdap-bootstrap.json") : { status: 404 }),
    "rdap.verisign.com": (path) => {
      if (path === "/com/v1/domain/github.com") return { body: fixture("rdap-github.com.json"), headers: { "content-type": "application/rdap+json" } };
      return { status: 404, body: "" };
    },
    "endoflife.date": (path) => (path === "/api/v1/products/nodejs" ? json("eol-nodejs.json") : { status: 404, body: "{}" }),
    "registry.npmjs.org": (path) => {
      if (path === "/request/latest") return json("npm-request.json");
      if (path === "/zod/latest") return json("npm-zod.json");
      return { status: 404, body: "{}" };
    },
    "api.github.com": (path) => (path === "/repos/ACHultman/too-loud/contents/.github/workflows" ? json("github-contents.json") : { status: 404, body: "{}" }),
    "raw.githubusercontent.com": (path) => {
      if (path === "/ACHultman/too-loud/HEAD/.github/workflows/ci.yml") return { body: fixture("workflow-old.yml") };
      if (path === "/ACHultman/too-loud/HEAD/.github/workflows/release.yml") return { body: fixture("workflow-current.yml") };
      return { status: 404, body: "" };
    },
  };
}
