import { createHash, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { connect as tlsConnect, type PeerCertificate } from "node:tls";
import { domainToASCII } from "node:url";

import { clean } from "./text.js";

/**
 * Every outbound connection this tool makes goes through this file, and the
 * hosts come from a config file, a command line or a model. So:
 *
 *   - A name is resolved once, the address is checked, and the connection is
 *     made to that address. Nothing resolves the name a second time, so a DNS
 *     answer that changes between the check and the connection (rebinding)
 *     has nothing to change.
 *   - Private, loopback, link-local, metadata and other special-purpose
 *     addresses are refused unless the person running the tool said
 *     --allow-internal. A model cannot say it.
 *   - HTTPS only, certificates verified, port 443 only.
 *   - Redirects are followed by hand, at most three, each one resolved and
 *     checked like the first request.
 *   - Every response has a size cap and every operation a deadline.
 *   - Requests to one host are spaced out, and answers that do not change by
 *     the minute are cached on disk.
 */

export type NetErrorCode = "blocked" | "dns" | "timeout" | "too_large" | "status" | "redirect" | "connect" | "protocol" | "invalid";

/** A failure with a message that is already a sentence. */
export class NetError extends Error {
  override name = "NetError";
  constructor(
    readonly code: NetErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

// Sources: IANA IPv4 and IPv6 Special-Purpose Address Registries (RFC 6890 and updates).
const SPECIAL: readonly [string, number, "ipv4" | "ipv6"][] = [
  ["0.0.0.0", 8, "ipv4"], // "this network"
  ["10.0.0.0", 8, "ipv4"], // private
  ["100.64.0.0", 10, "ipv4"], // carrier-grade NAT
  ["127.0.0.0", 8, "ipv4"], // loopback
  ["169.254.0.0", 16, "ipv4"], // link-local, including the 169.254.169.254 metadata address
  ["172.16.0.0", 12, "ipv4"], // private
  ["192.0.0.0", 24, "ipv4"], // IETF protocol assignments
  ["192.0.2.0", 24, "ipv4"], // documentation
  ["192.88.99.0", 24, "ipv4"], // 6to4 relay anycast
  ["192.168.0.0", 16, "ipv4"], // private
  ["198.18.0.0", 15, "ipv4"], // benchmarking
  ["198.51.100.0", 24, "ipv4"], // documentation
  ["203.0.113.0", 24, "ipv4"], // documentation
  ["224.0.0.0", 4, "ipv4"], // multicast
  ["240.0.0.0", 4, "ipv4"], // reserved, and broadcast
  ["::", 128, "ipv6"], // unspecified
  ["::1", 128, "ipv6"], // loopback
  ["::", 96, "ipv6"], // IPv4-compatible (deprecated): ::127.0.0.1
  ["::ffff:0:0:0", 96, "ipv6"], // IPv4-translated (SIIT): ::ffff:0:127.0.0.1
  ["64:ff9b::", 96, "ipv6"], // NAT64: an IPv4 address in disguise
  ["64:ff9b:1::", 48, "ipv6"], // local-use NAT64
  ["100::", 64, "ipv6"], // discard
  ["2001::", 23, "ipv6"], // IETF protocol assignments, including Teredo
  ["2001:db8::", 32, "ipv6"], // documentation
  ["2002::", 16, "ipv6"], // 6to4: an IPv4 address in disguise
  ["fc00::", 7, "ipv6"], // unique local, including fd00:ec2::254
  ["fe80::", 10, "ipv6"], // link-local
  ["fec0::", 10, "ipv6"], // site-local (deprecated)
  ["ff00::", 8, "ipv6"], // multicast
];

const special = new BlockList();
for (const [network, prefix, family] of SPECIAL) special.addSubnet(network, prefix, family);

/** True for an address this tool will not connect to by default. IPv4-mapped IPv6 is judged as the IPv4 address inside it. */
export function isSpecialAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return special.check(address, family === 6 ? "ipv6" : "ipv4");
}

export interface Resolved {
  address: string;
  family: 4 | 6;
}

export type LookupAll = (host: string) => Promise<{ address: string; family: number }[]>;

const systemLookup: LookupAll = (host) =>
  new Promise((resolve, reject) => {
    dnsLookup(host, { all: true, order: "verbatim" }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });

/**
 * A host name as the rest of this file may use it: lower case, ASCII
 * (internationalised names become punycode), no trailing dot, and made only of
 * the characters a host name can have. An IP literal passes through.
 */
export function normaliseHost(input: string): string {
  const trimmed = input.trim().toLowerCase().replace(/\.$/, "");
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (isIP(bare) !== 0) return bare;
  // Only dotted names reach here. "2130706433" and "0x7f.1" are also ways to
  // write 127.0.0.1 that a resolver accepts; they are not host names, so refuse them.
  const ascii = /^[\x20-\x7e]*$/.test(bare) ? bare : domainToASCII(bare);
  const label = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;
  const labels = ascii.split(".");
  // The same rule browsers use: a name whose last label is a number is an address, not a name.
  const numeric = /^(\d+|0x[0-9a-f]*)$/.test(labels.at(-1) ?? "");
  if (ascii.length === 0 || ascii.length > 253 || !labels.every((l) => label.test(l)) || numeric) {
    throw new NetError("invalid", `"${clean(input, 80)}" is not a host name.`);
  }
  return ascii;
}

export interface NetOptions {
  /** Allow private, loopback and link-local addresses. For people monitoring their own network. */
  allowInternal?: boolean;
  /** Directory for cached responses. Omit for no cache. */
  cacheDir?: string | undefined;
  /** Deadline for one operation: a lookup plus a handshake, or one HTTP exchange. */
  timeoutMs?: number;
  /** Minimum gap between two requests to the same host. */
  minIntervalMs?: number;
  userAgent?: string;
  now?: () => Date;
  // The rest exist for tests: a resolver with scripted answers, a private CA,
  // and a way to land connections for a "public" address on a local port.
  lookup?: LookupAll;
  ca?: string | Buffer;
  dial?: (address: string, port: number) => { host: string; port: number };
}

export interface FetchOptions {
  /** Refuse a body larger than this. */
  maxBytes: number;
  accept?: string;
  /** Serve from the disk cache when the stored answer is younger than this. */
  cacheTtlMs?: number;
}

export interface FetchResult {
  status: number;
  body: string;
  /** The URL that answered, after redirects. */
  url: string;
  fromCache: boolean;
}

export interface ChainCert {
  subject: string;
  issuer: string;
  /** ISO 8601 UTC. */
  notBefore: string;
  notAfter: string;
  selfSigned: boolean;
}

export interface TlsInfo {
  address: string;
  /** Leaf first, as far as the peer's chain could be followed. */
  chain: ChainCert[];
  /** Whether the leaf certificate covers the host that was asked for. */
  hostMatches: boolean;
  /** Names the leaf covers, for the message when it does not match. */
  names: string[];
  /** Node's verdict on the whole chain against the system roots, or null when it is trusted. */
  trustError: string | null;
  protocol: string;
}

const MAX_REDIRECTS = 3;
const MEMO_MS = 30_000;
const MAX_CHAIN = 12;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class Net {
  readonly allowInternal: boolean;
  readonly #options: NetOptions;
  readonly #timeoutMs: number;
  readonly #minIntervalMs: number;
  readonly #lookup: LookupAll;
  readonly #now: () => Date;
  /** Per host: when its queue next has room. This is the rate limit. */
  readonly #nextSlot = new Map<string, number>();
  /**
   * Responses fetched in the last half minute, so ten items on one product
   * cost one request. Short-lived on purpose: the MCP server and the
   * dashboard keep one Net for hours, and a later check must ask again.
   */
  readonly #memo = new Map<string, { at: number; result: Promise<FetchResult> }>();

  constructor(options: NetOptions = {}) {
    this.#options = options;
    this.allowInternal = options.allowInternal ?? false;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#minIntervalMs = options.minIntervalMs ?? 400;
    this.#lookup = options.lookup ?? systemLookup;
    this.#now = options.now ?? (() => new Date());
  }

  /**
   * Resolves a host once and returns one address it is acceptable to connect
   * to. The caller connects to that address; it must not resolve again.
   */
  async resolve(input: string): Promise<Resolved & { host: string }> {
    const host = normaliseHost(input);
    let candidates: { address: string; family: number }[];
    if (isIP(host) !== 0) candidates = [{ address: host, family: isIP(host) }];
    else {
      try {
        candidates = await this.#deadline(this.#lookup(host), `Looking up ${host}`);
      } catch (error) {
        if (error instanceof NetError) throw error;
        throw new NetError("dns", `${host} does not resolve (${clean((error as NodeJS.ErrnoException).code ?? "lookup failed", 40)}).`);
      }
    }
    const usable = candidates.filter((c) => isIP(c.address) !== 0);
    const allowed = this.allowInternal ? usable : usable.filter((c) => !isSpecialAddress(c.address));
    const chosen = allowed[0];
    if (!chosen) {
      if (usable.length === 0) throw new NetError("dns", `${host} does not resolve to an address.`);
      throw new NetError(
        "blocked",
        `${isIP(host) !== 0 ? host : `${host} resolves to ${clean(usable[0]?.address, 60)}, which`} is a private, loopback or otherwise internal address. ` +
          "I do not connect to those unless I am started with --allow-internal.",
      );
    }
    return { host, address: chosen.address, family: chosen.family === 6 ? 6 : 4 };
  }

  /** GET over HTTPS with every rule at the top of this file applied. */
  async get(url: string, options: FetchOptions): Promise<FetchResult> {
    const key = `${options.accept ?? ""} ${url}`;
    const now = Date.now();
    for (const [k, entry] of this.#memo) if (now - entry.at > MEMO_MS) this.#memo.delete(k);
    const running = this.#memo.get(key);
    if (running) return running.result;
    const result = this.#getUncached(url, options);
    this.#memo.set(key, { at: now, result });
    // A failure is not worth remembering; the next item may have better luck.
    result.catch(() => this.#memo.delete(key));
    return result;
  }

  async #getUncached(url: string, options: FetchOptions): Promise<FetchResult> {
    const cached = options.cacheTtlMs ? await this.#cacheRead(url, options.cacheTtlMs) : null;
    if (cached) return cached;
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const response = await this.#once(current, options);
      if (response.location === undefined) {
        const result: FetchResult = { status: response.status, body: response.body, url: current, fromCache: false };
        if (options.cacheTtlMs && response.status === 200) await this.#cacheWrite(url, result);
        return result;
      }
      let next: URL;
      try {
        next = new URL(response.location, current);
      } catch {
        throw new NetError("redirect", `${new URL(current).host} redirected somewhere that is not a URL.`);
      }
      // The scheme, port and address rules are applied to the new URL by the next #once.
      current = next.href;
    }
    throw new NetError("redirect", `${new URL(url).host} redirected more than ${MAX_REDIRECTS} times.`);
  }

  async #once(url: string, options: FetchOptions): Promise<{ status: number; body: string; location?: string }> {
    const target = new URL(url);
    if (target.protocol !== "https:") throw new NetError("blocked", `Refusing ${target.protocol}//${target.host}: only https is fetched.`);
    if (target.port !== "" && target.port !== "443") throw new NetError("blocked", `Refusing ${target.host}: only port 443 is fetched.`);
    if (target.username !== "" || target.password !== "") throw new NetError("blocked", "Refusing a URL with credentials in it.");
    const resolved = await this.resolve(target.hostname);
    await this.#turn(resolved.host);
    const to = this.#options.dial?.(resolved.address, 443) ?? { host: resolved.address, port: 443 };

    return this.#deadline(
      new Promise((resolve, reject) => {
        const req = request(
          {
            // Connect to the address that was checked. The name is only used
            // for SNI, certificate verification and the Host header.
            host: to.host,
            port: to.port,
            servername: isIP(resolved.host) === 0 ? resolved.host : undefined,
            path: `${target.pathname}${target.search}`,
            method: "GET",
            agent: false,
            ca: this.#options.ca,
            headers: {
              host: target.host,
              accept: options.accept ?? "application/json",
              // No compression, so the size cap is a cap on what is read and on what it becomes.
              "accept-encoding": "identity",
              "user-agent": this.#options.userAgent ?? "use-by (+https://github.com/ACHultman/use-by)",
            },
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const location = res.headers.location;
            if (status >= 300 && status < 400 && location !== undefined) {
              res.resume();
              req.destroy();
              resolve({ status, body: "", location });
              return;
            }
            const declared = Number(res.headers["content-length"]);
            if (Number.isFinite(declared) && declared > options.maxBytes) {
              req.destroy();
              reject(new NetError("too_large", `${target.host} sent more than ${options.maxBytes} bytes. That is more than I read.`));
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > options.maxBytes) {
                req.destroy();
                reject(new NetError("too_large", `${target.host} sent more than ${options.maxBytes} bytes. That is more than I read.`));
              } else chunks.push(chunk);
            });
            res.on("end", () => {
              resolve({ status, body: Buffer.concat(chunks).toString("utf8") });
            });
            res.on("error", (error) => {
              reject(new NetError("connect", `The connection to ${target.host} broke: ${clean(error.message, 120)}.`));
            });
          },
        );
        req.on("error", (error) => {
          reject(new NetError("connect", `Could not fetch from ${target.host}: ${clean(error.message, 120)}.`));
        });
        req.setTimeout(this.#timeoutMs, () => {
          req.destroy();
          reject(new NetError("timeout", `${target.host} did not answer within ${this.#timeoutMs / 1000} seconds.`));
        });
        req.end();
      }),
      `Fetching from ${target.host}`,
    );
  }

  /**
   * A TLS handshake and nothing else. The certificate is read whether or not
   * it verifies, because an expired or misissued certificate is the finding.
   * Nothing is sent after the handshake.
   */
  async tlsProbe(hostInput: string, port: number): Promise<TlsInfo> {
    const resolved = await this.resolve(hostInput);
    await this.#turn(resolved.host);
    const to = this.#options.dial?.(resolved.address, port) ?? { host: resolved.address, port };
    const named = isIP(resolved.host) === 0;
    return this.#deadline(
      new Promise<TlsInfo>((resolve, reject) => {
        const socket = tlsConnect({
          host: to.host,
          port: to.port,
          ...(named && { servername: resolved.host }),
          rejectUnauthorized: false,
          ca: this.#options.ca,
        });
        const fail = (error: NetError) => {
          socket.destroy();
          reject(error);
        };
        socket.setTimeout(this.#timeoutMs, () => {
          fail(new NetError("timeout", `${resolved.host}:${port} did not complete a TLS handshake within ${this.#timeoutMs / 1000} seconds.`));
        });
        socket.once("error", (error: Error) => {
          fail(new NetError("connect", `No TLS handshake with ${resolved.host}:${port}: ${clean(error.message, 120)}.`));
        });
        socket.once("secureConnect", () => {
          try {
            // In this order. Asking for the X509Certificate first makes
            // getPeerCertificate(true) return an empty object (Node 24).
            const leaf = socket.getPeerCertificate(true);
            const x509 = socket.getPeerX509Certificate();
            if (!x509 || !("raw" in leaf)) {
              fail(new NetError("protocol", `${resolved.host}:${port} completed a handshake without a certificate.`));
              return;
            }
            const chain: ChainCert[] = [];
            const seen = new Set<string>();
            let cert: PeerCertificate | undefined = leaf;
            while (cert && "raw" in cert && !seen.has(cert.fingerprint256) && chain.length < MAX_CHAIN) {
              seen.add(cert.fingerprint256);
              const issuerCert: PeerCertificate | undefined = (cert as { issuerCertificate?: PeerCertificate }).issuerCertificate;
              chain.push({
                subject: clean(cert.subject.CN ?? cert.subject.O ?? "", 100),
                issuer: clean(cert.issuer.CN ?? cert.issuer.O ?? "", 100),
                notBefore: new Date(cert.valid_from).toISOString(),
                notAfter: new Date(cert.valid_to).toISOString(),
                selfSigned: issuerCert !== undefined && "raw" in issuerCert && issuerCert.fingerprint256 === cert.fingerprint256,
              });
              cert = issuerCert;
            }
            const hostMatches = named ? x509.checkHost(resolved.host) !== undefined : x509.checkIP(resolved.host) !== undefined;
            const names = (x509.subjectAltName ?? "")
              .split(",")
              .map((n) => clean(n.replace(/^\s*(DNS|IP Address):/, ""), 80))
              .filter(Boolean)
              .slice(0, 6);
            const trustError = socket.authorized ? null : clean(String(socket.authorizationError), 80);
            const protocol = socket.getProtocol() ?? "unknown";
            socket.end();
            resolve({ address: resolved.address, chain, hostMatches, names, trustError, protocol });
          } catch (error) {
            fail(new NetError("protocol", `Could not read the certificate from ${resolved.host}:${port}: ${clean(error instanceof Error ? error.message : "", 120)}.`));
          }
        });
      }),
      `The handshake with ${resolved.host}:${port}`,
    );
  }

  /** Waits for this host's next slot. Requests to one host go out one at a time, spaced apart. */
  async #turn(host: string): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.#nextSlot.get(host) ?? 0);
    this.#nextSlot.set(host, slot + this.#minIntervalMs);
    if (slot > now) await sleep(slot - now);
  }

  async #deadline<T>(work: Promise<T>, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const limit = this.#timeoutMs + 2000;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new NetError("timeout", `${what} took longer than ${limit / 1000} seconds.`));
      }, limit);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  #cacheFile(url: string): string | null {
    const dir = this.#options.cacheDir;
    return dir ? join(dir, `${createHash("sha256").update(url).digest("hex").slice(0, 32)}.json`) : null;
  }

  async #cacheRead(url: string, ttlMs: number): Promise<FetchResult | null> {
    const file = this.#cacheFile(url);
    if (!file) return null;
    try {
      const entry = JSON.parse(await readFile(file, "utf8")) as { url?: unknown; at?: unknown; body?: unknown; finalUrl?: unknown };
      if (entry.url !== url || typeof entry.at !== "string" || typeof entry.body !== "string") return null;
      const age = this.#now().getTime() - Date.parse(entry.at);
      if (!(age >= 0 && age < ttlMs)) return null;
      return { status: 200, body: entry.body, url: typeof entry.finalUrl === "string" ? entry.finalUrl : url, fromCache: true };
    } catch {
      return null;
    }
  }

  /** Best effort. A cache that cannot be written costs a request next time, nothing else. */
  async #cacheWrite(url: string, result: FetchResult): Promise<void> {
    const file = this.#cacheFile(url);
    const dir = this.#options.cacheDir;
    if (!file || !dir) return;
    const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(temp, JSON.stringify({ url, at: this.#now().toISOString(), finalUrl: result.url, body: result.body }), { mode: 0o600 });
      await rename(temp, file);
    } catch {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  }
}

/** Parses a JSON body into an object, or says whose answer was not JSON. */
export function jsonObject(result: FetchResult): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(result.body);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // One message below for every kind of wrong.
  }
  throw new NetError("protocol", `${new URL(result.url).host} answered with something that is not a JSON object.`);
}
