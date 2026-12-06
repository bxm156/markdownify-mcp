# CLAUDE.md (.github/workflows/)

Guidance for agents editing CI. GitHub only runs `*.yml`/`*.yaml` here; this
file is documentation. `mise.toml` at the repository root pins Bun 1.4.2, Node 24, Python 3.12 and uv for
every workflow: each job that needs them runs `jdx/mise-action@v5` once (docs.yml with `install_args: python`),
which installs them, caches them and puts their bin directories on PATH, so installed Python tools
(`markitdown`, `mkdocs`) are found too. Python packages are installed with `uv pip install --system ...` (several times
faster than pip; docs.yml still uses pip). Do not add `setup-bun`, `setup-node`, `setup-python` or `setup-uv` steps.
Also pinned everywhere:
markitdown 0.1.5 (`markitdown[pdf,docx,xlsx,pptx]==0.1.5`), LiteLLM 1.104.0
(`litellm[mcp]==1.104.0`). `Dockerfile.remote` takes the Node image from
`ARG NODE_IMAGE` (default `node:24-bookworm-slim`) and pins Python 3.12 and
`markitdown[pdf,docx,xlsx,pptx]==0.1.5`. Node 24 is the only supported runtime
(`engines.node` `>=24.2`): no job has a Node matrix.
Actions, all on Node 24 runtimes (`runs.using: node24`): `actions/checkout@v5`, `jdx/mise-action@v5`,
and in docs.yml `actions/configure-pages@v6`,
`actions/deploy-pages@v5`, `actions/upload-pages-artifact@v5` (a composite action over
`actions/upload-artifact@v7`, also node24; v3 and v4 used upload-artifact v4, node20). The stdio
`Dockerfile` pins Bun 1.4.2 and `markitdown[all]==0.1.5` (audio/OCR tools) and uses
the base image's Debian `python3` (`oven/bun:1.4.2-debian` is trixie, so 3.13) plus
ffmpeg, deliberately without a second Python toolchain. Change a pin in `mise.toml`,
every workflow and both Dockerfiles together. All
workflows use `permissions: contents: read` unless stated.

## remote-mvp.yml ("Remote MVP")

Triggers: `pull_request` and `push` to `main` (a push to a PR branch would otherwise run everything twice; a
branch without a PR gets no run). Concurrency group per workflow and ref; a newer PR commit cancels the older
run, runs on `main` are never cancelled. No secrets. Jobs `tests`, `smokes` and `image` run in parallel so the
required check takes as long as the slowest of them, not their sum.

