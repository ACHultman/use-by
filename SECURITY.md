# Security

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: [Report a vulnerability](https://github.com/ACHultman/use-by/security/advisories/new). Please do not open a public issue for something exploitable.

Fixes land on `main` and in a new tagged release. Only the latest release is supported.

Things I would especially like to hear about: a way to make a check connect to an internal address without `--allow-internal`; a way for a web page to read from or write to the dashboard; a string from a registry, a certificate or a config file that comes out of the terminal, the dashboard or the issue as anything other than text; and any sequence of concurrent commands that loses an item.

## What this is

A command-line tool, an MCP server on stdio and a dashboard on 127.0.0.1, sharing one JSON file. It makes outbound HTTPS requests to IANA, domain registries, endoflife.date, the npm registry and GitHub, and TLS handshakes with the hosts you list. It runs no subprocesses, has no telemetry and takes no credentials. Its runtime dependencies are the MCP SDK and zod.

## What it defends against

The full list, with the test for each line, is in [docs/threat-model.md](docs/threat-model.md). In short:

- **Being used to reach your network.** Internal addresses are refused by default, a name is resolved once and the connection goes to the address that was checked, and redirects are re-checked.
- **Unbounded or hostile responses.** Size caps, deadlines, no compression, certificate verification.
- **Hostile text.** Everything fetched is cleaned of control characters, capped and quoted before a terminal, a browser, an issue or a model sees it.
- **Web pages attacking the dashboard.** Loopback only, `Host` and `Origin` checks, a per-run token, no CORS, a strict Content-Security-Policy.
- **Malformed input.** Tool arguments, config files and API bodies are validated against strict schemas with declared bounds. An unknown field is refused.
- **Lost writes.** A cross-process lock and atomic writes.

## What it does not defend against

- **Other programs running as you.** The store is a plain file. On Linux and macOS it is written with mode 0600 in a directory created 0700. Anything running as you can still read or edit it.
- **The model.** Summaries quote text from third parties. It is cleaned and marked as a quotation. A model can still be misled by it.
- **Your own allow-list.** With `--allow-internal` the tool connects to whatever the item list names.
- **The install path.** `npx github:ACHultman/use-by` clones this repository, installs its dependencies and runs the TypeScript compiler on your machine. Pin a release tag so you get what you reviewed. A tag can be moved by whoever controls the repository.
- **Being wrong.** A registry can publish a wrong date, endoflife.date is maintained by volunteers, and the table of GitHub Actions retirements is only as current as its review date. This tool is a reminder, not a guarantee.
