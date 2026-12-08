# CI speed

Read this for a change meant to make CI faster, and when writing a new
workflow. Each rule names the setting per ecosystem; use the row for the
project's stack and skip the rest.

## Measure before and after

A speed change is proven by job times, not by the diff.

- Baseline: the newest green run on `main` for each workflow you touch,
  per job: `gh run view <run-id> --json jobs --jq '.jobs[] | {name,
  startedAt, completedAt}'`.
- After: the same jobs on your branch, from the second run after the
  change. The first run fills the caches, so it measures the cold path;
  report both when caching is the change.
- Coverage parity: the number of tests run, and every value of every matrix
  dimension (OS, architecture, language version, dependency mode,
  filesystem), before and after. A speedup that runs fewer tests or drops a
  value is a coverage change, and the pull request says so in its title.

Report a table: job, before, after (warm), after (cold), run links.

## Run tests in parallel

The biggest single win on most suites, on every OS.

| Stack | Setting |
|---|---|
| Python | `pytest-xdist` in the dev dependencies, `pytest -n auto` in CI and release workflows |
| Node | Jest and Vitest already run files in parallel; remove `--runInBand` or `--no-file-parallelism` from CI unless a comment says why |
| Go | packages run in parallel by default; `t.Parallel()` inside slow packages |
| Rust | `cargo nextest run` |
| Ruby | `parallel_tests` |

Parallel runs expose shared state: a fixed port, a fixed temp path, a shared
database row, a test that depends on another's side effect. Fix the test's
isolation; a test that only passes serially is a bug, not a reason to keep
one worker.

## Test each thing once

Run the full suite once, against the artifact that ships (the installed
wheel, the built binary, the image). Other forms of the same code (the
source checkout, an sdist, a second package format) get a smoke test plus
only the modules that behave differently there, such as filesystem or
persistence code. A publish workflow that already tests the rebuilt
artifact runs only checkout-only tests before the build.

## Pairwise matrices

A Cartesian matrix multiplies every dimension; most of its cells add no
new combination. List the cells explicitly with `include:` so that every
value of every dimension appears, and every pair of values from any two
dimensions appears in at least one cell (by hand for small matrices, or a
pairwise generator such as PICT). Keep a full-matrix qualification as a
manual, opt-in run when the release workflow already qualifies the exact
artifact before upload.

## Pin the toolchain once

Write the tool version in the one file the stack reads, and let workflows
read that file:

| Stack | Source of truth | Workflow reads it with |
|---|---|---|
| Python with uv | `[tool.uv] required-version` in `pyproject.toml` | `astral-sh/setup-uv` `version` input |
| Node | `packageManager` and `engines` in `package.json`, or `.nvmrc` | `actions/setup-node` `node-version-file` |
| Go | `go` and `toolchain` in `go.mod` | `actions/setup-go` `go-version-file: go.mod` |
| Rust | `rust-toolchain.toml` | rustup reads it on its own |
| Containers | base image by tag and `@sha256:` digest | one `ARG` in the Dockerfile |

Where a copy cannot be avoided (a version with its checksum in a workflow,
a digest in a Dockerfile), add a test that reads every copy and fails when
one drifts from the source of truth. Bots such as Dependabot update one
copy at a time; the test catches the rest.

## Cache dependencies, keyed on the lockfile

| Stack | Setting |
|---|---|
| Python with uv | `astral-sh/setup-uv` with `enable-cache: true` and `cache-dependency-glob: uv.lock`, set in release workflows too; do not rely on the default there |
| Node | `actions/setup-node` with `cache: npm` (or `pnpm`, `yarn`) and `cache-dependency-path` on the lockfile |
| Go | `actions/setup-go` caches by default, keyed on `go.sum` |
| Rust | `Swatinem/rust-cache` |
| pre-commit and other tool environments | `actions/cache` on `~/.cache/pre-commit`, key `${{ runner.os }}-pre-commit-${{ hashFiles('.pre-commit-config.yaml') }}` |

Cache the package manager's download cache, not `node_modules` or a virtual
environment: an installed tree restored onto a different runner image
breaks in ways a fresh install never does. Every key includes the hash of
the file that defines what is cached, so a dependency change misses the
cache instead of restoring stale content.

## Cache Docker layers

Build with `docker/setup-buildx-action` and `docker/build-push-action`,
one cache scope per architecture:

```yaml
cache-from: type=gha,scope=docker-amd64
cache-to: ${{ github.event_name == 'push' && 'type=gha,mode=max,scope=docker-amd64,ignore-error=true' || '' }}
```

Writing the cache only on `push` keeps fork and Dependabot pull requests,
whose tokens cannot write, from failing, and keeps pull request branches
from filling the cache with layers nobody reuses. Order the Dockerfile so
that dependency installation comes before copying the source.

## Windows runners

Windows Defender scans every file a dependency install or test run writes.
Exclude the workspace and temp folders before installing, best-effort so a
runner permission change never fails the job:

```yaml
- name: Exclude workspace and temp folders from Windows Defender
  if: runner.os == 'Windows'
  shell: pwsh
  run: |
    try {
      Add-MpPreference -ExclusionPath $env:GITHUB_WORKSPACE, $env:RUNNER_TEMP
    } catch {
      Write-Warning $_.Exception.Message
    }
```

## Cancel superseded runs

In the CI workflow, cancel a run when a newer push to the same pull request
arrives, and let every run on `main` finish, since each one is the record
of that commit:

```yaml
concurrency:
  group: ci-${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}
```

Release, publish and deploy workflows set `cancel-in-progress: false`: a
cancelled release can stop between upload and tag. A concurrency group
also replaces a waiting run with the newer one even then. That suits a
release that ships only the newest `main` commit; a workflow that must
run for every commit uses a group per commit (`${{ github.sha }}`) or
none.
