# Remote file conversion MVP

This fork adds a native Streamable HTTP MCP server at `/mcp`, a binary upload endpoint, and a bounded background conversion queue. Start with [QUICKSTART.md](QUICKSTART.md) for a new deployment with private agent credentials, or [MULTITENANT.md](MULTITENANT.md) for authentication, quotas, and LiteLLM forwarding. Run exactly one process/replica per data directory. Job metadata is stored in atomic JSON manifests on disk, alongside input and Markdown files; there is no external database or queue. The original stdio tools remain available separately. The optional `MD_API_KEY` setup below is for one logical agent only; use `MD_AUTH_FILE` for multiple agents.

## Agent workflow

1. Call `create_upload` with `{ "filename": "report.docx", "size_bytes": 12345 }`.
2. The result contains `upload_id`, `upload_url`, `required_headers`, and `expires_at`. The agent **runtime**, with access to the local file, must HTTP `PUT` its raw bytes to that URL using those headers plus its own `Authorization: Bearer <agent credential>`. Do not include bytes or base64 in model context. The upload URL has no secret query parameters; `required_headers.X-Upload-Token` carries a short-lived upload token. The server never returns the long-lived agent credential.
3. Call `start_conversion` with `{ "upload_id": "..." }`; receive `job_id` immediately. This operation is idempotent for a queued/running/completed job.
4. Poll `get_conversion_status` with `{ "job_id": "..." }`, with backoff and a deadline.
5. When status is `completed`, call `get_markdown` with `{ "job_id": "...", "offset": 0, "max_chars": 50000 }`. Append `markdown`, then follow `next_offset` until it is `null`. Offsets count Unicode code points, not bytes. The server bounds page size to 100,000 characters and avoids splitting a surrogate pair.
6. Optionally call `delete_job` with `{ "job_id": "..." }` when done. Otherwise retention cleanup removes temporary content.

States are `awaiting_upload → uploaded → queued → running → completed/failed → expired`. Upload retries require the same original bytes and a token that has not expired. After a successful upload, the scoped upload token is invalidated. On restart, queued conversions resume, running conversions become failed with the retryable `CONVERSION_INTERRUPTED` (a graceful shutdown records it before exiting; after a crash the next start does), and partial uploads are discarded. Re-upload a failed conversion as a new job. Polling does not extend retention.

The allowlist is PDF, DOCX, XLSX, PPTX, TXT, MD, CSV, HTML, and JSON. The remote tools accept generated IDs, not server filesystem paths or arbitrary URLs. Scanned PDFs require a separate OCR capability and complex document layouts may not reproduce faithfully in Markdown.

## Local setup

The remote server supports Linux only and ships as a Linux container image. The process refuses to start on Windows; run the container instead, for example with Docker Desktop (see [CONTAINERS.md](CONTAINERS.md)).

Use Bun for this repository's package management. The portable remote build produces JavaScript runnable with Node 24.2 or later (`engines.node`); the container image uses Node 24, the only major CI tests.

```sh
bun install --frozen-lockfile --ignore-scripts
python -m venv .venv
.venv/bin/pip install 'markitdown[pdf,docx,xlsx,pptx]==0.1.5'
bun run build:remote
```

Copy `.env.remote.example` to `.env.remote`, set `MD_API_KEY` to a random secret of at least 32 characters, and load its values into the environment of the server process. The native Node entry does not automatically load `.env.remote`. Node can load it explicitly:

```sh
node --env-file=.env.remote dist/remote/index.js
```

Always start the server with the full `dist/remote/index.js` path, as above, as `bun run start:remote` does and as the image's `CMD` does. The module only starts a server when it is the program being run, which it detects with `import.meta.main`; Node 24.2+ and Bun provide `import.meta.main`.

Generate a key without storing it in the image:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

`MARKITDOWN_PATH` can point to an installed executable when it is not on PATH or in the project `.venv`. A bare name (the default, `markitdown`) is searched on PATH; empty PATH entries are skipped, so the working directory is never searched, and when PATH is unset the search list is `/usr/local/bin:/usr/bin:/bin`. If nothing is found the conversion fails and `/readyz` reports not ready; the server never falls back to a different lookup. The `/livez` endpoint (alias `/healthz`) is a liveness probe that returns 200 whenever the process is serving. `/readyz` returns 200 only after initialization, while the server is accepting work, with writable storage and free space, a converter executable that was found, and a working audit sink; otherwise it returns 503 (details in [HEALTH.md](HEALTH.md)). Neither proves a document can be converted; run the fixture smoke test below for converter validation.

