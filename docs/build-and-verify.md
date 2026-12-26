# CI and acceptance records

Moved out of the root `CLAUDE.md`, which says when to read it.

## CI

**CI gates** (`.github/workflows/`; shared steps in `.github/actions/` and
`.github/scripts/`): every PR and push to `main`, Markdown-only changes included since the
docs have drift tests, runs the `check` job: `lint:package` (fixpack, must leave
`package.json` unchanged), then at once the `.vsix` build with its contents checked against
`.vscodeignore`, the unit tests under coverage thresholds (`npm run test:coverage`) and
`npm run lint` (zero warnings, typed rules), then commitlint. The `tmux-rig` job runs once per
tmux version: the oldest and newest on PR open, reopen or push, all of them on pushes to `main`,
where `unit-os` also runs the unit tests on Windows and macOS. A PR title edit triggers `check`
but not `tmux-rig`. A new push to a PR cancels its superseded run; every
job has a `timeout-minutes`; the PR/main jobs restore a cached `node_modules` and rig image,
the release workflows never restore a cache. `publish.yml` runs on a `v*` tag only, refuses a
tag that is not `v` + the `package.json` version, and passes the same `check.sh` gate before it
creates the GitHub Release (Open VSX only when the `PUBLISH_OPENVSX` variable is `yes`); it
is safe to re-run. `audit.yml` runs `npm audit` and zizmor on Mondays at 06:00 UTC and on demand.
Separately, the PR check runs zizmor when the PR changes `.github` or the diff cannot be read.
`edh.yml` runs the real-VSCodium acceptance rows (`test/rig/edh/`) on Saturdays at 04:00 UTC
with tmux 3.4, or on demand with any rig version.

## Acceptance runs

The v1.0.0 F5 acceptance run
([`results-2026-07-24.md`](plans/2026/07/24/101-v1-tmux-release/results-2026-07-24.md),
matrix in
[`09-verify.md`](plans/2026/07/24/101-v1-tmux-release/09-verify.md)) is
superseded by the hardening sweep's run
([`101-bulletproof-hardening-sweep/09-verify.md`](plans/2026/11/13/101-bulletproof-hardening-sweep/09-verify.md)),
itself superseded row by row by the bug sweep's
([`results-2026-11-26.md`](plans/2026/11/26/101-bug-sweep/results-2026-11-26.md))
and by v1.6.0's
([`results-2026-12-22.md`](plans/2026/12/22/101-v1.6.0/results-2026-12-22.md));
read the newest results file before trusting a row.
