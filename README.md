# Markdownify Remote MCP Server

Upload files to a remote server, convert them to Markdown in the background, and retrieve the results through MCP. Each agent owns its files and results, even when multiple agents belong to the same tenant.

This fork of [zcaceres/markdownify-mcp](https://github.com/zcaceres/markdownify-mcp) uses Microsoft MarkItDown for conversion and native **Streamable HTTP** for MCP. The published image is [`bryanmarty/markdownify-mcp`](https://hub.docker.com/r/bryanmarty/markdownify-mcp). Supergateway is not required.

- Supported uploads: PDF, DOCX, XLSX, PPTX, TXT, Markdown, CSV, HTML and JSON.
- Asynchronous conversion with status polling and paginated Markdown retrieval.
- Private agent credentials, scoped upload tokens, tenant/agent quotas and audit logs.
- Temporary retention, explicit deletion and durable job ownership across restarts.

[Install the server](#install-the-server) · [Convert a file](#convert-a-file) · [Configure agent clients](#configure-agent-clients) · [LiteLLM](#connect-through-litellm) · [Agent instructions](SKILL.md)

## How it works

```text
Agent runtime ── MCP calls ──► /mcp
              └─ file PUT ──► /uploads/{id}
                                  │
                           private temporary storage
                                  │
                           background conversion
                                  │
Agent runtime ◄─ Markdown pages ── /mcp
```

MCP controls the job; the runtime transfers the bytes. Connecting an MCP client does not automatically upload local files. The agent also needs filesystem access and an HTTP upload capability, or it can run the included [streaming helper](examples/upload-and-convert.ts), which runs under Bun or Node 24.2+ and ships compiled in the server image. File paths and base64 are not upload tool arguments.

## Platform support

- **Remote HTTP service** (`dist/remote/index.js`, the service this README documents): Linux only, shipped as a container image. On Windows, run the image with Docker Desktop; see the [quickstart](docs/QUICKSTART.md) and [container guide](docs/CONTAINERS.md). Started directly on Windows, the process exits with an error.
- **Local stdio server** (`dist/index.js`): macOS and Linux. Windows is not supported or tested; `setup.bat` and the Windows code paths remain, as is. Set it up with `setup.sh`, or `setup.bat` on Windows, where the converter is `.venv/Scripts/markitdown.exe`. CI runs its tests on macOS and Windows as well as Linux.

Document conversion itself has no Windows or Microsoft Office dependency: MarkItDown reads Office and PDF files with pure-Python parsers (mammoth, openpyxl, python-pptx, pdfminer.six).

## Install the server

For agents using LiteLLM, the recommended authentication is now [short-lived LiteLLM-signed JWTs](docs/JWT.md), using its open-source outbound signer and a distinct machine user per agent. This requires no Enterprise gateway JWT login. Follow that guide for `compose.jwt.yaml` and gateway client configuration. Binary uploads receive separate one-job credentials valid for at most five minutes. The LiteLLM user ID is the owner; revoking a key or user in LiteLLM stops new admissions, and already-issued tokens and upload grants expire on their own ([details](docs/JWT.md#revocation-is-bounded-not-immediate)).

The steps below remain the standalone per-agent credential-registry alternative. Their direct-client examples use registry tokens; use the gateway examples in the JWT guide for the recommended setup.

### 1. Get the provisioning tools

Install Docker with Compose, Git and Bun 1.4.2. The server image includes Node, Python and MarkItDown; the host does not need a Python installation. Bun runs the credential utility; the optional client helper runs under Bun or Node 24.2+.

```sh
git clone https://github.com/bxm156/markdownify-mcp.git
cd markdownify-mcp
bun install --frozen-lockfile --ignore-scripts
```

### 2. Provision a credential for each agent

```sh
bun scripts/create-agent-credential.ts demo agent-a secrets/agents.json secrets/agent-a.token
bun scripts/create-agent-credential.ts demo agent-b secrets/agents.json secrets/agent-b.token
```

These commands store only token hashes in `secrets/agents.json` and write separate raw token files without printing them. Deliver each token privately to its owning agent runtime. Use a different `agent_id` for every agent that must have isolated files. Credentials with the same tenant and agent IDs intentionally share access for rotation.

The server mounts only the hashed registry. Keep raw tokens out of source control, prompts, logs and image layers. Remove `MD_API_KEY` entirely when using registry authentication.

On Linux, allow container group 10001 to read the registry:

```sh
sudo chgrp 10001 secrets secrets/agents.json
chmod 750 secrets
chmod 640 secrets/agents.json
```

Raw token files retain their private permissions. After provisioning or rotating credentials, reapply these registry permissions and recreate the container; the registry is loaded at startup and its file is atomically replaced. See [credential operations](docs/MULTITENANT.md). Windows Docker Desktop has different bind-mount permission behavior; see the [quickstart](docs/QUICKSTART.md).

### 3. Run the published image

Copy the configuration template:

```sh
cp .env.multitenant.example .env.multitenant
```

In PowerShell, use `Copy-Item .env.multitenant.example .env.multitenant`.

Create `compose.yaml` with:

```yaml
services:
  markdownify:
    image: bryanmarty/markdownify-mcp:latest
    env_file: .env.multitenant
    environment:
      MD_AUTH_FILE: /run/markdownify/agents.json
      MD_HOST: 0.0.0.0
      MD_PORT: 8000
      MD_DATA_DIR: /data
    ports:
      - "127.0.0.1:8000:8000"
    volumes:
      - markdownify-data:/data
      - type: bind
        source: ./secrets/agents.json
        target: /run/markdownify/agents.json
        read_only: true
        bind:
          create_host_path: false
    restart: unless-stopped
    init: true
    read_only: true
    tmpfs:
      - /tmp:size=128m,mode=1777
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    mem_limit: 1g
    cpus: 2
    pids_limit: 128
    stop_grace_period: 15s
volumes:
  markdownify-data:
```

Then start it and check health:

```sh
docker compose -f compose.yaml pull
docker compose -f compose.yaml up -d
curl --fail http://localhost:8000/healthz
```

PowerShell can use `Invoke-RestMethod http://localhost:8000/healthz`. The response is `{"status":"ok"}`; `/healthz` is an alias of the `/livez` liveness probe. Use `/readyz` to wait until storage and the converter are ready. Logs are available with `docker compose -f compose.yaml logs`. The local MCP endpoint is `http://localhost:8000/mcp`.

The image runs as UID/GID 10001 and currently supports `linux/amd64`. For a fixed version, replace `latest` with a release tag such as `1.2.0` (recommended in production; `1.2` and `1` follow the newest patch or minor release), a `sha-<full commit SHA>` tag or an image digest. Release notes are in [CHANGELOG.md](CHANGELOG.md). [Image build and publication details](docs/CONTAINERS.md).

To build from source instead, use the repository configuration:

```sh
docker compose -f compose.multitenant.yaml up --build -d
```

Run one of these configurations at a time, with one server process per private data volume.

### 4. Expose the remote endpoint

Place an HTTPS reverse proxy in front of the localhost listener. Route both `/mcp` and `/uploads/*`, allow PUT, and preserve `Authorization` and `X-Upload-Token`. Configure `.env.multitenant` for the public origin:

```dotenv
MD_PUBLIC_BASE_URL=https://markdownify.example.com
# If the proxy rewrites Host, include the value it forwards:
MD_ALLOWED_HOSTS=markdownify.example.com,localhost:8000,127.0.0.1:8000
```

Recreate the container after changing configuration. `MD_PUBLIC_BASE_URL` is an origin without `/mcp`; agents connect to `https://markdownify.example.com/mcp`. Generated upload URLs must point to that same reachable origin. HTTPS hosting and live LiteLLM integration must be verified in your deployment. See [remote deployment](docs/REMOTE.md).

## Convert a file

Run the helper on the client machine that can read the document. From the cloned repository, load that agent's token into its environment.

Bash:

```sh
export MCP_URL=https://markdownify.example.com/mcp
export MARKDOWNIFY_TOKEN="$(cat secrets/agent-a.token)"
export MCP_TOKEN="$MARKDOWNIFY_TOKEN"
bun examples/upload-and-convert.ts ./report.pdf ./report.md
```

PowerShell:

```powershell
$env:MCP_URL = 'https://markdownify.example.com/mcp'
$env:MARKDOWNIFY_TOKEN = (Get-Content secrets/agent-a.token -Raw).Trim()
$env:MCP_TOKEN = $env:MARKDOWNIFY_TOKEN
bun examples/upload-and-convert.ts ./report.pdf ./report.md
```

For local testing, use `http://localhost:8000/mcp`. The helper streams the file, starts conversion, polls with a deadline and saves paginated Markdown. It preserves existing output files and leaves the remote job available until retention expires. Keep runtime environment variables out of model instructions and logs.

For direct tool use, follow [SKILL.md](SKILL.md):

| Step | Tool or request | Arguments / behavior |
| --- | --- | --- |
| Reserve | `create_upload` | `{"filename":"report.pdf","size_bytes":12345}` using the actual byte count |
| Transfer | HTTP PUT to returned `upload_url` | Raw file bytes, owner bearer `Authorization`, returned `X-Upload-Token` and `Content-Type`; reject redirects |
| Start | `start_conversion` | `{"upload_id":"<upload_id>"}` |
| Poll | `get_conversion_status` | `{"job_id":"<job_id>"}` until `completed` or failure, with a finite deadline |
| Retrieve | `get_markdown` | `{"job_id":"<job_id>","offset":0,"max_chars":50000}`; follow `next_offset` until null |
| Clean up | `delete_job` | `{"job_id":"<job_id>"}` when the saved result and requested retention permit deletion |
| Explain a failure | `lookup_error` | `{"code":"OUTPUT_LIMIT_EXCEEDED"}` for recovery steps; actual limits are in the original error |

Check MCP `isError` before parsing JSON from text result blocks. Failures include `error_info` with a stable code, recovery steps, retry guidance and applicable limits. Failed status results also include `error_info`; stop polling and follow that guidance. Use `lookup_error` for explanations; see [error recovery](docs/ERRORS.md). Pagination offsets count Unicode code points. One job is one file upload, its conversion state and its result. Preserve the job ID for later retrieval; another agent cannot use it. Scanned PDFs do not carry an OCR guarantee.

## Configure agent clients

Replace the example origin with your server. Supply a separately provisioned token to each agent process; using the same credential across clients makes them the same logical owner. Start or restart the client with `MARKDOWNIFY_TOKEN` available in its environment. An editor launched from a desktop shortcut may not inherit a terminal's environment.

The examples configure MCP access. File conversion also needs a runtime that can upload bytes as described above. Give the agent [SKILL.md](SKILL.md) as instructions, or ask it to read the file before converting. A suitable request is: “Use Markdownify to convert this accessible PDF, save the Markdown, and retain the job ID for later retrieval.”

### Run the same image over stdio

The image runs in two modes. The default (`remote`) is the HTTP service. Passing `stdio` runs the local stdio MCP server (11 tools for local paths, URLs and git repos) from the same image, so a client can launch it directly:

```sh
docker run -i --rm -v "$PWD:/work:ro" bryanmarty/markdownify-mcp:latest stdio
```

Use `-i` and no `-t`; stdout carries the protocol. Mount the directories the agent should read (paths in tool calls are container paths). Client configuration, for example Claude Code's `.mcp.json`, Cursor's `.cursor/mcp.json` or Claude Desktop:

```json
{
  "mcpServers": {
    "markdownify": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-v", "/path/to/files:/work:ro",
               "bryanmarty/markdownify-mcp:latest", "stdio"]
    }
  }
}
```

For VS Code, use the same `command` and `args` under `servers` in `.vscode/mcp.json`; for Codex, set `command = "docker"` and the same `args` in `[mcp_servers.markdownify]`. No token is needed in stdio mode. To use the HTTP service instead, follow [step 3](#3-run-the-published-image) and point clients at `http://localhost:8000/mcp` as in the examples below.

### Codex CLI / IDE extension

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.markdownify]
url = "https://markdownify.example.com/mcp"
bearer_token_env_var = "MARKDOWNIFY_TOKEN"
```

Use `codex mcp list` to check registration. The CLI and IDE extension share this configuration. [Official Codex MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

### Claude Code

Add this to your project's `.mcp.json`, merging with any existing servers:

```json
{
  "mcpServers": {
    "markdownify": {
      "type": "http",
      "url": "https://markdownify.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${MARKDOWNIFY_TOKEN}"
      }
    }
  }
}
```

Claude Code expands the environment variable in the header. Use `claude mcp list` or `/mcp` to inspect the connection, and approve the project server when prompted. [Official Claude Code MCP documentation](https://code.claude.com/docs/en/mcp).

### Cursor

Add to `.cursor/mcp.json` for a project, or `~/.cursor/mcp.json` globally:

```json
{
  "mcpServers": {
    "markdownify": {
      "url": "https://markdownify.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${env:MARKDOWNIFY_TOKEN}"
      }
    }
  }
}
```

Cursor uses `${env:NAME}` interpolation. Enable the server in its MCP settings and confirm the seven remote tools are available. [Official Cursor MCP documentation](https://cursor.com/docs/mcp).

### VS Code / GitHub Copilot, local extension session

For the VS Code configuration format, add to `.vscode/mcp.json`:

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "markdownifyToken",
      "description": "This agent's Markdownify bearer token",
      "password": true
    }
  ],
  "servers": {
    "markdownify": {
      "type": "http",
      "url": "https://markdownify.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${input:markdownifyToken}"
      }
    }
  }
}
```

Supply the token in the private input prompt. Use **MCP: List Servers** to start/check the server, then enable its tools in Agent chat. This interactive-input example applies to local extension sessions; VS Code Agent Host sessions do not receive configurations requiring interactive inputs. For portable Agent Host configuration, follow the vendor's `.mcp.json` guidance with credentials available to that runtime. [Official VS Code configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

Client snippets are checked against vendor documentation; automated integration tests exercise the MCP SDK/server protocol, not every editor UI.

## Connect through LiteLLM

Configure the upstream without a shared static credential so each agent can forward its own identity:

```yaml
mcp_servers:
  markdownify:
    url: https://markdownify.example.com/mcp
    transport: http
    auth_type: none
```

Point the agent's MCP client at `https://litellm.example.com/markdownify/mcp` and send:

```text
x-litellm-api-key: Bearer <agent LiteLLM virtual key>
x-mcp-markdownify-authorization: Bearer <agent Markdownify token>
```

Grant that virtual key access to the `markdownify` server. The forwarding header's alias must match the LiteLLM configuration. Tool names may be prefixed, so discover them from the gateway. Binary uploads still go directly to Markdownify with the owner's bearer credential plus scoped upload token.

The helper supports this configuration:

```sh
export MCP_URL=https://litellm.example.com/markdownify/mcp
export LITELLM_API_KEY='<agent LiteLLM virtual key>'
export MARKDOWNIFY_AGENT_TOKEN="$MARKDOWNIFY_TOKEN"
export MARKDOWNIFY_BASE_URL=https://markdownify.example.com
bun examples/upload-and-convert.ts ./report.docx ./report.md
```

Verify forwarding with two distinct agents in your own LiteLLM deployment. [Identity forwarding details](docs/MULTITENANT.md#litellm-identity-forwarding) · [Official LiteLLM reference](https://docs.litellm.ai/docs/mcp_config_reference).

## Limits and troubleshooting

Defaults are 25 MiB per input and output, 24-hour retention, 15-minute upload tokens and a 120-second conversion timeout. Global, tenant and agent budgets also limit job admission and concurrent conversions. Small inputs reserve the maximum output budget. Configure limits in [.env.multitenant.example](.env.multitenant.example); [quota details](docs/MULTITENANT.md#budgets-and-scheduling). In JWT mode tenant and agent limits both apply to each LiteLLM user ([effective limits](docs/JWT.md#effective-per-user-limits)). Operators can set per-agent caps with `MD_QUOTA_OVERRIDES_FILE` ([operator quota overrides](docs/MULTITENANT.md#operator-quota-overrides)).

| Symptom | Check |
| --- | --- |
| HTTP 401 | Agent credential is active and sent in bearer `Authorization`; restart after registry changes |
| `Job not found` / HTTP 404 | Job ID and owner identity match; foreign jobs receive the same response as unknown IDs |
| Upload URL points to localhost | Set `MD_PUBLIC_BASE_URL` to the reachable server origin and recreate the container |
| Host/origin rejected | Proxy preserves the intended Host or its forwarded Host is explicitly allowed |
| Capacity exhausted / HTTP 507 | Retention, job counts and input-plus-output reservations fit all three quota scopes |
| Client lists tools but cannot convert a local file | Provide runtime filesystem/HTTP upload access or run the helper |
| Registry unreadable or changes ignored | Check UID/GID permissions and recreate the file bind mount after atomic registry replacement |

Run one process per data volume. Application ownership is not a sandbox for hostile document parser exploits. Public hosting and live LiteLLM verification remain deployment work; multi-worker/distributed storage is deferred.

## Development and local stdio mode

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build:remote
bun test src/remote
```

Root `bun test` runs both the stdio and remote suites (stdio tests that run the real converter are skipped when `markitdown` is not installed). The tests that clone real GitHub repositories are skipped unless `MD_TEST_NETWORK` is exactly `1`; any other value (including `0` or `false`) leaves them skipped.

CI tests every push and PR, including real PDF/Office conversions, Docker builds and three-agent isolation. Publication tests the image before pushing it to Docker Hub: each `main` commit as `latest` and `sha-<commit>`, each release tag `vX.Y.Z` as `X.Y.Z`, `X.Y` and `X` (a release never moves `latest`). See [containers](docs/CONTAINERS.md), [validation history](docs/MULTITENANT-VALIDATION.md) and [milestones](PLAN.md).

The upstream local stdio entry point remains `dist/index.js` (`bun start`) with local-path and web conversion tools. It is separate from the remote `dist/remote/index.js` service and its seven remote tools. Local mode needs its own Python/dependency setup; the original `Dockerfile` builds stdio mode, while `Dockerfile.remote` builds the service documented here.

The stdio server exposes eleven tools. Arguments are validated per tool against a strict schema: missing, mistyped or unknown arguments return an error result without running a conversion.

| Tool | Arguments | Description |
| --- | --- | --- |
| `youtube-to-markdown` | `url` | Convert a YouTube video to markdown, including transcript if available |
| `bing-search-to-markdown` | `url` | Convert a Bing search results page to markdown |
| `webpage-to-markdown` | `url` | Convert a webpage to markdown |
| `pdf-to-markdown` | `filepath` | Convert a PDF file to markdown |
| `image-to-markdown` | `filepath` | Convert an image to markdown, including metadata and description |
| `audio-to-markdown` | `filepath` | Convert an audio file to markdown, including transcription if possible |
| `docx-to-markdown` | `filepath` | Convert a DOCX file to markdown |
| `xlsx-to-markdown` | `filepath` | Convert an XLSX file to markdown |
| `pptx-to-markdown` | `filepath` | Convert a PPTX file to markdown |
| `git-repo-to-markdown` | `url`, optional `branch`, optional `compress` | Convert a git repository into a single markdown document containing the file tree and source code; accepts GitHub URLs and `owner/repo` shorthand, from allowlisted hosts only (see below) |
| `get-markdown-file` | `filepath` | Get a markdown file by absolute file path |

URL conversion in stdio mode (`webpage-to-markdown` and the other URL tools) accepts only `http:`/`https:` URLs without embedded credentials. It resolves the hostname and refuses loopback, private, link-local, unique-local and cloud-metadata addresses, then connects only to the addresses it checked (re-checking every redirect hop, up to 10). Each download has a 30-second deadline covering DNS, redirects and the body, and a 50 MiB cap on the decompressed body. Because the connection is pinned to the checked address, **`HTTPS_PROXY`/`HTTP_PROXY` are not used** for these downloads; the server prints a one-line note on stderr at startup when they are set. Run it where the target sites are directly reachable.

`git-repo-to-markdown` hands the repository to `repomix`, which clones it with `git` (or downloads a GitHub archive) itself, so the URL tools' address pinning does not apply. Instead the server checks before starting `repomix`: the host must be on an allowlist, by default `github.com`, `gitlab.com` and `bitbucket.org` (and their `www.` forms). `MD_GIT_HOSTS` replaces the list with comma-separated hostnames; `MD_GIT_HOSTS=*` allows any host. Only `https:`/`http:` URLs, `owner/repo` GitHub shorthand and SCP-style `git@host:path` addresses are accepted (`file://`, `ssh://` and `git://` are refused), and SCP-style addresses only for hosts on the list (default or `MD_GIT_HOSTS`), never under `*`. The host must then resolve only to public addresses; loopback, private, link-local and cloud-metadata answers are refused, as is a failed lookup. This is a pre-check, not a pin: `repomix` and `git` resolve the name again and follow HTTP redirects without re-checking them, so the allowlist is the boundary to rely on. `branch` (and a branch embedded in the URL, such as `/tree/<ref>`) must be a valid git ref name: at most 255 characters, not starting with `-` or `.`, with no spaces, control characters, `..`, `@{`, `\`, `~`, `^`, `:`, `?`, `*` or `[`, no path component starting with `.` or ending in `.lock`, and no trailing `/` or `.`. Each `repomix` or `markitdown` run is stopped after 5 minutes; `MD_CONVERTER_TIMEOUT_MS` changes the limit. The stop also kills the processes the tool started (such as `git`): on macOS and Linux through the tool's process group, on Windows with `taskkill /T`. Both tools run with `TMPDIR`, `TEMP` and `TMP` pointing at a private per-call temporary directory (for `markitdown`, the one holding its input copy), so `repomix`'s clone and any `markitdown` temporary files are removed when the run ends, stopped or not. Stopping the server with SIGINT, SIGTERM or SIGHUP kills the runs in progress the same way, then exits with status 130, 143 or 129 (128 plus the signal number).

Local-path tools in stdio mode can read any file the server process can read unless `MD_ALLOWED_PATHS` (or the older `MD_SHARE_DIR`) lists the permitted directories, separated by `:` (`;` on Windows). An empty or whitespace-only `MD_ALLOWED_PATHS` counts as unset, so `MD_SHARE_DIR` still applies. In both modes the server opens the file itself and converts a private copy of exactly the bytes it opened (Markdown reads go through the same opened handle), instead of letting `markitdown` reopen the path. The copy lives in a per-call temporary directory that is removed after every conversion, success or failure. Copying costs extra I/O, but it keeps the file's extension (which `markitdown` uses to pick a converter) and lets the size cap apply to the bytes actually read. Files over 50 MiB are refused by both the conversion tools and `get-markdown-file`, with or without an allowlist, including files that grow past the cap while being read. Only regular files are accepted: directories, FIFOs, sockets and devices are rejected, and a FIFO or device node (or a symlink to one) is refused before it is ever opened. With an allowlist, the server also resolves the path, opens the result with `O_NOFOLLOW` and checks where the *opened* file really is, so the converted bytes are those of a file that was inside an allowed directory when it was opened and checked; swapping a symlink or a parent directory afterwards cannot substitute a file from outside. The allowlist does not vouch for content: anyone who can write inside an allowed directory can still place arbitrary bytes there, including hard links to files they can read. On Linux the opened file's location comes from `/proc/self/fd`; other platforms (and Linux without `/proc`) re-resolve the path after opening and require the same device and inode, which rejects any swap still in place but cannot rule out an attacker swapping a directory twice in that short gap. Windows has no `O_NOFOLLOW` and relies on that comparison alone.

### Stdio environment variables

Read by the stdio server (`dist/index.js`); the remote service has its own table in [remote deployment](docs/REMOTE.md). `bun scripts/check-env-docs.ts` fails if a variable read under `src/` is missing here.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MD_ALLOWED_PATHS` | unset: any readable file | Directories the local-path tools may read, separated by `:` (`;` on Windows), `~` expanded; empty or whitespace-only counts as unset |
| `MD_SHARE_DIR` | unset | Older name for `MD_ALLOWED_PATHS`, used only when that is unset or empty |
| `MARKITDOWN_PATH` | `.venv/bin/markitdown` (`.venv\Scripts\markitdown.exe` on Windows) if present, else `markitdown` on `PATH` | The MarkItDown executable the conversion tools run |
| `REPOMIX_PATH` | `node_modules/.bin/repomix` if present, else `repomix` on `PATH` | The repomix executable `git-repo-to-markdown` runs |
| `MD_GIT_HOSTS` | `github.com`, `gitlab.com`, `bitbucket.org` and their `www.` forms | Comma-separated hosts `git-repo-to-markdown` may clone from (exact, case-insensitive); `*` allows any host |
| `MD_CONVERTER_TIMEOUT_MS` | `300000` (5 minutes) | Limit on one `markitdown` or `repomix` run in milliseconds; on expiry the tool and the processes it started are killed. A value that is not a positive number uses the default |
| `TMPDIR` (`TEMP`/`TMP` on Windows) | the system temporary directory | Where the per-call staging directories (`markdown_output_*`, `markdownify_repomix_*`) are created; each is removed when its call ends |
| `HTTPS_PROXY`, `HTTP_PROXY` (either case) | unset | Not used: URL downloads connect directly to the checked address; when set, the server prints a note on stderr at startup |
| `MD_TEST_NETWORK` | unset | Tests only: exactly `1` makes `bun test` run the tests that clone real GitHub repositories |

## Further documentation

Documentation site: [bxm156.github.io/markdownify-mcp](https://bxm156.github.io/markdownify-mcp/) renders these pages with search. Preview it locally with `python -m venv .venv && . .venv/bin/activate && pip install -r docs/requirements.txt && mkdocs serve`.

- [Fresh deployment quickstart](docs/QUICKSTART.md)
- [Remote HTTP settings and operations](docs/REMOTE.md)
- [Private-agent credentials, quotas and LiteLLM](docs/MULTITENANT.md)
- [Agent usage skill](SKILL.md)
- [Container images and Docker Hub publishing](docs/CONTAINERS.md)
- [Health monitoring: real readiness and LiteLLM 1.104 probes](docs/HEALTH.md). GET /livez (alias /healthz) is a liveness probe; GET /readyz returns 503 until storage, the converter and startup are ready and publishes only boolean checks. Authenticated agents can call `get_service_health` for their own queue/reservation metrics, configured limits and effective limits; identity-free probes never gain file access.

## License

[MIT](LICENSE).
