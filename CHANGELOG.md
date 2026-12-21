# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Container images are published to Docker Hub as `bryanmarty/markdownify-mcp:X.Y.Z` (also `X.Y` and `X`)
for each release tag `vX.Y.Z`; `latest` is the newest release.

## [Unreleased]

## [1.2.1] - 2026-12-21

### Fixed

- Tools can be listed with a call-scoped JWT (`mcp:tools/call`), not only with `mcp:tools/list`. The MCP client SDK lists tools on the call token to validate a successful call's result, and LiteLLM's signer puts no list scope on a call token, so every tool call through LiteLLM ran and then returned `AUTH_SCOPE_REQUIRED` in place of its result. The tools/list scope denial is removed, since every token the verifier accepts may now list ([#91](https://github.com/bxm156/markdownify-mcp/issues/91)).
- Scope denials identify the upstream operation and missing JWT scopes ([#91](https://github.com/bxm156/markdownify-mcp/issues/91)).

## [1.2.0] - 2026-12-02

First release of this fork (`bxm156/markdownify-mcp`) since upstream 1.1.0. It adds the remote HTTP MCP
service and its container image, and hardens the stdio server.

### Upgrade notes

These changes can break an existing setup or change observable behaviour:

- Node 24.2 or later is required (`engines.node` `>=24.2`); Node 22 is no longer supported ([#77](https://github.com/bxm156/markdownify-mcp/pull/77)).
- The remote server is Linux-only and refuses to start on Windows; run the container image there ([#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- `git-repo-to-markdown` only clones from `github.com`, `gitlab.com` and `bitbucket.org` unless `MD_GIT_HOSTS` says otherwise, refuses hosts that resolve to private addresses, and rejects a `branch` (or a `/tree/<ref>` in the URL) that is not a valid git ref name, such as `--upload-pack=...` ([#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- An empty `MD_ALLOWED_PATHS` counts as unset, so `MD_SHARE_DIR` still applies instead of the allowlist being disabled ([#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- Local files over 50 MiB are refused by the conversion tools and `get-markdown-file`, and only regular files are accepted ([#64](https://github.com/bxm156/markdownify-mcp/pull/64)).
- Stdio tools validate their arguments strictly per tool: unknown keys are rejected, and a wrongly typed argument returns a tool error instead of a protocol error ([#58](https://github.com/bxm156/markdownify-mcp/pull/58), [#64](https://github.com/bxm156/markdownify-mcp/pull/64)).
- Under Node 24's OpenSSL security level 2, HTTPS servers with weak keys (such as 1024-bit RSA) now fail certificate verification, in the stdio downloader and the remote server's JWKS fetch ([#75](https://github.com/bxm156/markdownify-mcp/pull/75)).
- A graceful remote shutdown now records running conversions as the retryable `CONVERSION_INTERRUPTED`, as crash recovery does; `CONVERSION_CANCELLED` is reserved for deleting a running job ([#64](https://github.com/bxm156/markdownify-mcp/pull/64)).
- A stale data-volume `.lock` left by a SIGKILL, OOM kill or host crash is reclaimed after `MD_LOCK_STALE_AFTER_MS` (default 60 s; `0` keeps the old never-reclaim behaviour) ([#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- Re-reads of a completed result are audited as sampled `read_markdown_repeat` records (every 10th read pass) instead of being hidden by coalescing ([#64](https://github.com/bxm156/markdownify-mcp/pull/64), [#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- Images are tagged by release (`X.Y.Z`, `X.Y`, `X`, and `latest` for the newest release) and published only for release tags; pin `X.Y.Z` in production.

### Added

- Remote HTTP MCP service (`dist/remote/index.js`): Streamable HTTP at `/mcp`, authenticated temporary uploads and asynchronous conversion jobs ([#1](https://github.com/bxm156/markdownify-mcp/pull/1)).
- Multi-tenant agent registry with per-agent file isolation, quotas and the `SKILL.md` agent skill ([#3](https://github.com/bxm156/markdownify-mcp/pull/3)).
- Actionable error codes with `retryable` and `next_steps`, plus the `lookup_error` tool ([#4](https://github.com/bxm156/markdownify-mcp/pull/4)).
- LiteLLM JWT authentication; the verified `sub` claim owns the jobs ([#5](https://github.com/bxm156/markdownify-mcp/pull/5), [#6](https://github.com/bxm156/markdownify-mcp/pull/6)).
- Measured service health (`get_service_health`) and separate `/livez` and `/readyz` probes (`/healthz` stays as an alias) ([#11](https://github.com/bxm156/markdownify-mcp/pull/11), [#18](https://github.com/bxm156/markdownify-mcp/pull/18)).
- Effective per-user limits in health output and operator quota overrides (`MD_QUOTA_OVERRIDES_FILE`) ([#25](https://github.com/bxm156/markdownify-mcp/pull/25)).
- Audit records for every mutation and denial, audit-sink readiness (`checks.audit.available`) and single-line JSON stderr events ([#58](https://github.com/bxm156/markdownify-mcp/pull/58), [#64](https://github.com/bxm156/markdownify-mcp/pull/64), [#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- `MD_SHUTDOWN_TIMEOUT_MS` for the forced-exit deadline on shutdown ([#64](https://github.com/bxm156/markdownify-mcp/pull/64)).
- Data-volume lock heartbeat with stale reclaim (`MD_LOCK_STALE_AFTER_MS`) and fenced takeover (`lock_lost`) ([#71](https://github.com/bxm156/markdownify-mcp/pull/71)). The heartbeat interval is `MD_LOCK_HEARTBEAT_MS` (default 5 s); the reclaim threshold must be at least three heartbeats.
- Stdio git host allowlist `MD_GIT_HOSTS` and converter time limit `MD_CONVERTER_TIMEOUT_MS` (default 5 minutes) ([#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- Container image `bryanmarty/markdownify-mcp` (`Dockerfile.remote`) with compose files for single-key, multi-tenant and JWT deployments ([#1](https://github.com/bxm156/markdownify-mcp/pull/1), [#3](https://github.com/bxm156/markdownify-mcp/pull/3), [#5](https://github.com/bxm156/markdownify-mcp/pull/5)).
- The image also runs the stdio server: `docker run -i --rm bryanmarty/markdownify-mcp:<tag> stdio`; `remote` stays the default, and `git` is installed for `git-repo-to-markdown` ([#78](https://github.com/bxm156/markdownify-mcp/pull/78)).
- The example client `examples/upload-and-convert.ts`, also shipped compiled in the image ([#58](https://github.com/bxm156/markdownify-mcp/pull/58), [#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- Documentation site on GitHub Pages ([#24](https://github.com/bxm156/markdownify-mcp/pull/24)).
- Release tags `vX.Y.Z` publish versioned images and a GitHub Release; this changelog.
- `mise.toml` pins Bun, Node and Python for local work and CI (`mise install`) ([#86](https://github.com/bxm156/markdownify-mcp/pull/86)).

### Changed

- CI runs the tests and smokes on Linux amd64 and arm64 and no longer builds an image; images are built only by the release workflow ([#86](https://github.com/bxm156/markdownify-mcp/pull/86), [#87](https://github.com/bxm156/markdownify-mcp/pull/87)).
- Container images are published for releases only. `latest` is now the newest release instead of the newest
  `main` commit, and per-commit `sha-<commit>` tags are no longer pushed.
- Linux is now the only supported and tested platform for the stdio server. The Windows code (`setup.bat`,
  the `.venv\Scripts` lookup, `taskkill`) is removed, and macOS is no longer tested; on either, run the
  container image.
- Node 24 is the runtime of the image and the only supported major ([#75](https://github.com/bxm156/markdownify-mcp/pull/75), [#77](https://github.com/bxm156/markdownify-mcp/pull/77)).
- The stdio downloader connects with staggered, IPv6-first attempts (RFC 8305 style), budgets each connect and TLS handshake, and moves to the next address on connection-phase resets but never on certificate errors ([#58](https://github.com/bxm156/markdownify-mcp/pull/58), [#64](https://github.com/bxm156/markdownify-mcp/pull/64), [#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- Converters run in their own process group with a private temporary directory; a timeout or server shutdown (SIGINT, SIGTERM, SIGHUP) kills the whole tree ([#75](https://github.com/bxm156/markdownify-mcp/pull/75), [#76](https://github.com/bxm156/markdownify-mcp/pull/76)).
- The stdio server reports its version from `package.json` ([#64](https://github.com/bxm156/markdownify-mcp/pull/64)).
- Retention cleanup runs per job, never overlaps and is observable ([#26](https://github.com/bxm156/markdownify-mcp/pull/26)).
- Probe routes skip the Host allowlist, accept `HEAD`, and readiness checks time out instead of hanging ([#40](https://github.com/bxm156/markdownify-mcp/pull/40)).
- `get_service_health` reads are no longer audited ([#20](https://github.com/bxm156/markdownify-mcp/pull/20)).
- Converter resolution on POSIX fails closed: empty `PATH` entries are never searched and the resolved absolute path is what runs ([#71](https://github.com/bxm156/markdownify-mcp/pull/71)).

### Fixed

- `get-markdown-file` with a `~` path ([#42](https://github.com/bxm156/markdownify-mcp/pull/42)).
- Concurrent stdio conversions no longer share temporary files, and failures no longer leak them ([#58](https://github.com/bxm156/markdownify-mcp/pull/58)).
- A `null` cached Markdown index no longer breaks reads until the file is deleted ([#58](https://github.com/bxm156/markdownify-mcp/pull/58)).
- Audit rotation is resumable and never drops an extra generation after a partial failure ([#64](https://github.com/bxm156/markdownify-mcp/pull/64)).
- A mixed-case `Content-Type` such as `Application/JSON` gets the service's own coded 415 instead of the SDK's code-less one, and a malformed request target gets 400 instead of 500 ([#40](https://github.com/bxm156/markdownify-mcp/pull/40), [#64](https://github.com/bxm156/markdownify-mcp/pull/64)).
- After losing the data-volume lock, the service no longer writes to or removes anything on the volume ([#76](https://github.com/bxm156/markdownify-mcp/pull/76)).

### Security

- `git-repo-to-markdown`: a `branch` beginning with `-` could reach `git fetch` as an option (`--upload-pack=<cmd>`); refs are now validated, and clones are limited to allowlisted public hosts ([#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- Path allowlist: no escape through a shared prefix or symlink; files are opened with `O_NOFOLLOW`, the opened file's location is checked, and a private copy of the checked bytes is converted ([#42](https://github.com/bxm156/markdownify-mcp/pull/42), [#58](https://github.com/bxm156/markdownify-mcp/pull/58), [#64](https://github.com/bxm156/markdownify-mcp/pull/64)).
- SSRF guard resolves hostnames and rejects private, loopback, NAT64 and IPv4-mapped addresses, pins the vetted address, and bounds downloads by time and size ([#42](https://github.com/bxm156/markdownify-mcp/pull/42)).
- Invalid bearer tokens get 401 on every method instead of being treated as anonymous health probes ([#17](https://github.com/bxm156/markdownify-mcp/pull/17)).
- JWTs carrying `jku`, `x5u`, `x5c`, `jwk` or `crit` headers are rejected before key lookup ([#64](https://github.com/bxm156/markdownify-mcp/pull/64), [#71](https://github.com/bxm156/markdownify-mcp/pull/71)).
- Request targets with a foreign authority (`//host/...`, absolute form) are rejected with 400 `REQUEST_REJECTED` ([#64](https://github.com/bxm156/markdownify-mcp/pull/64)).
- TLS servers with weak keys fail verification under Node 24 (OpenSSL security level 2) ([#75](https://github.com/bxm156/markdownify-mcp/pull/75)).

### Removed

- Node 22 support ([#77](https://github.com/bxm156/markdownify-mcp/pull/77)).
- Windows support in the remote server ([#71](https://github.com/bxm156/markdownify-mcp/pull/71)); the stdio server still runs on Windows.
- `MD_JWT_PRINCIPALS_FILE` and the JWT principal map: the verified `sub` is the owner ([#6](https://github.com/bxm156/markdownify-mcp/pull/6)).

[Unreleased]: https://github.com/bxm156/markdownify-mcp/compare/v1.2.1...HEAD
[1.2.1]: https://github.com/bxm156/markdownify-mcp/releases/tag/v1.2.1
[1.2.0]: https://github.com/bxm156/markdownify-mcp/releases/tag/v1.2.0
