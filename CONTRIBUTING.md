# Contributing

## Running it

Node 22 or later.

```sh
npm install      # also builds dist/
npm run check    # lint, typecheck, tests, and a packed-tarball smoke test
npm run e2e      # the dashboard in Chromium (npx playwright install chromium, once)
npm run pedant   # audit the built MCP server with mcp-pedant
```

CI runs `check` on Linux (Node 22, 24, 26), macOS and Windows, the browser tests, an [mcp-pedant](https://github.com/ACHultman/mcp-pedant) audit at `--fail-on low` with `--probe-writes`, the config in this repository through the same code the Action runs, gitleaks over the whole history, and an install from git on npm 10, 11 and 12. A pull request needs all of it green.

`npm test` and `npm run e2e` touch neither the network nor your real data directory. Every test gets its own temp directory, and the network layer is handed a resolver that only knows the test's own servers. `npm run smoke` runs `npm install`, so it needs the registry.

## The tests, by level

- `test/text.test.ts`, `test/model.test.ts`, `test/render.test.ts`: the pure parts. Cleaning text, deciding what is due, the issue body, the issue's life against a fake tracker.
- `test/net.test.ts`: the rules for leaving the machine, against local TLS servers the code believes are public. `internet()` in `test/helpers.ts` explains the trick.
- `test/tls.test.ts`: the TLS checker against certificates generated for the run.
- `test/checkers.test.ts`: every checker against answers recorded from the real services, in `test/fixtures/`.
- `test/store.test.ts`: the data directory rules, the file on disk, stale locks, and eight processes writing at once.
- `test/server.test.ts`: the MCP server and an SDK client in one process, in both protocol eras.
- `test/cli.test.ts`: the CLI in-process, with a fixed clock and the recorded internet.
- `test/dashboard.test.ts`: the dashboard's HTTP rules, from the point of view of things that are not its page.
- `test/stdio.test.ts`: the compiled binary as a child process. Arguments, stdout, exit codes, exit on end-of-file, six servers writing at once.
- `e2e/dashboard.spec.ts`: the page in a browser, light and dark, with axe. It also writes the screenshots in `docs/screenshots/`.
- `scripts/smoke-packed.mjs`: `npm pack`, install the tarball, use all three faces of what was installed.
- `test/release.test.ts`: the version and the name agree everywhere they are written, and the README's numbers match the code.

## Adding a checker

1. Write an object that satisfies `Checker` in `src/checkers/types.ts`. `src/checkers/npm.ts` is the shortest one to copy.
2. Add the kind to `KINDS`, `DEFAULT_LEAD` and `DEFAULT_CONSEQUENCE` in `src/model.ts`, and register the checker in `src/checkers/index.ts`.
3. Reach the network only through `ctx.net`. Give every request a `maxBytes`. Pass every string you did not write through `clean()` and put it in quotation marks.
4. No credentials. If a check cannot be done without one, it is a manual item.
5. Record a real answer into `test/fixtures/`, add a route for it in `recordedRoutes()`, and test the good answer, the missing thing, the broken answer and a hostile string.
6. Say in the README's table what the checker cannot tell you.

`scripts/demo-session.mjs` prints the MCP session in the README. The first screen of the README is the CLI's real output; if you change what it prints, run it again and paste what it says.

## Changing a tool, a flag or the config file

They are the public interface. A change goes in `CHANGELOG.md` under "Changed". A limit belongs in the schema, not only in the handler. A failure the caller can fix is a sentence that says what would be right: an `isError` result for a model, exit code 2 for a person.

## The Actions table

`src/checkers/actions-table.ts` is knowledge, not a lookup. Every row needs a date and a link to where GitHub said it. When you add rows or confirm the table is still right, move `REVIEWED` to that day.

## A useful bug report

The version (`use-by --version`), Node version, operating system, the command or tool call that went wrong with its arguments, and what came back. For the MCP server, the client too.

## Releasing

1. Bump `version` in `package.json` (`npm version --no-git-tag-version <x.y.z>` also updates the lockfile) and in `server.json`, in all three places it appears there.
2. Move the "Unreleased" notes in `CHANGELOG.md` under the new version, with the date.
3. Update the pinned tag in the README. `test/release.test.ts` fails if any of these disagree. It also fails if Dependabot has moved the mcp-pedant pin in `ci.yml` and the `pedant` script in `package.json` has not followed.
4. Tag `vX.Y.Z` on `main` and publish a GitHub Release from the changelog entry.

Publishing the release runs `.github/workflows/release.yml`, which checks the tag against `package.json`, runs `npm run check`, builds the MCP Bundle and attaches it and its `server.json` to the release. Nothing is published to npm or to the MCP Registry.
