# Threat model

use-by is a local tool that makes outbound connections to hosts somebody named, keeps a file, serves a page on localhost and answers a model. Each of those is a way in. This is what I considered, what the code does about it, the test that holds it there, and what is left.

## What there is to protect

- **Your network.** The tool runs where you are: a laptop on an office network, a CI runner inside a cloud account. It must not become a way to reach things only that position can reach.
- **The store.** A list of what you depend on and when it lapses. Not secret in the way a key is, but not public either, and wrong entries are worse than missing ones.
- **Your terminal, your browser and your model.** All three interpret text. The tool shows them text it fetched from strangers.
- **Secrets.** The tool has none and should never acquire any.

## Who might be on the other side

1. **Whoever wrote the config file.** In a team repository that is anyone who can open a pull request.
2. **A model**, calling the MCP tools, possibly steered by text it read somewhere else.
3. **A remote service** the tool talks to: a registry, a host being checked, whoever controls its DNS.
4. **A web page** open in your browser while the dashboard runs.
5. **Another program or user on your machine.**

## Outbound requests

The targets of `domain`, `tls` and `actions` items, and every redirect, are attacker-influenced. All outbound traffic goes through `src/net.ts`.

| Threat | What the code does | Test |
| --- | --- | --- |
| A target that is, or resolves to, an internal address: `127.0.0.1`, `10.0.0.5`, `169.254.169.254`, `fd00:ec2::254`. | The resolved address is checked against the IANA special-purpose ranges before any connection. Refused by default. | `test/net.test.ts`, "which addresses are off limits" |
| An IPv4 address hidden in IPv6: `::ffff:127.0.0.1`, NAT64, 6to4. | IPv4-mapped addresses are judged as the IPv4 address inside. NAT64 and 6to4 ranges are refused whole. | same |
| An address written so a filter misses it: `2130706433`, `0x7f.1`, `127.1`. | Refused as host names before a resolver sees them. The check is on the resolved address in any case, never on the string. | "what counts as a host name" |
| DNS rebinding: a name that answers with a public address for the check and an internal one for the connection. | One lookup for each connection. The connection is made to the address that was checked, with the name used only for SNI, certificate verification and the `Host` header. | "resolves a name once per connection and connects to the address it checked" |
| A name with both a public and an internal address. | Only the public address is ever used. | "connects to the public address when a name has both kinds" |
| A public service that redirects to an internal one, to plain HTTP, or to another port. | Redirects are followed by hand, at most three, and each hop goes through every rule again. | "does not follow a redirect to an internal host..." |
| A workflow file built to keep a pattern matcher busy. | Lines over 2,000 characters are skipped, and no pattern applied to a line can backtrack across it. | `test/checkers.test.ts` "is not kept busy by a line built to keep a pattern busy" |
| A response that never ends, or is enormous, or is a compression bomb. | A byte cap on every body, checked against `Content-Length` and again while reading. A deadline on every lookup, handshake and exchange. `Accept-Encoding: identity`. | "stops reading a body...", "gives up on a host..." |
| A forged registry. | HTTPS with certificate verification against the system roots. The RDAP base address comes from IANA's bootstrap file over HTTPS, and only an `https://` entry is used. | "verifies the certificate of what it fetches from", `rdapBase` tests |
| Being a nuisance to a registry. | Requests to one host are spaced out. The bootstrap file is cached for a week and endoflife.date answers for twelve hours. One run asks for the same URL once. | "spaces out requests to one host", "serves from the disk cache..." |
| A model, or a config file, turning the rule off. | `--allow-internal` and `USE_BY_ALLOW_INTERNAL` belong to the process. No config field and no tool argument sets them. | `test/server.test.ts`, "will not connect to an internal host for a model" |

The TLS checker connects to any port you name, completes a handshake, reads the certificate and closes. It deliberately does not verify the certificate, because an expired or misissued one is the finding. It sends nothing after the handshake.

**What is left.** With `--allow-internal` the tool will handshake with anything on your network that the items name, so review the config file as you would review code. Without it, the TLS checker still tells whoever controls the item list whether a public host and port speaks TLS, which is a very slow port scanner for public addresses. An address inside a range that is public on paper but routed privately on your network is not caught. The `actions` checker with a local path reads `*.yml` and `*.yaml` under `<path>/.github/workflows` and nothing else; over MCP it does not take a path at all.

## Text from strangers

A certificate subject, a registrar name, an RDAP status, an npm deprecation message, a workflow file name and every label in the store are strings somebody else chose.

