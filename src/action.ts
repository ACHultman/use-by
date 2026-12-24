#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runChecks } from "./checkers/index.js";
import { loadConfig } from "./config.js";
import { githubTracker, syncIssue } from "./issue.js";
import { UserError, exitCodeFor, report } from "./model.js";
import { Net } from "./net.js";
import { renderReport } from "./render.js";
import { SERVER_VERSION } from "./server.js";
import { MemoryStore } from "./store.js";

/**
 * What action.yml runs. Reads the config file from the checked-out
 * repository, runs every check, and keeps one issue true. This file is the
 * only place in the project that holds a token, and it is the workflow's own.
 */
async function main(env: NodeJS.ProcessEnv): Promise<number> {
  // An empty input means "not given".
  const input = (name: string, fallback: string): string => (env[`INPUT_${name}`]?.trim() ?? "") || fallback;
  const config = resolve(env.GITHUB_WORKSPACE ?? process.cwd(), input("CONFIG", "use-by.json"));
  const label = input("LABEL", "use-by");
  const daysText = input("DAYS", "");
  if (daysText !== "" && !/^\d{1,4}$/.test(daysText)) throw new UserError(`The days input has to be a whole number, not "${daysText}".`);
  const days = daysText === "" ? undefined : Number(daysText);
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository } = env;
  if (!token || !repository) throw new UserError("GITHUB_TOKEN and GITHUB_REPOSITORY have to be set. In a workflow, pass `github-token: ${{ github.token }}`.");

  const now = new Date();
  const store = new MemoryStore(await loadConfig(config, now));
  const net = new Net({ cacheDir: join(env.RUNNER_TEMP ?? tmpdir(), "use-by-cache"), userAgent: `use-by/${SERVER_VERSION} (+https://github.com/ACHultman/use-by)` });
  await runChecks(store, net);
  const result = report(await store.list(), new Date(), days);
  const text = renderReport(result, { color: false });
  process.stdout.write(text);

  const tracker = githubTracker({ api: env.GITHUB_API_URL ?? "https://api.github.com", repository, token, fetch });
  const outcome = await syncIssue(result, tracker, label);
  const said = outcome.action === "none" ? "No issue is open and none is needed." : `Issue #${outcome.number}: ${outcome.action}.`;
  process.stdout.write(`\n${said}\n`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### use-by\n\n${said}\n\n\`\`\`\n${text}\`\`\`\n`);
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `due=${result.due.length}\nunverified=${result.unverified.length}\nissue=${outcome.action === "none" ? "" : outcome.number}\naction=${outcome.action}\n`);
  }
  const code = exitCodeFor(result);
  // Something due is what the issue is for; it is not a failed run. A check
  // that could not be done is: a monitor that fails quietly is the problem this tool exists for.
  if (code === 3) {
    process.stderr.write("::error::Some items could not be verified. The job fails so that somebody notices.\n");
    return 1;
  }
  return code === 1 && input("FAIL_WHEN_DUE", "false") === "true" ? 1 : 0;
}

main(process.env).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`::error::use-by: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
