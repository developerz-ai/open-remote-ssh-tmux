# CI and acceptance records

Moved out of the root `CLAUDE.md`, which says when to read it.

## CI

**CI gates** (`.github/workflows/`; shared steps in `.github/actions/` and
`.github/scripts/`): every PR and push to `main`, Markdown-only changes included since the
docs have drift tests, runs the `check` job: `lint:package` (fixpack, must leave
`package.json` unchanged), then at once the `.vsix` build with its contents checked against
`.vscodeignore`, the unit tests under coverage thresholds (`npm run test:coverage`) and
`npm run lint` (zero warnings, typed rules), then commitlint. The `tmux-rig` job runs
2.6 and 3.8 on PRs, and 2.6, 3.0a, 3.4, 3.5a and 3.8 on pushes to `main`.
The additional 3.8a target in [`test/rig/compose.yml`](../test/rig/compose.yml) is
available locally, not through manual EDH dispatch. The dispatch menu still ends at
3.8, the scheduled EDH run defaults to 3.4, and the CI rig selections are unchanged.
Title edits do not rerun the rig. Only `main` runs the unit tests on Windows and macOS
(`unit-os`). A new push to a PR cancels its superseded run; every
job has a `timeout-minutes`; the PR/main jobs restore a cached `node_modules` and rig image,
the release workflows never restore a cache. `publish.yml` runs on a `v*` tag only, refuses a
tag that is not `v` + the `package.json` version, and passes the same `check.sh` gate before it
creates the GitHub Release (Open VSX only when the `PUBLISH_OPENVSX` variable is `yes`); it
is safe to re-run. `npm audit` and zizmor run weekly in `audit.yml`; a PR runs zizmor only when it
changes `.github`.
`edh.yml` runs the real-VSCodium acceptance rows (`test/rig/edh/`) weekly and on demand.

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