## Node runtime

The image runs Node 24, which builds OpenSSL at security level 2 where Node 22 used level 1: a TLS server that uses an RSA or DH key under 2048 bits, or an EC key under 224 bits, is now refused. A certificate with such a key fails verification (Node reports it as `UNSPECIFIED`, "EE certificate key too weak"). Neither Markdownify server has a setting to lower the level; the server on the other end has to replace its key. For this service that affects the HTTPS JWKS fetch (`MD_JWT_JWKS_URL`): an issuer serving its JWKS with such a key cannot authenticate any token. Uploads are not affected. The stdio server's URL downloads follow the same rule when it runs under Node (for example through the package's `node` entry): a weak-key server fails with a verification error and the download is not retried on the host's other addresses. Under Bun, which does not use OpenSSL security levels, such a server is still accepted.

## Docker deployment

```sh
cp .env.remote.example .env.remote
# Edit MD_API_KEY and MD_PUBLIC_BASE_URL in .env.remote before starting.
docker compose -f compose.remote.yaml up --build -d
docker compose -f compose.remote.yaml logs --tail=100
```

The image installs MarkItDown 0.1.5 with the PDF/Office extras, runs as a non-root user, and stores jobs in the `markdownify-data` volume. Compose publishes port 8000 on the host's loopback interface, uses a read-only root filesystem with temporary scratch storage, and bounds container resources. The volume survives container replacement. `docker compose down -v` deletes it and all jobs. Do not share this volume between replicas.

Put a TLS reverse proxy in front of the local port for remote access. Set `MD_PUBLIC_BASE_URL=https://markdownify.example.com` to the **origin** accessible directly from the agent runtime. It must have no path, query, userinfo, or fragment. The proxy must route both `/mcp` and `/uploads/*` to this service, preserve the public `Host`, `Authorization`, and `X-Upload-Token` headers, allow `PUT`, and accept at least the configured maximum upload size. Configure proxy upload/body limits and timeouts to match your actual files. If the proxy rewrites Host, explicitly set `MD_ALLOWED_HOSTS` to a comma-separated allowlist of the public and internal host:port values needed. CORS browser uploads are not provided; this MVP targets server-side agent runtimes.

Supergateway is unnecessary for this entry point because it already speaks Streamable HTTP. Wrapping the legacy stdio entry in Supergateway exposes the legacy tools, not these upload tools. Use the native `/mcp` endpoint for this workflow.

## LiteLLM connection

For a single logical agent using legacy-key mode, add this to your LiteLLM configuration; load `MARKDOWNIFY_MCP_TOKEN` with the same value as the converter's `MD_API_KEY` in the LiteLLM process:

```yaml
mcp_servers:
  markdownify:
    url: https://markdownify.example.com/mcp
    transport: http
    auth_type: bearer_token
    auth_value: os.environ/MARKDOWNIFY_MCP_TOKEN
```

Grant the agent's LiteLLM virtual key access to the `markdownify` MCP server. Connect the agent MCP client to `https://litellm.example.com/markdownify/mcp` using `x-litellm-api-key: Bearer <virtual-key>`. LiteLLM may prefix tool names with its server alias, such as `markdownify-create_upload`; discover the tool list rather than hardcoding gateway names. The gateway key and upstream `MD_API_KEY` are separate credentials. Binary `PUT` requests go directly from the agent runtime to Markdownify, using its own bearer credential plus the returned scoped token; LiteLLM carries tool calls, not file bytes. For multiple isolated agents, follow [MULTITENANT.md](MULTITENANT.md) and forward each agent credential instead of configuring this shared static token.

