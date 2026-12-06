# Container builds and Docker Hub publication

The remote image runs the native HTTP MCP service and document converter. Supergateway is unnecessary for this entry point. It exposes `/mcp`, `/uploads/*`, `/livez` (alias `/healthz`, used by the image HEALTHCHECK) and `/readyz` on port 8000. The probe routes accept any Host so orchestrator probes work; all other routes still enforce the host allowlist. Each upload and conversion result belongs to one authenticated agent, including agents sharing a tenant.

The remote server supports Linux only and ships only as this Linux image. The process refuses to start on Windows; on a Windows host, run the container with Docker Desktop (see [the quickstart](QUICKSTART.md)).

## Build and run

From the repository root:

```sh
docker build -f Dockerfile.remote --build-arg VCS_REF="$(git rev-parse HEAD)" -t markdownify-remote:local .
```

The image compiles TypeScript with Bun 1.4.2, installs production JavaScript dependencies in a separate stage, and runs Node 24 with Python 3.12 and MarkItDown 0.1.5. The Node binary comes from the `NODE_IMAGE` build argument (default `node:24-bookworm-slim`; Node 24 is the only supported major); keep it on bookworm, the Debian release of the Python runtime stage, because only the binary is copied across. TypeScript and Bun are excluded from the final runtime. OCI labels include the source repository, license, revision (`VCS_REF`) and version (`VERSION`: `X.Y.Z` on release builds, `sha-<commit>` on `main` builds, `unknown` otherwise); provide them when building outside CI.

The container runs as UID/GID 10001. Persist `/data` in one named volume and run one server process per volume. Mount only the hashed agent registry at `/run/markdownify/agents.json`, read-only. Raw token files remain with their respective client runtimes. Secrets are excluded from the build context and never passed as Docker build arguments.

Follow [the fresh deployment quickstart](QUICKSTART.md) for credential provisioning, file permissions, and isolated client verification. [compose.multitenant.yaml](../compose.multitenant.yaml) builds locally and applies a read-only root filesystem, writable `/data`, bounded `/tmp`, resource limits, and dropped capabilities. Production traffic should terminate HTTPS at a reverse proxy preserving `Authorization` and `X-Upload-Token`, routing both `/mcp` and `/uploads/*`, and permitting PUT. Set the public HTTPS origin and host allowlist accordingly.

On SIGTERM, SIGINT or SIGHUP the server stops converters and releases the data-volume lock, and forces exit 1 if that takes longer than `MD_SHUTDOWN_TIMEOUT_MS` (default 10,000). Keep the container stop grace period (`stop_grace_period: 15s` in the bundled Compose files) above that value, or the runtime sends SIGKILL first and leaves `.lock` behind. When `MD_SHUTDOWN_TIMEOUT_MS` is above 15,000 the server still starts, but first writes one JSON line to stderr, `{"event":"shutdown_timeout_warning","shutdown_timeout_ms":20000,"ceiling_ms":15000}` for a value of 20,000. The ceiling is fixed at the bundled grace period, so if your runtime allows longer, raise its grace period above the timeout and treat the warning as a reminder to check it.

Restart behaviour: a running server refreshes `/data/.lock` every 5 seconds. After a SIGKILL, an OOM kill or a host crash the lock stays behind, and with `restart: unless-stopped` the next starts exit 1 with `Data directory is in use` until the lock has not been modified for `MD_LOCK_STALE_AFTER_MS` (default 60,000). The next start then reclaims it, logs `{"event":"stale_lock_reclaimed","age_ms":N}` and serves normally; a conversion that was running is reported as the retryable `CONVERSION_INTERRUPTED`. Docker's restart backoff means this usually takes a few restarts, about a minute in all. With `MD_LOCK_STALE_AFTER_MS=0` nothing is reclaimed, and the container keeps restarting until an operator stops it and removes the lock (`docker compose -f <compose file> run --rm --no-deps --entrypoint rm markdownify -f /data/.lock`; see [the data volume lock](MULTITENANT.md#the-data-volume-lock)). If a server ever finds its lock taken over by another process, it logs `{"event":"lock_lost"}`, shuts down and exits 1 without touching the other process's lock; restarts then keep failing while that process holds the volume, because only one server may use it.