- Job `tests` (15 min): checks that `node --version` on PATH is 24.x (Node-only tests would otherwise skip
  silently); `bun install --frozen-lockfile --ignore-scripts`; `bun run typecheck` (tests, scripts, examples);
  `bun scripts/check-env-docs.ts` (every `MD_*` in `src/remote` is in the `docs/REMOTE.md` table, and every
  `MD_*` or `process.env` read in `src/*.ts` is in the README's "Stdio environment variables" table); an
  `ast`-based guard that fails on any `assert` statement in `scripts/*.py` and `mkdocs_hooks.py` (`python -O`
  strips them, use `raise`); markitdown; `bun run build`; full `bun test` with `MD_TEST_NETWORK=1` (once: it
  includes `src/remote`); the fixture generator test (`create_remote_fixtures_test.py`, also under `-O`).
- Job `smokes` (15 min): build, markitdown and LiteLLM in one `uv pip install`, then `remote-converter-smoke.ts`
  and `jwt-http-smoke.ts` against the compiled Node server, the JWT smoke again with
  `NODE_OPTIONS=--throw-deprecation` (inherited by the spawned server), the LiteLLM 1.104 anonymous health smoke
  (`litellm-health-smoke.py`, also under `-O`) and `litellm_health_smoke_test.py` under `-O` (rejects 403, 500,
  timeout, unexpected success).
- Job `image` (15 min; mise installs only Bun and Node): `docker/build-push-action@v7` builds `Dockerfile.remote`
  (`NODE_IMAGE=node:24-bookworm-slim`, `load: true`, tag `markdownify-remote:ci`) with the GitHub Actions layer
  cache (`type=gha`, scope `remote-image`, `mode=max`); then a check that `node -p process.version` in the image
  is 24.x and `ldd /usr/local/bin/node` has no `not found`, and two containers: single-key
  (`remote-http-smoke.ts` plus `examples/upload-and-convert.ts` on `src/sample-data/test.pdf`) and a disposable
  three-agent registry (`create-test-agent-registry.ts`, `multitenant-http-smoke.ts`, the example as agent "a").
  Each container waits with `scripts/wait-for-container.sh <name>`, which needs `/readyz` 200 and Docker
  HEALTHCHECK `healthy` (90 s default; dumps health log and container logs on failure). Containers are removed
  by an `EXIT` trap.
- Job `remote` (`needs: [tests, smokes, image]`, `if: always()`): the one required status check for branch
  protection. It fails unless all three results are `success`, so a skipped or cancelled job cannot pass the
  gate. Keep the name; add a new required job to its `needs`.
- Job `stdio-and-compose` (25 min, not required): `bash -n` on `scripts/*.sh` and `setup.sh`; `shellcheck -x`;
  `scripts/docker-smoke-test.test.sh` (no Docker needed); `docker compose config -q` for
  compose.remote/multitenant/jwt using copies of `.env.*.example` and a placeholder `secrets/agents.json`; then
  the stdio `Dockerfile` built with the layer cache (scope `stdio-image`) and `scripts/docker-smoke-test.sh`
  with `SKIP_BUILD=1`, which converts a PDF over stdio in that image.

The layer cache is an optimisation only: a cold cache rebuilds everything. A PR reads and writes its own cache
and reads `main`'s. `docker-publish.yml` builds without it, so a published image never comes from cached layers.

## docker-publish.yml ("Docker Hub publication")

Triggers: `push` to `main`, `push` of tags `v*.*.*`, and `workflow_dispatch`; job
guarded by `github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')`.
Concurrency group `dockerhub-publish` (main and tag runs share it), never cancelled, with
`queue: max` so a pending release-tag run is not replaced by a newer main push. Jobs
`test-and-publish` (25 min) and `release` (5 min). Checkout uses `fetch-depth: 0` (the tag
checks need main and the earlier tags).

- Step "Validate the release tag" (`id: release`) runs before the tests so a wrong tag fails
  fast. A main run passes through. A `refs/tags/v*` run fails unless the tag is exactly
  `vX.Y.Z`, equals `v` + `package.json`'s `version`, `CHANGELOG.md` has a `## [X.Y.Z] - `
  heading and the commit is on main (`git merge-base --is-ancestor HEAD origin/main`). It
  outputs `version` and `newest_minor`, `newest_major`: whether X.Y.Z is the highest
  `vX.Y.Z` tag on main (`git tag --merged origin/main`, `sort -V`) in its minor series and its
  major series. A refused tag that stays on main counts too: delete it before retagging.
- Step "Resolve image tags and labels" (`id: meta`, `docker/metadata-action@v6`, `flavor: latest=false`):
  main -> `sha-<SHA>` and `latest`; a tag -> `X.Y.Z`, plus `X.Y` and `X` only when
  `newest_minor` / `newest_major` are true, so a patch for an older line never moves them
  backwards. `latest` is pushed by main runs only, never by a tag. It also generates the OCI
  labels (version, revision, created, source); title, description and license are passed
  explicitly because the generated ones would replace `Dockerfile.remote`'s.

- Re-runs the cheap or image-relevant source checks (typecheck, env docs check,
  assert guard, build, `MD_TEST_NETWORK=1 bun test` (once; markitdown and LiteLLM installed with uv), converter/JWT/LiteLLM smokes
  (JWT also with `NODE_OPTIONS=--throw-deprecation`),
  `bash -n`, shellcheck, the stdio smoke's Docker-free test, fixture test, `docker compose config -q`
  for the three compose files). It relies on remote-mvp.yml for `docker-smoke-test.sh`
  (a second image build of the unpublished stdio Dockerfile), the single-key container
  smoke, and the LiteLLM `-O` run and negative-path harness. Then it builds
  `Dockerfile.remote` (linux/amd64, `VCS_REF=$GITHUB_SHA`, the labels from the meta step,
  tagged `markdownify-remote:publish-candidate` and with every Docker Hub tag, `load: true`,
  `push: false`) without registry credentials, checks that its `node` is 24.x and
  `ldd /usr/local/bin/node` has no `not found`, and tests that image with three
  disposable agents: the multitenant smoke, then `examples/upload-and-convert.ts` as
  agent "a" under Bun, under Node (`--experimental-strip-types`) and the compiled
  `examples/upload-and-convert.js` inside the image (`--network container:<name>`),
  the same three runs as remote-mvp.yml's single-key step.
- A "Check publication configuration" step sets `ready=true` only if secrets
  `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` exist, `IMAGE_NAME` is valid
  (`bryanmarty/markdownify-mcp`), and, on main runs only, `main` has not advanced past
  `$GITHUB_SHA` (`git ls-remote`). Otherwise it reports a skip in the step summary and stays green.
- Only then: `docker/login-action`, then `docker push` of each Docker Hub tag the build
  step already put on the tested image (output `published=true`). No rebuild after testing. Secrets are
  used only in the config check and the login step.
- Job `release` (`needs: test-and-publish`; only for `refs/tags/v*` and only when the
  image was published) is the only job with `permissions: contents: write`. Its own step
  "Recheck that this is the newest release" (`id: newest`, checkout with `fetch-depth: 0`) decides
  from the tags as they are when the job runs whether X.Y.Z is the highest `vX.Y.Z` tag on main;
  it is not taken from the publication job, whose answer is stale when only this job is re-run
  after a newer release. It extracts
  the `## [X.Y.Z]` section of `CHANGELOG.md` with awk (up to the next `## [` heading or the
  link definitions; an empty section fails), appends the pushed image tags, and creates the
  release with `gh release create --verify-tag --notes-file ... --latest=<newest>` (`GH_TOKEN` is
  `github.token`). An existing release for the tag is left unchanged. When `newest` is true,
  `EndBug/latest-tag` (third party, pinned to a commit SHA because it runs with `contents: write`)
  then force-moves the git tag `latest` to the release commit. Job outputs carry tag names
  without the image name: the runner drops an output that contains a secret's value, and the
  Docker Hub user name is the image's namespace.

## Releasing

1. On a branch: bump `version` in `package.json` (`bun install --frozen-lockfile` must
   stay clean; the version is not in `bun.lock`) and move the `[Unreleased]` entries of
   `CHANGELOG.md` into a new `## [X.Y.Z] - YYYY-MM-DD` section dated the day you will tag (Keep a Changelog; update
   the link definitions at the bottom). Open a PR and merge it to `main`.
2. Tag the merge commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. `docker-publish.yml` re-runs every check on the tag, refuses a tag that does not match
   `package.json` or is not on `main`, pushes `X.Y.Z` (and `X.Y`, `X` when it is the newest of
   that series; never the image tag `latest`, which follows `main`), then creates the GitHub
   Release from the changelog section and moves the git tag `latest` when it is the newest release. A failed run can be retried
   with "Re-run jobs" or a `workflow_dispatch` selecting the tag; never move a pushed tag.
   Pre-release suffixes (`v1.3.0-rc.1`) are not supported.

## docs.yml ("Docs")

Triggers: `pull_request` and `push` to `main`, both limited to `paths:`
(docs, `mkdocs.yml`, `mkdocs_hooks.py`, README/SKILL/PLAN, LICENSE,
`examples/**`, `compose*.yaml`, `.env*.example`, `Dockerfile.remote`,
`scripts/**`, `src/remote/**`, `docker-publish.yml`, `docs.yml`,
`remote-mvp.yml`), plus `workflow_dispatch`. Job `build` (10 min): Python 3.12 with
pip cache, `pip install -r docs/requirements.txt`, `python mkdocs_hooks.py`,
`mkdocs build --strict`; uploads the Pages artifact only on `main`. Job
`deploy` (10 min, `needs: build`, main only, concurrency group `pages` without
cancel) has `pages: write`, `id-token: write`, environment `github-pages`, and
runs `configure-pages` (`enablement: true`) and `deploy-pages`. Use the same
checkout/setup-python majors as the other workflows.

## cross-platform.yml ("Cross-platform")

Triggers: `pull_request` and `push` to `main`, same concurrency rule as Remote MVP. One job on `macos-latest`
(20 min, not required). Windows is no longer tested: it is not a supported platform. Installs real markitdown
so converter tests run instead of skipping, checks `markitdown` and `Bun.which('markitdown')` resolve on PATH,
then `bun run typecheck`, `bun run build` and the stdio tests only, which is every file in `src/*.test.ts`:
`utils`, `Markdownify`, `download`, `server`, `tools`, `index`, `proxyWarning`.
Remote tests (`src/remote`) are deliberately excluded: the remote server is Linux-only.

## Rules

- Validate YAML locally: `uv run --no-project --with pyyaml python -c "import sys,yaml; [yaml.safe_load(open(f)) for f in sys.argv[1:]]" .github/workflows/*.yml`.
- Keep LF line endings. Use `bun`, never npm/pnpm/yarn, in steps.
- Do not add Windows runners, or macOS runners for remote tests.
- `docker-publish.yml` repeats most `remote-mvp.yml` checks before the push; when
  you add a check that should gate publishing, add it to both.
- CI time: the required path is `max(tests, smokes, image)` plus the `remote` gate. Put a new step in the job
  that has the tools it needs and the most slack, and never run a suite twice.
- A new script used in CI that affects docs (linked or documented) must also be
  added to the `paths:` filter in `docs.yml` (both `pull_request` and `push`).
- Docker steps cannot run in the Claude cloud container. Say so in the PR
  description and rely on CI for container steps.
- Keep each job under its `timeout-minutes`; raise the timeout deliberately if
  you add steps, and prefer fewer container starts.
