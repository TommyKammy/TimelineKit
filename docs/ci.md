# CI

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on GitHub-hosted `ubuntu-24.04` for pushes to `main`,
pull requests targeting `main`, and manual dispatches. There are no path filters: every change runs every gate.
Permissions are `contents: read`, checkout does not persist credentials, and concurrent runs for the same ref are
cancelled for pull requests only.

The workflow is the source of truth for commands, versions, and pins.

## Jobs

All jobs are independent (no `needs`) and pin their own toolchain. Each job runs checkout, then pnpm `10.34.9`
(`run_install: false`), then the Node version, then `pnpm install --frozen-lockfile`.

| Job | Runner | Node | Timeout | Gates |
| --- | --- | --- | --- | --- |
| `verify` | ubuntu-24.04 | `24.22.2` and `26.13.0` matrix, `fail-fast: false` | 20 min | `pnpm verify` (build, typecheck, unit tests, Node smoke, package boundaries), then `pnpm verify:consumers` |
| `browser` | ubuntu-24.04 | `26.13.0` | 35 min | `pnpm build`, `pnpm typecheck:integration`, `pnpm test:browser --workers=2`, `pnpm test:integration --workers=2` in that order |
| `bundles` | ubuntu-24.04 | `26.13.0` | 20 min | `pnpm verify:bundles` (rebuild, then `--check` against the committed record) |

The `verify` job installs Chromium (`--with-deps chromium`) because `pnpm verify:consumers` launches a real
browser against the packed tarballs. The `browser` job installs Chromium, Firefox, and WebKit and runs both
Playwright suites serially against the same three engines; the two suites use distinct strict ports (`4173` for
the UI suite, `4183` for the integration host), so they cannot collide. Fonts are installed so screenshot
artifacts render Japanese text, and because the UI specs assert layout metrics (`scrollWidth`/`offsetWidth`) that
depend on font metrics.

## Bundle record is a hard gate

A failure in `bundles` fails the workflow; the job is not advisory and does not use `continue-on-error`.

`node scripts/measure-bundles.mjs --check` compares more than the budget totals. Its comparison record includes
the complete toolchain (`node`, `pnpm`, `vite`, `rolldown`, `typescript`, `playwright` versions), the fixed build
conditions, and the emitted bytes (`artifactSha256`, `artifactSetSha256`, per-artifact gzip/Brotli sizes), and it
also verifies the bundle tables in `README.md`, `docs/release-notes-v0.1.md`, and `docs/distribution-guide.md`.
The record therefore only compares equal when the toolchain is exactly the one that produced it: Node
`v26.13.0`, pnpm `10.34.9`, Vite `8.4.0`, Rolldown `1.3.4`, TypeScript `7.0.2`, Playwright `1.65.1`. The job
pins Node `26.13.0` for that reason; `node-version: 26` may resolve a later patch and fail.

The record originated on macOS arm64. The comparison record contains no OS or architecture field and the build
strips absolute module-id comments to keep output machine-stable, so the check itself is not OS-specific by
design; it asks whether the pinned Ubuntu toolchain reproduces the committed bytes. Success applies to that
toolchain, not to every Linux environment. If this gate fails, that is an environment question to investigate,
not a stale record to refresh.

Never update the record to make CI pass: `pnpm measure:bundles` (`--write`) rewrites `docs/measurements/bundle.json`
and `docs/measurements/bundle.md`. Canonical measurement records are updated deliberately by a maintainer, never
by CI.

## Screenshots, records, and secrets

The Playwright suites capture screenshots for human review and never assert on pixels (`toHaveScreenshot` is not
used). The capture specs write into the tracked directories `test/browser/screenshots/` and
`test/integration/screenshots/`, so a CI run overwrites those files in its own throwaway workspace. CI never
stages or commits them, and never replaces the tracked macOS-rendered images with CI-rendered ones. Failure
artifacts are uploaded from `test-results/` only, on failure, with a 7-day retention; temporary SQLite databases,
control state files, and Playwright reports are not uploaded.

CI runs no performance measurement and does not rewrite canonical measurement records. It publishes nothing to a
registry. It uses no additional secrets, and it does not configure or require branch protection.

## Reproducing a job locally

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium firefox webkit   # add --with-deps on Linux
pnpm verify                 # verify job, minus the packed-consumer check
pnpm verify:consumers       # launches real Chromium against the packed tarballs
pnpm build && pnpm typecheck:integration
pnpm test:browser --workers=2
pnpm test:integration --workers=2
pnpm verify:bundles         # must use Node 26.13.0 to match the committed record
```

The suites own their servers on `127.0.0.1`: `4173` for `test:browser` and `4183` for `test:integration`. Both
use `reuseExistingServer: false`, so a stray listener on those ports fails the run instead of being reused.
