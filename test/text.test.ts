import { describe, expect, it } from "vitest";

import { clean, looksLikeSecret, markdownText } from "../src/text.js";

describe("cleaning text that came from somewhere else", () => {
  it("removes terminal escape sequences and other control characters", () => {
    expect(clean("ok\u001b[2J\u001b[31mred\u0007\u0000")).toBe("ok[2J[31mred");
    expect(clean("a\u009b31mb")).toBe("a31mb");
  });

  it("removes characters that reorder or hide text", () => {
    expect(clean("abc\u202egnp.exe\u2066\u200b\ufeff")).toBe("abcgnp.exe");
  });

  it("makes one line and cuts it to length without splitting a character", () => {
    expect(clean("one\r\ntwo\n\nthree\tfour")).toBe("one two three four");
    expect(clean("x".repeat(50), 10)).toBe(`${"x".repeat(9)}…`);
    expect(clean("😀😀😀😀", 3)).toBe("😀😀…");
  });

  it("turns anything that is not a string into nothing", () => {
    expect(clean(undefined)).toBe("");
    expect(clean({ toString: () => "x" })).toBe("");
  });
});

describe("text for an issue body", () => {
  it("leaves no markup, no HTML and no working mention", () => {
    const out = markdownText('<img src=x onerror=alert(1)> [click](http://evil) @octocat **bold** `code` | cell');
    expect(out).not.toMatch(/(?<!\\)[<>[\]()*`|]/);
    expect(out).not.toMatch(/@octocat/);
    expect(out).toContain("@\u2060octocat");
  });
});

describe("noticing a secret", () => {
  it.each([
    ["ghp_" + "a1B2".repeat(9), "a GitHub token"],
    ["key is sk-" + "abcDEF123456".repeat(3), "an API key"],
    ["AKIA" + "ABCDEFGHIJKLMNOP", "an AWS access key id"],
    [["-----BEGIN RSA", "PRIVATE KEY-----"].join(" "), "a private key"],
    // Built from pieces, like the others, so that secret scanners do not mistake a test for a leak.
    [["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcDEF123456ghiJKL"].join("."), "a JSON Web Token"],
    ["Zx9Qv7Lm2Kp4Rt6Yw8Bn1Cd3Fg5Hj0AsXe", "a key or token"],
  ])("%s", (text, what) => {
    expect(looksLikeSecret(text)).toBe(what);
  });

  it.each(["Passport", "Stripe API key (in 1Password)", "example.com", "ACHultman/careful-mcp-server", "/Users/adam/dev/some-long-directory-name/with-more", "nodejs@22", "a".repeat(64)])(
    "leaves %s alone",
    (text) => {
      expect(looksLikeSecret(text)).toBeNull();
    },
  );
});