This configuration follows the [LiteLLM MCP configuration reference](https://docs.litellm.ai/docs/mcp_config_reference), checked through Firecrawl on October 6, 2026. Live LiteLLM interoperability and internet deployment still require testing in your deployment environment.

### JWT scopes for upload and conversion

For LiteLLM-signed JWT deployments, provision a distinct machine user and virtual key per agent, grant the key `object_permission.mcp_servers: ["markdownify"]` and the needed tool access, and keep the outbound signer's scope auto-generation enabled. Configure the signer and Markdownify as described in [JWT.md](JWT.md). Server/key admission in LiteLLM is separate from the JWT scopes Markdownify checks.

Listing tools needs `mcp:tools/list` or `mcp:tools/call`, so a call token can list too. Every tool call needs **both** `mcp:tools/call` and a per-tool scope:

| Tool | Per-tool scope (bare name) |
| --- | --- |
| `create_upload` | `mcp:tools/create_upload:call` |
| `start_conversion` | `mcp:tools/start_conversion:call` |
| `get_conversion_status` | `mcp:tools/get_conversion_status:call` |
| `get_markdown` | `mcp:tools/get_markdown:call` |
| `delete_job` | `mcp:tools/delete_job:call` |
| `lookup_error` | `mcp:tools/lookup_error:call` |
| `get_service_health` | `mcp:tools/get_service_health:call` |

The configured alias is also accepted: with the default `MD_JWT_TOOL_PREFIX=markdownify-`, `mcp:tools/markdownify-create_upload:call` substitutes for the bare per-tool scope. Grant only the tools that agent needs. The MCP client lists upstream tools on the call token after a successful call to validate its result; that listing is allowed. Gateway initialization and `get_tool_schema` success alone do not authorize the upstream operation.

An authorized `create_upload` issues the separate, single-job PUT credentials; the caller does not need to provision an upload signer or reuse its JWT for PUT. A scope denial occurs before that reservation/grant is created. Follow `AUTH_SCOPE_REQUIRED` and `error_info.details.missing_scopes` as described in [error recovery](ERRORS.md#scope-denials-through-a-gateway); fix gateway authorization and refresh through the configured signer rather than editing claims. Registry/single-key authentication has no JWT scope requirement.

## Streaming runtime example

`examples/upload-and-convert.ts` uses the MCP SDK, discovers direct or gateway-prefixed tools, streams a local file, polls with a finite deadline, and writes paginated Markdown to a new file. It refuses to overwrite an existing output and does not log the upload token. Set environment variables using your shell or secret manager:

```sh
# Direct connection:
export MCP_URL=http://localhost:8000/mcp
export MCP_TOKEN='<same secret as MD_API_KEY>'
bun examples/upload-and-convert.ts ./report.docx ./report.md

# Through LiteLLM:
export MCP_URL=https://litellm.example.com/markdownify/mcp
export LITELLM_API_KEY='<agent virtual key>'
export MARKDOWNIFY_BASE_URL=https://markdownify.example.com
export MARKDOWNIFY_AGENT_TOKEN='<same secret as MD_API_KEY>'
bun examples/upload-and-convert.ts ./report.pdf ./report.md
```

For PowerShell use `$env:MCP_URL='...'` (and similarly for other variables) instead of `export`. `CONVERSION_DEADLINE_MS` controls the example's total deadline, default 300,000 ms. A timeout leaves the server job available until retention cleanup; an incomplete output file is reported for manual removal. Remote credentials require HTTPS; plain HTTP is accepted only for loopback development.

## Limits and retention

| Variable | Default | Purpose |
| --- | --- | --- |
| `MD_API_KEY` | Required in legacy mode, ≥32 characters | Bearer credential for the single default/default agent; must be absent when MD_AUTH_FILE is set |
| `MD_AUTH_FILE` | Required for isolated agents | Trusted hashed credential registry; see [MULTITENANT.md](MULTITENANT.md) |
| `MD_PUBLIC_BASE_URL` | `http://localhost:8000` | Direct upload origin |
| `MD_HOST` / `MD_PORT` | `127.0.0.1` / `8000` | Listener; Compose overrides host to `0.0.0.0` |
| `MD_ALLOWED_HOSTS` | Public host (with and without its default port, for example `example.com` and `example.com:443`) plus `localhost` and `127.0.0.1` on `MD_PORT` | Explicit Host allowlist override; replaces the whole default list |
| `MD_DATA_DIR` | `./data` | Persistent temporary job directory |
| `MD_MAX_UPLOAD_BYTES` | 26,214,400 (25 MiB) | Single input limit |
| `MD_MAX_OUTPUT_BYTES` | 26,214,400 (25 MiB) | Markdown output limit |
| `MD_MAX_STORAGE_BYTES` | 268,435,456 (256 MiB) | Reservation budget for input plus maximum output per live job; must be at least `1 + MD_MAX_OUTPUT_BYTES` |
| `MD_MAX_JOBS` | 100 | Live job limit; storage reservation usually binds first |
| `MD_RETENTION_MS` | 86,400,000 (24 hours) | Completed/failed result retention |
| `MD_UPLOAD_TTL_MS` | 900,000 (15 minutes) | Abandoned upload expiry |
| `MD_CONVERSION_TIMEOUT_MS` | 120,000 (2 minutes) | Converter process deadline |
| `MD_CONCURRENCY` | 2 | Maximum active converters |
| `MD_SHUTDOWN_TIMEOUT_MS` | 10,000 (10 seconds) | Graceful shutdown deadline after SIGTERM, SIGINT or SIGHUP; when it passes the server closes every connection and exits 1. Keep the container `stop_grace_period` (15s in the bundled Compose files) above it. A value above 15,000 still starts, but logs one `{"event":"shutdown_timeout_warning","shutdown_timeout_ms":N,"ceiling_ms":15000}` line on stderr at startup |
| `MD_LOCK_STALE_AFTER_MS` | 60,000 (60 seconds) | Age (time since the data-volume `.lock` was last modified; a live holder refreshes it every `MD_LOCK_HEARTBEAT_MS`, 5 seconds by default) after which startup and `purge-owner --apply` reclaim a lock left by a SIGKILL, OOM kill or host crash, logging one `{"event":"stale_lock_reclaimed","age_ms":N}` line on stderr. `0` never reclaims (an operator must remove the lock); otherwise at least three heartbeats (15,000 with the default heartbeat). See [the data volume lock](MULTITENANT.md#the-data-volume-lock) |
| `MD_LOCK_HEARTBEAT_MS` | 5,000 (5 seconds) | How often the server, and a running `purge-owner --apply`, refreshes the data-volume `.lock` and checks that it still owns it. From 100 to 2,147,483,647 (the longest timer delay Node accepts). The interval is written into the lock, and a lock is never reclaimed before three of its holder's own heartbeats, whatever threshold the starting process uses. `MD_LOCK_STALE_AFTER_MS` must be at least three times this value, so a heartbeat above 20,000 needs an explicit `MD_LOCK_STALE_AFTER_MS`. Keep the default in production; a shorter heartbeat exists so tests can use a reclaim threshold of a few seconds |
| `MD_QUOTA_OVERRIDES_FILE` | unset | Optional operator-managed per-principal agent caps; see [MULTITENANT.md](MULTITENANT.md#operator-quota-overrides) |
| `MD_MAX_TENANT_JOBS` | 25 | Live job limit per tenant; see [MULTITENANT.md](MULTITENANT.md#budgets-and-scheduling) |
| `MD_MAX_TENANT_STORAGE_BYTES` | 134,217,728 (128 MiB) | Reservation budget per tenant; see [MULTITENANT.md](MULTITENANT.md#budgets-and-scheduling) |
| `MD_MAX_TENANT_CONCURRENCY` | 1 | Maximum active converters per tenant; see [MULTITENANT.md](MULTITENANT.md#budgets-and-scheduling) |
| `MD_MAX_AGENT_JOBS` | 10 | Live job limit per agent (replaced by a matching `MD_QUOTA_OVERRIDES_FILE` entry); see [MULTITENANT.md](MULTITENANT.md#budgets-and-scheduling) |
| `MD_MAX_AGENT_STORAGE_BYTES` | 134,217,728 (128 MiB) | Reservation budget per agent; see [MULTITENANT.md](MULTITENANT.md#budgets-and-scheduling) |
| `MD_MAX_AGENT_CONCURRENCY` | 1 | Maximum active converters per agent; see [MULTITENANT.md](MULTITENANT.md#budgets-and-scheduling) |
| `MD_LEGACY_OWNER` | unset | Operator-only recovery option: the owner adopted by job manifests written before jobs had owners. A JSON object with exactly the keys `tenantId` and `agentId`, each 1 to 64 characters from `A-Za-z0-9_-`, for example `{"tenantId":"default","agentId":"default"}`. Anything else stops startup; without it, such manifests are refused. See [MULTITENANT.md](MULTITENANT.md#operations) |
| `MD_JWT_ISSUER` | Required in JWT mode | Exact trusted token issuer; see [JWT.md](JWT.md). Any `MD_JWT_*` variable selects JWT mode, which cannot be combined with `MD_API_KEY` or `MD_AUTH_FILE` |
| `MD_JWT_AUDIENCE` | Required in JWT mode | Expected token audience; see [JWT.md](JWT.md) |
| `MD_JWT_JWKS_URL` | Required in JWT mode | Pinned HTTPS public-key endpoint; see [JWT.md](JWT.md) |
| `MD_JWT_MAX_TTL_SECONDS` | 300 | Maximum token lifetime (`exp - iat`), 1 to 3600; see [JWT.md](JWT.md) |
| `MD_JWT_TOOL_PREFIX` | `markdownify-` | Optional gateway alias prefix accepted in tool scopes; see [JWT.md](JWT.md) |
| `MD_JWT_ALLOW_HTTP_LOCALHOST` | unset | Set to `1` only in tests to allow a loopback HTTP JWKS URL; see [JWT.md](JWT.md) |

`bun scripts/check-env-docs.ts` fails if a `MD_*` variable read under `src/remote` is missing from this table; CI runs it, so add a row when you add a variable. The same script also checks the stdio server: every `MD_*` name and `process.env` read under `src/*.ts` must be in the "Stdio environment variables" table of the [README](../README.md#stdio-environment-variables).

The tenant and agent caps (`MD_MAX_TENANT_*`, `MD_MAX_AGENT_*`, see [MULTITENANT.md](MULTITENANT.md#budgets-and-scheduling)) are checked against these at startup: an explicit value above its global cap, or any storage budget below `1 + MD_MAX_OUTPUT_BYTES`, stops startup with a message naming the variable, and an unset tenant or agent default is lowered to its global cap.

The HTTP listener has two fixed deadlines, set in `src/remote/http.ts` (`REQUEST_TIMEOUT_MS`, `HEADERS_TIMEOUT_MS`) and not configurable: a client must send the complete request headers within 30 seconds and the whole request, headers and body, within 5 minutes; past either, Node answers 408 and closes the connection. The 5-minute request deadline bounds the slowest upload PUT, so a client must sustain about `MD_MAX_UPLOAD_BYTES / 300` bytes per second (roughly 85 KiB/s at the 25 MiB default). Keep reverse-proxy timeouts at or above these values. Idle keep-alive connections close after 5 seconds.

Storage reservations are conservative: even a small file reserves the full configured Markdown output limit. Increase storage or lower output limits to accommodate more live jobs. JSON manifests and scratch buffers add overhead; the application budget is not a filesystem quota. Use a dedicated volume with adequate free space. Store it on an encrypted disk if document confidentiality requires it. Do not log upload authorization headers or whole `create_upload` results in agent traces.

The converter is a subprocess with a timeout and bounded stdout; it is not a security sandbox for hostile document parser exploits. The current service isolates files by authenticated tenant and agent, with tenant/agent budgets and metadata auditing. It assumes trusted document sources and has no distributed queue, OCR service, or live deployment automation. See [MULTITENANT.md](MULTITENANT.md) for deployment limits and ownership migration.

## Verification

```sh
bun run build:remote
bun test src/remote
bun scripts/remote-converter-smoke.ts
# With a server running and MCP_TOKEN set:
bun scripts/remote-http-smoke.ts
```

The remote tests exercise authentication, upload/job lifecycle, limits, expiry, restart behavior, and Markdown pagination with controlled converter fixtures. The converter smoke script (it runs the fixture generator with `PYTHON_PATH` if set, else `.venv/bin/python`, else `python` on PATH) exercises actual MarkItDown against the repository's real PDF and newly generated OOXML DOCX, XLSX and PPTX files (the upstream Office samples are plain-text placeholders). The HTTP smoke script exercises MCP initialization/tool discovery, streaming PDF upload, conversion, paginated retrieval, and deletion. The dedicated `Remote MVP` GitHub workflow runs these checks on Linux, builds the image, starts a test container with a generated masked key, and verifies its HTTP workflow. Confirm the workflow succeeds before operating the public service. Live LiteLLM interoperability requires a separate deployment check; no deployment credentials are embedded in the repository.
