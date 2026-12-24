import { createServer, type AddressInfo, type Server } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { tls } from "../src/checkers/tls.js";
import { Net, NetError } from "../src/net.js";
import { daysFromNow, internet, issue, type Internet, type Issued } from "./helpers.js";

/**
 * The TLS checker against real TLS servers with certificates made for the
 * test: one fine, one expired, one for another host, one behind a long chain
 * whose intermediate runs out first, one signed by nobody.
 */
describe("the tls checker", () => {
  let web: Internet;
  let net: Net;
  const now = new Date();
  const check = (target: string) => tls.check(tls.normalise(target, { cwd: "/", local: true }), { net, now });
  const day = (date: Date) => date.toISOString().slice(0, 10);

  beforeAll(async () => {
    web = await internet();
    const leaf = (name: string, issuer: Issued, notAfter: Date, names = [name]) => issue({ name, issuer, names, notAfter });

    await web.host("good.example", [await leaf("good.example", web.root, daysFromNow(60))]);
    await web.host("soon.example", [await leaf("soon.example", web.root, daysFromNow(5))]);
    await web.host("expired.example", [await leaf("expired.example", web.root, daysFromNow(-3))]);
    await web.host("wrong.example", [await leaf("somewhere-else.example", web.root, daysFromNow(60), ["somewhere-else.example", "*.else.example"])]);
    await web.host("both.example", [await leaf("somewhere-else.example", web.root, daysFromNow(-3))]);

    // root -> A -> B -> C -> leaf. B expires before the leaf does.
    const a = await issue({ name: "Intermediate A", issuer: web.root, ca: true, notAfter: daysFromNow(900) });
    const b = await issue({ name: "Intermediate B", issuer: a, ca: true, notAfter: daysFromNow(20) });
    const c = await issue({ name: "Intermediate C", issuer: b, ca: true, notAfter: daysFromNow(400) });
    await web.host("chain.example", [await leaf("chain.example", c, daysFromNow(90)), c, b, a]);

    const self = await issue({ name: "selfsigned.example", names: ["selfsigned.example"], notAfter: daysFromNow(60) });
    await web.host("selfsigned.example", [self]);
    await web.host("future.example", [await issue({ name: "future.example", issuer: web.root, names: ["future.example"], notBefore: daysFromNow(2), notAfter: daysFromNow(60) })]);
    net = new Net(web.net);
  });
  afterAll(async () => {
    await web.close();
  });

  it("reads the expiry of a healthy certificate and has nothing to complain about", async () => {
    const result = await check("good.example");
    expect(result.expires?.slice(0, 10)).toBe(day(daysFromNow(60)));
    expect(result.problems).toEqual([]);
    expect(result.summary).toMatch(/Issued by "use-by test root", valid to \d{4}-\d\d-\d\d\. 2 certificates in the chain, TLSv1\.3\./);
  });

  it("reports a certificate that is about to expire by its date alone", async () => {
    const result = await check("soon.example:443");
    expect(result.expires?.slice(0, 10)).toBe(day(daysFromNow(5)));
    expect(result.problems).toEqual([]);
  });

  it("reads an expired certificate instead of failing on it", async () => {
    const result = await check("expired.example");
    expect(Date.parse(result.expires ?? "")).toBeLessThan(now.getTime());
    expect(result.problems).toEqual([]);
  });

  it("says when the certificate is for a different host, and which", async () => {
    const result = await check("wrong.example");
    expect(result.problems).toEqual(["The certificate does not cover wrong.example. It is for somewhere-else.example, *.else.example."]);
  });

  it("reports the wrong host and the date together when a certificate is both", async () => {
    const result = await check("both.example");
    expect(Date.parse(result.expires ?? "")).toBeLessThan(now.getTime());
    expect(result.problems.join(" ")).toMatch(/does not cover both\.example/);
  });

  it("walks a long chain and reports the certificate that runs out first", async () => {
    const result = await check("chain.example");
    expect(result.expires?.slice(0, 10)).toBe(day(daysFromNow(20)));
    expect(result.summary).toMatch(/limited by "Intermediate B" in the chain\. 5 certificates in the chain/);
    expect(result.problems).toEqual([]);
  });

  it("says when nobody this machine trusts signed the chain", async () => {
    const result = await check("selfsigned.example");
    expect(result.expires?.slice(0, 10)).toBe(day(daysFromNow(60)));
    expect(result.problems).toEqual(["The chain is not trusted by this machine's roots (DEPTH_ZERO_SELF_SIGNED_CERT)."]);
  });

  it("says when a certificate is not valid yet", async () => {
    expect((await check("future.example")).problems.join(" ")).toMatch(/not valid until/);
  });

  it("puts a target in one spelling", () => {
    const n = (t: string) => tls.normalise(t, { cwd: "/", local: true });
    expect(n("Example.COM")).toBe("example.com:443");
    expect(n("https://example.com/path")).toBe("example.com:443");
    expect(n("mail.example.com:993")).toBe("mail.example.com:993");
    expect(n("[2606:4700::1111]:8443")).toBe("[2606:4700::1111]:8443");
    expect(() => n("example.com:99999")).toThrow(/not a port/);
    expect(() => n("exa mple.com")).toThrow(/not a host/);
  });

  it("gives up on a port that accepts the connection and never speaks TLS", async () => {
    const mute: Server = createServer(() => undefined);
    await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
    const port = (mute.address() as AddressInfo).port;
    web.dns.set("mute.example", ["93.184.216.99"]);
    const slow = new Net({ ...web.net, timeoutMs: 300, dial: () => ({ host: "127.0.0.1", port }) });
    await expect(slow.tlsProbe("mute.example", 443)).rejects.toMatchObject({ code: "timeout" });
    mute.close();
  });
});

/** No scripted resolver, no dial override: the real rules against a real loopback server. */
describe("the tls checker with nothing faked", () => {
  let web: Internet;
  let port: number;
  beforeAll(async () => {
    web = await internet();
    await web.host("localhost", [await issue({ name: "localhost", issuer: web.root, names: ["localhost", "127.0.0.1"], notAfter: daysFromNow(30) })]);
    const fakeAddress = web.dns.get("localhost")?.[0] ?? "";
    port = web.net.dial?.(fakeAddress, 443).port ?? 0;
  });
  afterAll(async () => {
    await web.close();
  });

  it("refuses a server on this machine by default", async () => {
    const strict = new Net({ timeoutMs: 2000 });
    await expect(strict.tlsProbe("127.0.0.1", port)).rejects.toThrow(/internal address.*--allow-internal/s);
    await expect(strict.tlsProbe("localhost", port)).rejects.toBeInstanceOf(NetError);
  });

  it("reads it when internal addresses were allowed", async () => {
    const open = new Net({ allowInternal: true, ca: web.root.pem, timeoutMs: 2000 });
    const result = await tls.check(`127.0.0.1:${port}`, { net: open, now: new Date() });
    expect(result.problems).toEqual([]);
    expect(result.expires?.slice(0, 10)).toBe(daysFromNow(30).toISOString().slice(0, 10));
  });
});
