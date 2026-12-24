import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ACTION_RUNTIMES, RUNNER_RETIRED, SHUT_OFF } from "../src/checkers/actions-table.js";
import { DEFAULT_LEAD } from "../src/model.js";
import { SERVER_NAME, SERVER_VERSION } from "../src/server.js";

/**
 * One version number, written in five places. A release where they disagree
 * is a release nobody can pin, so the disagreement fails here first.
 */
const read = (name: string): string => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json")) as {
  name: string;
  version: string;
  mcpName: string;
  bin: Record<string, string>;
  repository: { url: string };
};
const lock = JSON.parse(read("package-lock.json")) as { name: string; version: string };
const registry = JSON.parse(read("server.json")) as {
  name: string;
  version: string;
  description: string;
  packages: { registryType: string; identifier: string; version: string }[];
};
/** "owner/repo", from the repository URL in package.json. */
const slug = /github\.com\/([^/]+\/[^/.]+)/.exec(pkg.repository.url)?.[1] ?? "";

describe("release metadata", () => {
  it("has one version: package.json, the lockfile, server.json and the server itself", () => {
    expect(SERVER_VERSION).toBe(pkg.version);
    expect(lock).toMatchObject({ name: pkg.name, version: pkg.version });
    expect(registry.version).toBe(pkg.version);
  });

  it("has one name: the package, its command and the server", () => {
    expect(SERVER_NAME).toBe(pkg.name);
    expect(Object.keys(pkg.bin)).toEqual([pkg.name]);
  });

  it("has a changelog entry for this version", () => {
    expect(read("CHANGELOG.md")).toContain(`## [${pkg.version}]`);
  });

  it("describes itself to the MCP Registry the way the registry requires", () => {
    expect(slug).not.toBe("");
    expect(registry.name).toBe(pkg.mcpName);
    expect(registry.name.toLowerCase()).toBe(`io.github.${slug.toLowerCase()}`);
    // The registry rejects descriptions over 100 characters.
    expect(registry.description.length).toBeLessThanOrEqual(100);
    expect(registry.packages).toEqual([
      {
        registryType: "mcpb",
        identifier: `https://github.com/${slug}/releases/download/v${pkg.version}/${pkg.name}-${pkg.version}.mcpb`,
        version: pkg.version,
        transport: { type: "stdio" },
      },
    ]);
  });

  it("audits with the same mcp-pedant release in CI and in `npm run pedant`", () => {
    // Dependabot moves the pin in the workflow. It cannot see the one in a script string.
    const inCi = /ACHultman\/mcp-pedant@(v[\d.]+)/.exec(read(".github/workflows/ci.yml"))?.[1];
    const inScript = /ACHultman\/mcp-pedant#(v[\d.]+)/.exec(read("package.json"))?.[1];
    expect(inCi).toBeTruthy();
    expect(inScript).toBe(inCi);
  });

  it("pins every install command in the README to this version's tag", () => {
    const specs = [...read("README.md").matchAll(new RegExp(`github:${slug}(#[\\w.-]+)?`, "g"))];
    expect(specs.length).toBeGreaterThan(0);
    // Not one left unpinned, and not a 40-character SHA: npm 10 cannot install those.
    expect(new Set(specs.map((match) => match[1]))).toEqual(new Set([`#v${pkg.version}`]));
  });

  it("pins the Action to this version's tag wherever a workflow example names it", () => {
    const uses = [...read("README.md").matchAll(new RegExp(`uses: ${slug}@(\\S+)`, "g")), ...read(".github/workflows/action-by-ref.yml").matchAll(new RegExp(`uses: ${slug}@(\\S+)`, "g"))];
    expect(uses.length).toBe(2);
    expect(new Set(uses.map((match) => match[1]))).toEqual(new Set([`v${pkg.version}`]));
  });

  it("says in the README what the code says", () => {
    const readme = read("README.md");
    const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen"];
    const actions = new Set(ACTION_RUNTIMES.map(([name]) => name)).size;
    expect(readme).toContain(`It knows ${words[actions]} \`actions/*\` actions by major version, ${words[SHUT_OFF.length]} versions GitHub switched off, and ${words[RUNNER_RETIRED.length]} runner images.`);
    expect(readme).toContain(`\`lead_days\` defaults to ${DEFAULT_LEAD.domain} for a domain, ${DEFAULT_LEAD.tls} for a certificate, ${DEFAULT_LEAD.eol} for an end of life and ${DEFAULT_LEAD.manual} for the rest.`);
    // Not an em dash anywhere in the prose.
    for (const file of ["README.md", "SECURITY.md", "CONTRIBUTING.md", "CHANGELOG.md", "docs/threat-model.md"]) expect(read(file), file).not.toContain("\u2014");
  });

  it("uses the config example from the README without complaint", async () => {
    const example = /```json\n(\{\n {2}"items": \[[\s\S]*?)```/.exec(read("README.md"))?.[1];
    expect(example).toBeTruthy();
    const { configSchema } = await import("../src/config.js");
    expect(configSchema.safeParse(JSON.parse(example ?? "")).success).toBe(true);
  });
});
