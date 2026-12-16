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
| `verify` | ubuntu-24.04 | `24.22.2` and `26.13.0` matrix, `fail-fast: false` | 20 min | `pnpm verify` (build, typecheck, unit tests, Node smoke, package boundaries), then `pnpm test:history`, `pnpm test:bookmarks` (SQLite), and `pnpm verify:consumers` |
| `node22-consumers` | ubuntu-24.04 | install on `26.13.0`, then `22.23.0` | 15 min | on Node 22 LTS: build `@timelinekit/core` and `@timelinekit/element`, `pnpm check:node22-consumers` (engines, ES2022 lib, no `node:` / third-party imports, load every Node-importable entry), `pnpm smoke`, and their unit tests |
| `browser` | ubuntu-24.04 | `26.13.0` | 35 min | `pnpm build`, `pnpm typecheck:integration`, `pnpm test:browser --workers=2`, `pnpm test:integration --workers=2` in that order |
| `v02` (Nobita adapter and integration) | ubuntu-24.04 | `26.13.0` | 45 min | Pinned Nobita build, packed consumers, navigation and HTTP scenarios, keyboard, CSP and Trusted Types |
| `bundles` | ubuntu-24.04 | `26.13.0` | 20 min | `pnpm verify:bundles` (rebuild, then `--check` against the committed record) |

The `node22-consumers` job guards the consumer runtime boundary. The two shipped packages declare
`engines.node >=22.0.0` for host applications on Node 22 LTS, while the workspace root (dev tooling, `node:sqlite`
in the reference host) stays at `>=24.0.0`. Dependencies are therefore installed on the toolchain Node, and the job
then switches the same checkout to Node 22 LTS before building and testing the two packages.

The `verify` job installs Chromium (`--with-deps chromium`) because `pnpm verify:consumers` launches a real
browser against the packed tarballs. The `browser` job installs Chromium, Firefox, and WebKit and runs both
Playwright suites serially against the same three engines; the two suites use distinct strict ports (`4173` for
the UI suite, `4183` for the integration host), so they cannot collide. Fonts are installed so screenshot
artifacts render Japanese text, and because the UI specs assert layout metrics (`scrollWidth`/`offsetWidth`) that
depend on font metrics.

## Bundle record is a hard gate

A failure in `bundles` fails the workflow; the job is not advisory and does not use `continue-on-error`.

`node scripts/measure-bundles.mjs --check` compares more than the budget totals. Its comparison record includes
the complete toolchain (`node`, `zlib`, `brotli`, `pnpm`, `vite`, `rolldown`, `typescript`, `playwright`
versions), the fixed build conditions, and the emitted bytes (`artifactSha256`, `artifactSetSha256`, per-artifact
gzip/Brotli sizes), and it also verifies the bundle tables in `README.md`, `docs/release-notes-v0.1.md`, and
`docs/distribution-guide.md`. The record only compares equal on exactly the toolchain that produced it:

| Component | Required |
| --- | --- |
| Node | `v26.13.0`, official nodejs.org distribution build |
| zlib | `1.3.2.1-motley-456ae73` |
| Brotli | `1.2.0` |
| pnpm / Vite / Rolldown / TypeScript / Playwright | `10.34.9` / `8.4.0` / `1.3.4` / `7.0.2` / `1.65.1` |

The compression versions matter as much as the Node version: gzip and Brotli bytes come from the compression
library built into or linked by the Node binary, so the same Node `26.13.0` can still produce different sizes. A
Homebrew build of `26.13.0` links the macOS system zlib `1.2.12`, which `--check` reports as a toolchain
mismatch before it looks at the documented rows; otherwise only the size delta would be visible. The `bundles`
job prints `node`, `zlib`, and `brotli` before the check. `node-version: 26` may resolve a later patch and fail,
so the job pins `26.13.0`.

The record is measured on macOS arm64 with that official build. The comparison record contains no OS or
architecture field and the build strips absolute module-id comments to keep output machine-stable, so the check
itself is not OS-specific by design; it asks whether the pinned Ubuntu toolchain reproduces the committed bytes.
Success applies to that toolchain, not to every Linux environment. If the check fails, that is an environment
question to investigate first, not a stale record to refresh.

### Baseline migration (2026-12-02, approved)

The committed record was re-measured with the official Node `26.13.0` distribution build, and the record schema
is now version `2` so that `zlib` and `brotli` are part of the compared toolchain. Raw bytes, the artifact-set
digests, and the Brotli sizes are identical to the earlier macOS measurement; only gzip moved
(6,114 → 6,135 B, 15,576 → 15,604 B, 35,250 → 35,379 B), because the compression build changed, not the
sources. The earlier record is kept as history rather than overwritten, at schema version `1`:

- [`bundle-homebrew-node26-2026-11-30.json`](measurements/bundle-homebrew-node26-2026-11-30.json)
- [`bundle-homebrew-node26-2026-11-30.md`](measurements/bundle-homebrew-node26-2026-11-30.md)

Moving from a macOS system-zlib build to the official distribution build was an explicit, maintainer-authorised
change of the measurement baseline, recorded here rather than applied silently by CI.

Never rewrite the record or the documented rows just to make CI pass. A failing check is an environment
question first; a baseline change is a deliberate, reviewed migration like the one above, performed by a
maintainer running `pnpm measure:bundles` on the required toolchain.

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
pnpm verify:bundles         # needs the official Node 26.13.0 build (zlib 1.3.2.1-motley-456ae73, Brotli 1.2.0)
```

The suites own their servers on `127.0.0.1`: `4173` for `test:browser` and `4183` for `test:integration`. Both
use `reuseExistingServer: false`, so a stray listener on those ports fails the run instead of being reused.
