# use-by

[![CI](https://github.com/ACHultman/use-by/actions/workflows/ci.yml/badge.svg)](https://github.com/ACHultman/use-by/actions/workflows/ci.yml)

Knows when your things expire and tells you before they do.

A demo of mine was broken for four months. An API it called had been retired and a key had expired, and nothing told me. This is the general answer to that: one local list of the boring things that lapse quietly. Some of them a machine can check: a domain registration, a TLS certificate, a runtime's end of life, a deprecated package, a retired GitHub Action. Some only you know: a passport, a lease, a key somebody rotates by hand. They go in the same list and come out as one answer, soonest first, with what happens if each one lapses.

```sh
npx -y github:ACHultman/use-by#v0.1.0 add tls example.com
```

Node 22 or later. npm 12 needs `--allow-git=root` after `-y`. It is not on npm. It needs no account and no credentials, and it never asks for or stores a secret: it keeps the fact that a key expires, not the key.

## What it does

I added eight things and asked what needs attention in the next 45 days. This is the output from 2026-12-24. The lease is made up. Everything else is what the network said.

```
$ use-by add domain github.io
$ use-by add tls github.com
$ use-by add tls wrong.host.badssl.com
$ use-by add eol nodejs@20
$ use-by add eol nodejs@22
$ use-by add npm request
$ use-by add actions ACHultman/shoppies
$ use-by add manual "Office lease" --expires 2027-01-31 --lead 60 --if-lapsed "We move out. Notice to renew is 30 days."
$ use-by due --days 45
6 things need attention (expired, broken, or expiring in the next 45 days). 8 items tracked.

  EXPIRED  2023-06-14  expired 1289 days ago  GitHub Actions in ACHultman/shoppies
           node.js.yml:23: actions/checkout@v2 declares the node12 runtime, which GitHub's runners no longer have. Since 2023-06-14.
           node.js.yml:25: actions/setup-node@v2 declares the node12 runtime, which GitHub's runners no longer have. Since 2023-06-14.
           1 workflow file, 2 action references.
           If it lapses: The step fails, or runs on a Node version the action was not written for.
           actions:ACHultman/shoppies, verified just now

  EXPIRED  2026-04-30  expired 238 days ago   nodejs 20 end of life
           nodejs 20 (LTS) reaches end of life on 2026-04-30. Active support ends 2024-10-22. Latest is 20.20.2.
           If it lapses: No more security fixes for this version.
           eol:nodejs@20, verified just now

  PROBLEM  2027-03-01  in 67 days             TLS certificate for wrong.host.badssl.com
           The certificate does not cover wrong.host.badssl.com. It is for *.badssl.com, badssl.com.
           Issued by "YR2", valid to 2027-03-01. 4 certificates in the chain, TLSv1.2.
           If it lapses: Browsers and API clients refuse the connection.
           tls:wrong.host.badssl.com:443, verified just now

  PROBLEM              no date                npm package request
           Deprecated by its maintainer, who says: "request has been deprecated, see https://github.com/request/request/issues/3142"
           request@2.88.2 is deprecated.
           If it lapses: The package is unmaintained. Installs warn, and nothing gets fixed.
           npm:request, verified just now

  DUE      2027-01-27  in 34 days             TLS certificate for github.com
           Issued by "Sectigo Public Server Authentication CA DV E36", valid to 2027-01-27. 4 certificates in the chain, TLSv1.3.
           If it lapses: Browsers and API clients refuse the connection.
           tls:github.com:443, verified just now

  DUE      2027-01-31  in 37 days             Office lease
           If it lapses: We move out. Notice to renew is 30 days.
           manual:office-lease, not machine-checked: the date is the one you gave
$ echo $?
1
```

`due` reads the local list and touches no network. `check` verifies everything again first. Both exit 0 when nothing is due, 1 when something is, and 3 when nothing is known to be due but something could not be verified. That last one matters: a monitor that fails quietly is the problem this tool exists for.

## Three faces, one store

The store is one JSON file in your data directory. The CLI, the MCP server and the dashboard are separate processes that read and write it, under a cross-process lock, with atomic writes. A test starts eight processes that write at once and counts what is left.

### The command line

```
use-by add <kind> <target> [--expires YYYY-MM-DD] [--lead DAYS] [--if-lapsed TEXT] [--label TEXT]
use-by check [id...] [--config FILE] [--days N] [--max-age MINUTES]
use-by due [--days N]
use-by list [--kind KIND]
use-by update <id> [--expires YYYY-MM-DD] [--lead DAYS] [--if-lapsed TEXT] [--label TEXT]
use-by remove <id>
use-by import <FILE>
use-by serve [--port N]
use-by mcp
```

`check`, `due` and `list` take `--json`. Adding the same thing twice changes nothing. A renewal of a manual item is `update <id> --expires <new date>`; a renewal of anything else shows up at the next `check`. For cron:

```sh
17 7 * * *  use-by check >/dev/null || use-by due | mail -s "use-by" you@example.com
```

Colour is used on a terminal and never in a pipe. `NO_COLOR` turns it off.

### The MCP server

`use-by mcp` is an MCP server on stdio, so an agent can answer "is anything about to expire?" and add things when you mention them.

```json
{
  "mcpServers": {
    "use-by": {
      "command": "npx",
      "args": ["-y", "--allow-git=root", "github:ACHultman/use-by#v0.1.0", "mcp"]
    }
  }
}
```

| Tool | What it does | Annotations |
| --- | --- | --- |
| `whats_due` | What is expired, broken or expiring, soonest first, with what happens. Local list only. | read-only |
| `list_items` | Everything tracked. | read-only |
| `check_items` | Runs the checks and records the results. | writes, not destructive, idempotent, open world |
| `add_item` | Tracks one more thing. The same call twice changes nothing. | writes, not destructive, idempotent |
| `update_item` | Changes a label, lead time or consequence, or gives a manual item a new date. | writes, destructive (it overwrites), idempotent |
| `remove_item` | Stops tracking one thing. | writes, destructive, idempotent |

Every input schema is strict, every parameter is described, every limit is in the schema. There is one resource, `use-by://items`, and one prompt, `expiry-review`. It serves protocol 2026-07-28 and the 2025 `initialize` handshake from one factory. It scores 100 on [mcp-pedant](https://github.com/ACHultman/mcp-pedant) at `--fail-on low --probe-writes`, and CI holds it there.

A session, driven by the SDK client over stdio. It is the same in both protocol eras:

```
== use-by 0.1.0, protocol 2026-07-28
tools: whats_due (read-only), list_items (read-only), check_items (open world), add_item, update_item (destructive), remove_item (destructive)
> add_item {"kind":"tls","target":"github.com"}
Tracking UNKNOWN no date TLS certificate for github.com [tls:github.com:443]. It has no date until it is checked: call check_items.
> add_item {"kind":"eol","target":"nodejs@20"}
Tracking UNKNOWN no date nodejs 20 end of life [eol:nodejs@20]. It has no date until it is checked: call check_items.
> add_item {"kind":"manual","target":"Office lease","expires":"2027-01-31","lead_days":60,"if_lapsed":"We move out."}
Tracking DUE 2027-01-31 (in 37 days) Office lease [manual:office-lease].
> add_item {"kind":"manual","target":"Deploy key","expires":"2027-06-01","label":"ghp_a1B2a1B2a1B2a1B2a1B2a1B2a1B2a1B2a1B2"}
[isError] The label looks like it contains a GitHub token. I keep the fact that something expires, never the thing itself. Describe it instead, for example "Stripe API key (in 1Password)".
> add_item {"kind":"tls","target":"169.254.169.254"}
Tracking UNKNOWN no date TLS certificate for 169.254.169.254 [tls:169.254.169.254:443]. It has no date until it is checked: call check_items.
> check_items {}
Checked 3 items.
EXPIRED 2026-04-30 (expired 238 days ago) nodejs 20 end of life [eol:nodejs@20]
  nodejs 20 (LTS) reaches end of life on 2026-04-30. Active support ends 2024-10-22. Latest is 20.20.2.
OK 2027-01-27 (in 34 days) TLS certificate for github.com [tls:github.com:443]
  Issued by "Sectigo Public Server Authentication CA DV E36", valid to 2027-01-27. 4 certificates in the chain, TLSv1.3.
UNKNOWN no date TLS certificate for 169.254.169.254 [tls:169.254.169.254:443]
  Could not check: 169.254.169.254 is a private, loopback or otherwise internal address. I do not connect to those unless I am started with --allow-internal.
> whats_due {"days":45}
3 items of 4 expired, broken or expiring in the next 45 days:
EXPIRED 2026-04-30 (expired 238 days ago) nodejs 20 end of life [eol:nodejs@20]
  If it lapses: No more security fixes for this version.
DUE 2027-01-27 (in 34 days) TLS certificate for github.com [tls:github.com:443]
  If it lapses: Browsers and API clients refuse the connection.
DUE 2027-01-31 (in 37 days) Office lease [manual:office-lease]
  If it lapses: We move out.
Not verified, so unknown: tls:169.254.169.254:443. Try check_items.
> update_item {"id":"manual:office-lease","expires":"2029-01-31"}
Updated OK 2029-01-31 (in 768 days) Office lease [manual:office-lease]
> remove_item {"id":"tls:169.254.169.254:443"}
Removed UNKNOWN no date TLS certificate for 169.254.169.254 [tls:169.254.169.254:443]
  Could not check: 169.254.169.254 is a private, loopback or otherwise internal address. I do not connect to those unless I am started with --allow-internal.
> remove_item {"id":"tls:169.254.169.254:443"}
[isError] There is no item tls:169.254.169.254:443. Call list_items to see the ids that exist.
> add_item {"kind":"manual","target":"Lease","expire":"2027-01-31"}
[isError] Input validation error: Invalid arguments for tool add_item: Unrecognized key: "expire"
```

Two things a model cannot do. It cannot make the server connect to an internal address: that is a flag on the process, not a tool argument. And it cannot point the `actions` checker at a path on your machine: over MCP that checker takes `owner/name` only.

### The dashboard

`use-by serve` prints an address on 127.0.0.1 with a token for that run in it, and serves one page: what needs attention, a timeline of the next twelve months, everything tracked with when it was last verified, and a form to add things.

![The dashboard in its light colour scheme](docs/screenshots/dashboard-light.png)

There is a [dark one](docs/screenshots/dashboard-dark.png) too. The screenshots are taken by the browser tests, which also run [axe](https://github.com/dequelabs/axe-core) against the page in both schemes. One row has HTML in its name on purpose: it is shown as the characters it is made of.

The page is static: one HTML file, one script, one stylesheet, no framework, no build step, and no request to anywhere but the server that served it.

## The checkers, and where each one stops

| Kind | Target | Where the date comes from | What it cannot tell you |
| --- | --- | --- | --- |
| `domain` | `example.com` | The registry's RDAP service, found through IANA's bootstrap file. | Whether auto-renew is on, or whether the card behind it still works. Track that as a manual item. Registries with no RDAP service (`.de`, `.co`, `.me`, `.us` and others) or with no expiry in it (`.gov.uk`) cannot be checked at all, and the tool says so. `.io` works through a hard-coded address, because its registry runs RDAP without being in the bootstrap file. |
| `tls` | `example.com`, `mail.example.com:993` | A real TLS handshake. The date is the earliest `notAfter` in the chain, not only the leaf's. | Anything behind STARTTLS (port 25, 587). Whether the certificate will be renewed. It reports a certificate for the wrong host and a chain your machine does not trust as problems; it does not check revocation. |
| `eol` | `nodejs@22`, `python@3.11` | The [endoflife.date](https://endoflife.date) API. | Which version you actually run. You tell it. The data is maintained by volunteers and dates move, which is the reason to check and not write it down once. |
| `npm` | `request`, `left-pad@1.3.0` | The `deprecated` field of one version on the npm registry. | Anything about your lockfile or your transitive dependencies. A deprecation has no date, so this is a problem or nothing. |
| `actions` | `owner/name`, or `./` for a checkout | The repository's workflow files, read line by line, against a table of what GitHub has retired. | Third-party actions. Workflows assembled from expressions. It knows fourteen `actions/*` actions by major version, three versions GitHub switched off, and seven runner images. A commit pin is judged by the version in the comment after it. Without a token GitHub allows 60 requests an hour for each address. |
| `manual` | a name | You. | Whether the date is right. |

The `actions` table is the one part that is knowledge and not a lookup. Every row has a date and a link to where GitHub said it, the table has a review date, and a year after that date the checker says in every result that its table is old.

A checker is one object with four members: `normalise`, `label`, `check` and a line of help. [`src/checkers/types.ts`](src/checkers/types.ts) is the interface and [`src/checkers/npm.ts`](src/checkers/npm.ts) is the shortest example. A checker reads, needs no credential, and reaches the network only through the guarded layer described below.

When a check fails, the last known date is kept and shown with its age. A failed check is never a quiet success.

## The config file

For a team, the list lives in the repository as `use-by.json`. `check --config` reads it and keeps nothing; `import` copies it into your local store.

```json
{
  "items": [
    { "kind": "domain", "target": "example.com", "lead_days": 45, "if_lapsed": "The site and all our email stop." },
    { "kind": "tls", "target": "api.example.com" },
    { "kind": "eol", "target": "nodejs@22", "lead_days": 120 },
    { "kind": "actions", "target": "." },
    { "kind": "manual", "target": "Apple developer programme", "expires": "2027-06-12", "lead_days": 30, "if_lapsed": "The app leaves the store." },
    { "kind": "manual", "target": "Stripe restricted key (rotated by hand, in 1Password)", "expires": "2027-03-01", "if_lapsed": "Checkout stops taking payments." }
  ]
}
```

`kind` and `target` are required. `expires` is required for `manual` and refused for everything else. `lead_days` defaults to 30 for a domain, 14 for a certificate, 90 for an end of life and 30 for the rest. An unknown field is an error, with the item's number. A relative path is relative to the file. Anything that looks like a key or a token, in any field, is refused: describe where the secret lives, do not paste it.

## The Action

One workflow, no server. It runs the checks every day and keeps one issue true: opened when something enters its warning window, edited in place while anything is due, closed when nothing is.

```yaml
name: Expiry
on:
  schedule:
    - cron: "17 6 * * *"
  workflow_dispatch:
permissions:
  contents: read
  issues: write
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - uses: ACHultman/use-by@v0.1.0
        with:
          config: use-by.json
```

Inputs: `config` (default `use-by.json`), `days`, `label` (default `use-by`), `fail-when-due` (default `false`). Outputs: `due`, `unverified`, `issue`, `action`.

- The issue is found by its label and a marker in its body. An issue a person opened is never touched, even with the label on it.
- Something due does not fail the job. The issue is the signal.
- A check that could not be done does fail the job, so GitHub tells somebody.
- Everything that came from a registry, a certificate or the config file is escaped before it goes into the issue. A hostile package cannot mention your whole organisation.
- The workflow's own token is the only credential anywhere in this project, and only the Action uses it.

This repository uses it on itself: [`use-by.json`](use-by.json) and [`.github/workflows/expiry.yml`](.github/workflows/expiry.yml). The whole life of an issue, open, edit, close, is driven against GitHub by [`.github/workflows/action-e2e.yml`](.github/workflows/action-e2e.yml), which is run by hand.

If you would rather not use an Action, the cron line above does the same job on any machine.

## Security

This tool makes outbound connections to hosts named in a file, on a command line, or by a model. The short version, with the long one in [docs/threat-model.md](docs/threat-model.md):

- **No request forgery into your network.** Private, loopback, link-local, carrier-NAT, multicast, documentation and metadata addresses are refused, in IPv4 and IPv6, including IPv4 addresses wrapped in IPv6. `--allow-internal` turns that off, for people who monitor their own network. It is a flag on the process and an environment variable. It is not a config field or a tool argument.
- **No DNS rebinding.** A name is resolved once, the address is checked, and the connection goes to that address. Nothing resolves the name a second time.
- **Redirects are not followed blindly.** At most three, each one checked like the first request, HTTPS and port 443 only.
- **Bounded.** Every response has a size cap, every operation has a deadline, compression is not accepted, and requests to one host are spaced out. Registry answers that change slowly are cached on disk.
- **Fetched text is untrusted.** A certificate subject, a registrar's name and a deprecation message are strings somebody else chose. Control characters, terminal escapes and bidirectional overrides are stripped, length is capped, and the text is quoted. The dashboard writes with `textContent` only. The issue body is escaped.
- **The dashboard is for you.** It binds to 127.0.0.1, checks the `Host` header, wants a token from the terminal, checks `Origin` on every write, sends no CORS headers and a strict Content-Security-Policy.
- **No secrets.** There is nowhere to put one, and the obvious formats are refused if you try.

What it does not defend against: other programs running as you, which can read and edit the store; a model that is told something false by a third party and repeats it (the text is cleaned and quoted, which is a mitigation and not a guarantee); and `npx` from git, which runs a build on your machine. [SECURITY.md](SECURITY.md) says how to report a vulnerability.

## Prior art

I looked before building this, on 2026-12-24. Every piece exists. I did not find the combination.

- **Certificates and uptime.** [Uptime Kuma](https://github.com/louislam/uptime-kuma), [Gatus](https://github.com/TwiN/gatus), [blackbox_exporter](https://github.com/prometheus/blackbox_exporter) and [ssl-cert-check](https://github.com/Matty9191/ssl-cert-check) probe TLS and alert. They are servers or exporters, and they do not hold a passport.
- **Domains.** [domain-monitor](https://github.com/Hosteroid/domain-monitor) is a self-hosted RDAP, WHOIS and SSL monitor with alerts. [openrdap](https://github.com/openrdap/rdap) is a good RDAP client.
- **End of life.** [endoflife.date](https://endoflife.date) is the source I use. [xeol](https://github.com/xeol-io/xeol) scans images and SBOMs against it, which this does not. [end-of-support-mcp-server](https://github.com/cyanheads/end-of-support-mcp-server) and [eol-check-mcp](https://github.com/mervenor/eol-check-mcp) are MCP servers over the same data.
- **Actions.** [actionlint](https://github.com/rhysd/actionlint) flags actions whose runtime is gone and runner labels it does not know. It is the better linter. It gives no dates and no warning before a retirement.
- **MCP servers for domains and certificates.** There are several: [sslmon-mcp](https://github.com/firesh/sslmon-mcp) and [domain-monitor-mcp-server](https://github.com/iPythoning/domain-monitor-mcp-server), which has a companion Action that opens issues, are two I read. Each answers a question about a host you name. None keeps a list.
- **Manual trackers.** [expiryguard](https://github.com/sanjayselvaraj/expiryguard) is a registry for expiries nothing can scan, with email reminders and no agent interface. The MCP registry lists hosted reminder services for passports and licences; I did not find one that runs locally with its source available.
- **The nearest.** [secret-desk](https://github.com/Pineflight/secret-desk) is local-first, has an MCP server and raises issues, for GitHub secrets and variables only. [agent-ready-uptime](https://github.com/geeks-accelerator/agent-ready-uptime) has a CLI, a localhost page and live TLS and RDAP expiry, with no manual items and no MCP server of its own.

What is here that I did not find elsewhere: machine-verified and human-only expiries in one local store, with the difference always shown; the same answer from a CLI, an agent and a page; dated retirements for Actions, including ones that have not happened yet; and the network rules above. If you only need one of the pieces, use the tool that does that piece. Several of those are better at it than this is.

## Install notes

- It installs from GitHub, not npm. `npx -y github:ACHultman/use-by#v0.1.0 <command>` clones the tag, builds it and runs it. CI does exactly that on npm 10, 11 and 12 on every push.
- Pin a tag. A full 40-character commit SHA fails on npm 10, the npm that Node 22 ships with.
- npm 12 refuses a git spec unless given `--allow-git=root`. npm 10 and 11 accept the flag and ignore it.
- The store is `$USE_BY_DATA_DIR/items.json`, or `$XDG_DATA_HOME/use-by`, or `%LOCALAPPDATA%\use-by` on Windows, or `~/.local/share/use-by`. Cached registry answers are in `cache/` beside it and can be deleted at any time.
- Dates are whole days in UTC.

## Development

```sh
npm install      # also builds
npm run check    # lint, typecheck, tests, packed-tarball smoke test
npm run e2e      # the dashboard in Chromium, light and dark, with axe
npm run pedant   # the MCP review. It should have nothing to say.
```

The tests do not touch the network or your real data directory. The checkers run against answers recorded from the real services, served over TLS by local servers the code believes are public, with certificates generated for each run: expired, expiring, for the wrong host, and behind a five-certificate chain whose intermediate runs out first. [CONTRIBUTING.md](CONTRIBUTING.md) has the layout, and [CHANGELOG.md](CHANGELOG.md) says what changed.

It was generated from [careful-mcp-server](https://github.com/ACHultman/careful-mcp-server) and follows it.

## Licence

MIT. Adam Hultman.
