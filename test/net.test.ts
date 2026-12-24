import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Net, NetError, isSpecialAddress, normaliseHost } from "../src/net.js";
import { daysFromNow, internet, issue, scratch, type Internet } from "./helpers.js";

/**
 * The rules for leaving the machine. The hosts in these tests are TLS servers
 * on loopback that the code believes are public (see internet() in helpers);
 * the address checks run on the addresses the scripted resolver hands out.
 */

describe("which addresses are off limits", () => {
  it.each([
    "127.0.0.1", "127.8.9.1", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "0.0.0.0", "192.0.2.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1", "2001:db8::1",
    // An IPv4 address wearing IPv6: mapped, NAT64 and 6to4.
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "64:ff9b::7f00:1", "2002:7f00:1::",
    // The two older ways of doing the same: IPv4-compatible and IPv4-translated.
    "::127.0.0.1", "::10.0.0.1", "::ffff:0:127.0.0.1",
    "not an address",
  ])("refuses %s", (address) => {
    expect(isSpecialAddress(address)).toBe(true);
  });

  it.each(["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("allows %s", (address) => {
    expect(isSpecialAddress(address)).toBe(false);
  });
});

describe("what counts as a host name", () => {
  it("lower-cases, drops the trailing dot and converts international names", () => {
    expect(normaliseHost("Example.COM.")).toBe("example.com");
    expect(normaliseHost("bücher.example")).toBe("xn--bcher-kva.example");
    expect(normaliseHost("[::1]")).toBe("::1");
  });

  // Each of these is a way to write an address that is not a dotted quad.
  // A resolver would turn them into 127.0.0.1; they are refused before one sees them.
  it.each(["2130706433", "0x7f.1", "0x7f000001", "127.1", "example.com/path", "exa mple.com", "a..b", "-a.com", "", "user@example.com", "example.com:80"])(
    "refuses %j",
    (input) => {
      expect(() => normaliseHost(input)).toThrow(NetError);
    },
  );
});