| Where it goes | Threat | What the code does | Test |
| --- | --- | --- | --- |
| The terminal | Escape sequences that clear the screen, retitle the window or rewrite earlier lines. Bidirectional overrides that disguise text. | `clean()` strips C0 and C1 controls, every Unicode format character (bidi controls, zero-width characters, tag characters), variation selectors and invisible fillers, makes one line, and caps the length. Applied when the text is fetched and again when it is printed, because the store is a file anyone can edit. | `test/text.test.ts`, `test/cli.test.ts` "strips control characters from stored text" |
| The dashboard | Script injection through a label or a summary. | The page builds the DOM with `textContent` and attributes only. The server sends a Content-Security-Policy with no inline script, no inline style and no outside origin. | `e2e/dashboard.spec.ts` "shows markup in a label as the characters it is made of", `test/dashboard.test.ts` "ships a page with no inline script..." |
| The GitHub issue | Markdown or HTML that restructures the issue, links that mislead, `@mentions` that notify people, references that leave a note on somebody else's issue. | Every item field is escaped, and `@`, `#`, `://`, `www.` and `GH-` are broken with an invisible character so that GitHub links none of them. | `test/render.test.ts`, and `action-e2e.yml` asserts it on GitHub's own rendering |
| The model | Instructions planted in a deprecation message or a registrar name, in plain sight or in characters that do not render. | The text is cleaned (which removes the invisible kind), cut to a few hundred characters, and put inside quotation marks after a phrase that says whose words they are. The server's instructions tell the model that quoted text is data. | `test/checkers.test.ts` "cleans a deprecation message..." |

**What is left.** Prompt injection is mitigated, not solved. A model can still be persuaded by a sentence in quotation marks. The read-only tools are the ones a host may call unprompted, and neither returns anything a stranger wrote unless a check stored it first.

## The dashboard

A server on localhost is reachable by every page in your browser and every user on the machine.

| Threat | What the code does | Test |
| --- | --- | --- |
| Reachable from the network. | Binds 127.0.0.1 and nothing else. | "listens on loopback and nowhere else" |
| DNS rebinding from a web page. | The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>`. | "only answers to its own name" |
| Another local user, or anything else that can connect to the port. | Nothing is served without a cookie set by opening the address printed in the terminal, which carries 192 bits of randomness for that run. The token is compared in constant time and is not left in the address bar. | "lets nobody in without the token", "trades the token for a cookie..." |
| Cross-site request forgery. | The cookie is `SameSite=Strict` and `HttpOnly`. A write must also carry this server's own `Origin`, which includes the port, a custom header and a JSON content type. There are no state-changing GETs. | "refuses a write from another origin", "refuses what a plain HTML form could send", and in a real browser "another origin cannot write to it" |
| Another page reading the data. | No CORS headers on any response, including a preflight. `Cross-Origin-Resource-Policy: same-origin`. | "sends no CORS headers" |
| Clickjacking. | `frame-ancestors 'none'` and `X-Frame-Options: DENY`. | "tells the browser to load nothing from anywhere else" |
| The page phoning home. | No external resources at all. | "talks to its own origin and nothing else" |

**What is left.** Cookies are scoped to a host, not a port, so another server on `127.0.0.1` receives this cookie from your browser while the dashboard runs. That server is already a program running on your machine. It cannot use the cookie from a page, because of the `Origin` rule, but it could use it directly. The connection is plain HTTP on loopback. There is no rate limit on token guesses; the token is long.

## The store

| Threat | What the code does | Test |
| --- | --- | --- |
| Two processes writing at once. too-loud 0.1.0 lost data this way. | Every change is read, modify, write under a lock file created with the exclusive flag. The lock is never held across a network request. | `test/store.test.ts` "loses nothing when several processes write at the same moment" (eight processes), `test/stdio.test.ts` (six servers) |
| A crash in the middle of a write. | Written to a temporary file, flushed, renamed over the old one. | "creates nothing until the first write, and leaves no temp or lock files behind" |
| A lock left by a process that died. | Taken over after five seconds. The takeover happens under a second exclusive file and looks at the lock again inside it, so that two waiters who saw the same dead lock cannot both take it, and neither can remove the fresh lock the other just made. | "takes over a lock left by a process that died", "loses nothing when writers race to take over locks that keep being abandoned" |
| A writer suspended for longer than that, which wakes up after its lock was taken over. | The lock carries a name only its maker knows. A writer that no longer finds its name there does not write and does not remove the lock. It starts the change again from the file as it now is. | "does not write, or remove the lock, once another process has taken the lock over", "does a change again from the start..." |
| A file from another version, or a damaged one. | Refused with a sentence. Never overwritten. | "refuses a file it did not write instead of overwriting it" |
| Other users reading it. | Mode 0600 in a directory created 0700, on systems that have modes. | none |

**What is left.** The check a suspended writer makes and the write that follows it are two steps, not one, so a process frozen for five seconds at exactly that point can still overwrite one change. Anything running as you can read and edit the store. It is not encrypted. On Windows the modes mean nothing and the file has whatever access your profile directory gives it.

## Secrets

The tool takes no credentials. Every check works without one, and that is a rule for new checkers. The single exception in the repository is the Action, which uses the workflow's own `GITHUB_TOKEN` to manage its issue, and that code is in `src/issue.ts` and `src/action.ts` and nowhere else.

People will still try to paste a key into a label. Targets, labels and consequences are refused when they match a well-known token format or look like a long random string. That is a seat belt. It will miss formats it does not know and it is not a reason to try.

## The install

`npx github:ACHultman/use-by#v0.1.0` clones the repository, installs its dependencies and runs the TypeScript compiler on your machine. Pin a tag so that you get what you read. A tag can be moved by whoever controls the repository. The runtime dependencies are the MCP SDK and zod.
