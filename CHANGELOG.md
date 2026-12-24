# Changelog

Notable changes to use-by. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Tool names, parameters and output fields, command names and flags, exit codes, the config file and the Action's inputs and outputs are the public interface: a change to any of them is listed under "Changed". Until 1.0, a minor version may make one.

## [Unreleased]

## [0.1.0] - 2026-12-24

### Added

- One local store of things that expire, shared by three faces, with a cross-process lock and atomic writes.
- Five checkers that need no credentials: `domain` (RDAP), `tls` (a handshake, earliest expiry in the chain, wrong host, untrusted chain), `eol` (endoflife.date), `npm` (deprecation) and `actions` (GitHub Actions versions and runner images GitHub has retired or scheduled). Manual items for everything else.
- The CLI: `add`, `check`, `due`, `list`, `update`, `remove`, `import`, `serve`, `mcp`. Exit codes 0, 1, 2 and 3. `--json` on `check`, `due` and `list`.
- The MCP server: six tools (`whats_due`, `list_items`, `check_items`, `add_item`, `update_item`, `remove_item`), one resource (`use-by://items`), one prompt (`expiry-review`). Both protocol eras: 2026-07-28 and the 2025 `initialize` handshake.
- The dashboard, on 127.0.0.1 only.
- The config file `use-by.json`, and a GitHub Action that keeps one issue open while anything in it is due.
- Network rules for every outbound request: internal addresses refused unless `--allow-internal`, one resolution per connection, checked redirects, size caps, deadlines, spacing and caching.
- `server.json` for the MCP Registry, and an MCP Bundle built by the release workflow. Not published to the registry or to npm.

[Unreleased]: https://github.com/ACHultman/use-by/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/ACHultman/use-by/releases/tag/v0.1.0