describe("the network layer", () => {
  let web: Internet;
  let cache: { dir: string; remove: () => void };

  beforeEach(async () => {
    cache = scratch();
    web = await internet({
      "api.example": (path) => {
        if (path === "/big") return { body: "x".repeat(5000) };
        if (path === "/declared-big") return { body: "x".repeat(5000), headers: { "content-length": "5000" } };
        if (path === "/slow") return { body: "{}", delayMs: 4000 };
        if (path === "/to-internal") return { status: 302, headers: { location: "https://intranet.example/secret" } };
        if (path === "/to-metadata") return { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data/" } };
        if (path === "/to-http") return { status: 301, headers: { location: "http://api.example/plain" } };
        if (path === "/to-port") return { status: 301, headers: { location: "https://api.example:8443/admin" } };
        if (path === "/to-other") return { status: 307, headers: { location: "https://other.example/landed" } };
        if (path === "/loop") return { status: 302, headers: { location: "/loop" } };
        return { body: JSON.stringify({ path }) };
      },
      "other.example": () => ({ body: JSON.stringify({ ok: true }) }),
      "intranet.example": () => ({ body: "the secret" }),
    });
    // intranet.example has a server, but its name resolves to a private address.
    web.dns.set("intranet.example", ["10.0.0.5"]);
    web.dns.set("mixed.example", ["127.0.0.1", "93.184.216.10"]);
    web.dns.set("loopback.example", ["127.0.0.1", "::1"]);
  });
  afterEach(async () => {
    await web.close();
    cache.remove();
  });

  const net = (extra = {}) => new Net({ ...web.net, ...extra });
  const code = async (work: Promise<unknown>): Promise<string> => {
    try {
      await work;
    } catch (error) {
      if (error instanceof NetError) return error.code;
      throw error;
    }
    return "no error";
  };

  it("fetches over https from a public host", async () => {
    const result = await net().get("https://api.example/hello", { maxBytes: 1000 });
    expect(result).toMatchObject({ status: 200, body: '{"path":"/hello"}', fromCache: false });
    expect(web.hits).toEqual(["api.example /hello"]);
  });

  it("refuses a name that resolves to a private address, and says how to allow it", async () => {
    await expect(net().get("https://intranet.example/secret", { maxBytes: 1000 })).rejects.toThrow(/10\.0\.0\.5.*--allow-internal/s);
    expect(web.hits).toEqual([]);
  });

  it("refuses loopback, link-local and metadata addresses written as literals", async () => {
    for (const host of ["127.0.0.1", "[::1]", "169.254.169.254", "[::ffff:127.0.0.1]", "[fd00:ec2::254]"]) {
      expect(await code(net().get(`https://${host}/`, { maxBytes: 1000 }))).toBe("blocked");
    }
    expect(web.hits).toEqual([]);
  });

  it("connects to the public address when a name has both kinds, never the internal one", async () => {
    expect(await net().resolve("mixed.example")).toMatchObject({ address: "93.184.216.10" });
    expect(await code(net().resolve("loopback.example"))).toBe("blocked");
  });

  it("allows internal addresses only when the person running it said so", async () => {
    expect(await net({ allowInternal: true }).resolve("intranet.example")).toMatchObject({ address: "10.0.0.5" });
  });

  it("resolves a name once per connection and connects to the address it checked (DNS rebinding)", async () => {
    // The attacker's resolver: a public address for the check, loopback for whoever asks again.
    let asked = 0;
    const dialled: string[] = [];
    const rebinding = net({
      lookup: (name: string) => {
        web.lookups.push(name);
        asked++;
        return Promise.resolve([{ address: asked === 1 ? "93.184.216.10" : "127.0.0.1", family: 4 }]);
      },
      dial: (address: string, port: number) => {
        dialled.push(address);
        return web.net.dial?.(address, port) ?? { host: address, port };
      },
    });
    const result = await rebinding.get("https://api.example/once", { maxBytes: 1000 });
    expect(result.status).toBe(200);
    expect(web.lookups).toEqual(["api.example"]);
    expect(dialled).toEqual(["93.184.216.10"]);
    // The second request is a new connection and a new lookup, and that answer is refused on its own merits.
    expect(await code(rebinding.get("https://api.example/twice", { maxBytes: 1000 }))).toBe("blocked");
    expect(dialled).toEqual(["93.184.216.10"]);
    expect(web.hits).toEqual(["api.example /once"]);
  });

  it("follows a redirect to another public host, checking it like the first", async () => {
    const result = await net().get("https://api.example/to-other", { maxBytes: 1000 });
    expect(result).toMatchObject({ status: 200, url: "https://other.example/landed" });
    expect(web.lookups).toEqual(["api.example", "other.example"]);
  });

  it("does not follow a redirect to an internal host, the metadata address, plain http or another port", async () => {
    expect(await code(net().get("https://api.example/to-internal", { maxBytes: 1000 }))).toBe("blocked");
    expect(await code(net().get("https://api.example/to-metadata", { maxBytes: 1000 }))).toBe("blocked");
    expect(await code(net().get("https://api.example/to-http", { maxBytes: 1000 }))).toBe("blocked");
    expect(await code(net().get("https://api.example/to-port", { maxBytes: 1000 }))).toBe("blocked");
    expect(web.hits.filter((h) => h.startsWith("intranet"))).toEqual([]);
  });

  it("gives up on a redirect loop", async () => {
    expect(await code(net().get("https://api.example/loop", { maxBytes: 1000 }))).toBe("redirect");
    expect(web.hits.length).toBe(4);
  });

  it("only fetches https, on port 443, without credentials in the URL", async () => {
    expect(await code(net().get("http://api.example/", { maxBytes: 1000 }))).toBe("blocked");
    expect(await code(net().get("https://api.example:8443/", { maxBytes: 1000 }))).toBe("blocked");
    expect(await code(net().get("https://user:pw@api.example/", { maxBytes: 1000 }))).toBe("blocked");
    expect(web.hits).toEqual([]);
  });

  it("stops reading a body that is larger than the cap, declared or not", async () => {
    expect(await code(net().get("https://api.example/big", { maxBytes: 1000 }))).toBe("too_large");
    expect(await code(net().get("https://api.example/declared-big", { maxBytes: 1000 }))).toBe("too_large");
  });

  it("gives up on a host that does not answer in time", async () => {
    expect(await code(net({ timeoutMs: 300 }).get("https://api.example/slow", { maxBytes: 1000 }))).toBe("timeout");
  });

  it("verifies the certificate of what it fetches from", async () => {
    const stranger = await issue({ name: "another root", ca: true, notAfter: daysFromNow(10) });
    await web.host("forged.example", [await issue({ name: "forged.example", issuer: stranger, names: ["forged.example"], notAfter: daysFromNow(10) })], () => ({ body: "{}" }));
    expect(await code(net().get("https://forged.example/", { maxBytes: 1000 }))).toBe("connect");
  });

  it("says so when a name does not resolve", async () => {
    await expect(net().get("https://nowhere.example/", { maxBytes: 1000 })).rejects.toThrow(/nowhere\.example does not resolve \(ENOTFOUND\)/);
  });

  it("asks a host once for the same thing in one run", async () => {
    const one = net();
    await Promise.all([one.get("https://api.example/same", { maxBytes: 1000 }), one.get("https://api.example/same", { maxBytes: 1000 })]);
    expect(web.hits).toEqual(["api.example /same"]);
  });

  it("asks again once that answer is half a minute old, however long the process lives", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const one = net();
      await one.get("https://api.example/later", { maxBytes: 1000 });
      vi.setSystemTime(Date.now() + 31_000);
      await one.get("https://api.example/later", { maxBytes: 1000 });
      expect(web.hits).toEqual(["api.example /later", "api.example /later"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("serves from the disk cache until the answer is too old, and never caches a failure", async () => {
    let clock = new Date("2026-06-01T00:00:00Z");
    const fresh = () => net({ cacheDir: cache.dir, now: () => clock });
    const ttl = { maxBytes: 1000, cacheTtlMs: 3_600_000 };
    expect((await fresh().get("https://api.example/cached", ttl)).fromCache).toBe(false);
    expect((await fresh().get("https://api.example/cached", ttl)).fromCache).toBe(true);
    clock = new Date("2026-06-01T02:00:00Z");
    expect((await fresh().get("https://api.example/cached", ttl)).fromCache).toBe(false);
    expect(web.hits).toEqual(["api.example /cached", "api.example /cached"]);
    await fresh().get("https://api.example/to-internal", ttl).catch(() => undefined);
    await fresh().get("https://api.example/to-internal", ttl).catch(() => undefined);
    expect(web.hits.filter((h) => h.endsWith("/to-internal")).length).toBe(2);
  });

  it("spaces out requests to one host", async () => {
    const polite = net({ minIntervalMs: 150 });
    const started = Date.now();
    await Promise.all(["/a", "/b", "/c"].map((p) => polite.get(`https://api.example${p}`, { maxBytes: 1000 })));
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
  });
});