The image includes `/app/SKILL.md`, deployment documents, and the example client compiled to `/app/examples/upload-and-convert.js`, which runs with the image's Node and needs no Bun. The client needs its own file access and credential. From the host, run it in a throwaway container on the server container's network namespace, with the input mounted read-only and the output on a writable mount: `docker run --rm --network container:<server> -e MCP_TOKEN -v "$PWD/in:/in:ro" -v "$PWD/out:/out" --user "$(id -u)" <image> node examples/upload-and-convert.js /in/report.pdf /out/report.md` (`MCP_URL` defaults to `http://localhost:8000/mcp`). The TypeScript source is `examples/upload-and-convert.ts` in the repository and also runs directly under Bun or Node 24.2+. Credentials are supplied at runtime, not embedded in documentation or image layers.

## Docker Hub configuration

The publication target is **`bryanmarty/markdownify-mcp`**. In this GitHub repository, open **Settings → Secrets and variables → Actions → New repository secret** and configure:

| Repository secret | Value supplied privately by the operator |
| --- | --- |
| `DOCKERHUB_USERNAME` | Docker Hub login with write access to `bryanmarty/markdownify-mcp` |
| `DOCKERHUB_TOKEN` | Docker Hub personal access token with permission to push to that repository |

Use a token rather than an account password. Do not paste either credential into issues, PR descriptions, source files, or chat. Create the target Docker Hub repository and choose its visibility before enabling publication.

[Docker Hub publication](../.github/workflows/docker-publish.yml) runs on pushes to `main`, on release tags `vX.Y.Z`, and on manual dispatches selecting either. Other branches cannot publish. It checks out the event commit, builds/tests the source, runs real converter checks, loads a `linux/amd64` image, and exercises the actual image with three disposable agent credentials. Only after those checks does it log into Docker Hub and tag/push that same tested image; there is no second rebuild.

Successful configured runs publish these tags:

| Tag | Pushed by | Moves? |
| --- | --- | --- |
| `X.Y.Z` (for example `1.2.0`) | release tag `vX.Y.Z` | no: one release |
| `X.Y` (for example `1.2`) | release tag, when it is the newest patch of `X.Y` | yes: newest patch of that minor |
| `X` (for example `1`) | release tag, when it is the newest release of major `X` | yes: newest release of that major |
| `latest` | every `main` commit, and a release tag that is the newest release overall | yes: newest `main` commit or release |
| `sha-<full commit SHA>` | every `main` commit | no: one commit |

**Pin `X.Y.Z` in production** (or its digest), and upgrade deliberately after reading [the changelog](https://github.com/bxm156/markdownify-mcp/blob/main/CHANGELOG.md). `X.Y` and `X` pick up later patch or minor releases automatically; `latest` follows `main` and may contain unreleased changes. A patch tagged for an older line (say `1.1.5` after `1.2.0`) moves only `1.1`, never `1` or `latest`. Release images carry `org.opencontainers.image.version` = `X.Y.Z`.

A release run refuses a tag that is not exactly `vX.Y.Z` or that differs from `v` plus the `version` in `package.json`, or whose version has no `## [X.Y.Z] - YYYY-MM-DD` section in `CHANGELOG.md`, before any test runs. After the image is pushed, a separate job with `contents: write` creates the GitHub Release for the tag, with that version's section of `CHANGELOG.md` as its notes (a missing section fails the job). How to cut a release: [.github/workflows/CLAUDE.md](../.github/workflows/CLAUDE.md#releasing).

Missing secrets leave the validation green and explicitly report that publication was skipped. A failing check stops publication. Concurrent publication runs (main and tags) are serialized, and a `main` run skips publication if `main` has already advanced before the publication check. PR validation remains in the separate Remote MVP workflow; untrusted PRs do not receive Docker Hub secrets.

The current workflow publishes only `linux/amd64`; it makes no claim about tested ARM images. For fully reproducible selection pin the digest of a release (`bryanmarty/markdownify-mcp:1.2.0@sha256:...`): version and commit tags identify the tested source, but Docker Hub tags can be overwritten by operators. For example:

```sh
docker pull bryanmarty/markdownify-mcp:1.2.0
```

Publication is not deployment: it does not start a publicly hosted server or configure a LiteLLM installation.

References: [Docker's test-before-push pattern](https://docs.docker.com/build/ci/github-actions/test-before-push/), [Docker Hub login action](https://github.com/docker/login-action), and [Docker build action](https://github.com/docker/build-push-action).
