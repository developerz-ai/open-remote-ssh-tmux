# Brief: weekly maintenance

Fired every Monday at 08:00 UTC by `schedules: maintain` (`mode: devops`, `outcome: pr`): one task
with a shell that delivers **at most one pull request**, or a stated reason none was owed.
The release judgement belongs to `release-due` (`.dz/schedules/release-due.md`, 07:00 UTC) and a red
`main` to the platform's red-main ask; do not repeat them here.

`CLAUDE.md` binds every change; `triage.non_goals` in `.dz/maintainer/maintainer.yml` are off limits.

## Rows

One per task below; the PR body (or the no-PR reason) gives each row's verdict.

- `gate`: `bin/check` passes on fresh `main`
- `tmux-release`: the newest tmux release is in the rig matrix
- `tool-pins`: zizmor and the EDH VSCodium pin are current
- `docs-truth`: `CLAUDE.md`, `README.md`, `docs/upstream-sync.md` and `.dz/` match the files

## Start

```sh
git fetch origin && git checkout -B chore/weekly-maintenance-$(date -u +%F) origin/main
gh run list --workflow ci-main.yml --branch main --event push --limit 1 --json conclusion,headSha
npm ci
```

If the newest push run of `ci-main.yml` on the `origin/main` tip did not conclude `success`, stop:
no PR is owed, the platform's red-main ask files a red `main`. If an open pull request titled
`chore(maintain): weekly maintenance …` exists, stop: last week's run is still in review.

## Tasks, in order

Do each task whose check fails. Each fix is its own commit (Conventional Commits, body lines
≤ 200 characters); all of them go on the one branch above.

### 1. `gate`: the local gate on fresh `main`

```sh
bin/check
```

- **Pass:** exit 0.
- **Fail:** fix the root cause (a test that fails on `main` first, then the code), never a retry, a
  skip or a weakened assertion. If the fix is bigger than this run, stop: no PR is owed; name the
  failure in the reason so a member can pick it up.

### 2. `tmux-release`: a new tmux release not in the rig

```sh
gh api repos/tmux/tmux/releases --jq '.[] | select(.prerelease | not) | .tag_name' | head -5
grep -E '^  tmux-' test/rig/compose.yml          # the matrix: one service per version
```

- **Pass:** the newest non-prerelease tag is a `tmux-<tag>` service in `test/rig/compose.yml`, and
  CI matrices and EDH dispatch choices select existing services and retain their approved coverage.
  Additional local rig targets need not appear in those workflow selections.
- **Fail:** add the missing release or restore a missing selected service. A letter release of a version
  already in the matrix (`3.8a` after `3.8`) replaces that version in place only when workflow
  selections can move with it; otherwise keep both services and their coverage reasons.
  Add a new minor or major beside the others, with
  a one-line reason in the comment block at the top of `compose.yml` (the previous "latest stable"
  line becomes "previous latest stable"). Never drop a version otherwise: removals are a member's call.
  1. `test/rig/compose.yml`: a service `tmux-<V>` like the others, `TMUX_VERSION: "<V>"` and
     `TMUX_SHA256` from the release asset, checked twice:
     `gh api repos/tmux/tmux/releases/tags/<V> --jq '.assets[] | select(.name == "tmux-<V>.tar.gz") | .digest'`
     and `curl -fsSL https://github.com/tmux/tmux/releases/download/<V>/tmux-<V>.tar.gz | sha256sum`.
     They must match; if the asset has no digest, the download's hash alone is used and the PR says so.
  2. Preserve the approved selections in `.github/workflows/ci-pr.yml`,
     `.github/workflows/ci-main.yml` and `.github/workflows/edh.yml` unless the platform can
     prove the workflow edit. If it cannot, retain the selected Compose services and add the
     new version alongside them for local use. Document that coverage difference and test the
     retained selections in `test/workflows.test.ts`.
  3. Update current rig lists in `CLAUDE.md`, `README.md` and `docs/idea/`, the README's tmux
     tested badge, and any affected CI description in `docs/build-and-verify.md`. Leave historical
     acceptance records as recorded.
  4. Read the release's `CHANGES` (`https://github.com/tmux/tmux/blob/<V>/CHANGES`). If it fixes a
     cause documented in the README, name the fixed version. The SSH rig is not EDH evidence.
     For Esc latency, cite EDH row 35 measurements for the new version or say end-to-end latency
     remains unverified.
  - Gates: run `npm run ci:lint` for workflow edits. Run `npm run test:tmux -- --require-docker <V>`
    when the Docker daemon and Compose are available; otherwise require the PR's `tmux rig (<V>)`
    CI job and say it was not run locally. If a new version fails the rig, describe the failure
    without weakening assertions or changing `src/tmux/*` in this run.

### 3. `tool-pins`: pins Dependabot cannot see

Dependabot covers npm, GitHub Actions and the rig's Docker base image weekly. These pins it does not:

- **zizmor:** `git grep -n -E 'zizmor==|ZIZMOR_VERSION' -- ':!*.md'` lists every pin (the `package.json`
  scripts, `.github/workflows/audit.yml` and the tests that hold them equal;
  `CONTRIBUTING.md` quotes the version in prose). Latest:
  `gh api repos/zizmorcore/zizmor/releases/latest --jq '.tag_name, .published_at'`. Behind by a release at least
  7 days old (the repo's cooldown, `update:ci`): bump every pin and the prose in one commit, then run
  `npm run ci:lint`. New findings on our workflows are fixed in the same PR (`npm run ci:lint:fix`
  only as a starting point); if they need a member's judgement, leave the pin and say why.
- **VSCodium for the EDH driver:** `VSCODIUM_VERSION` in `test/rig/edh/run.sh` against
  `gh api repos/VSCodium/vscodium/releases/latest --jq .tag_name`. Bump it (and both sha256 pins in
  that file, from the release's own `.sha256` assets) only if docker is available and the bumped
  driver passes `01-connect` and the zombie rows `06-exit-closes 07-churn 08-reopen-3x 09-revive-no-dup`
  (`npm run package`, then `test/rig/edh/run.sh <vsix> <rows…>`). `edh.yml` runs it weekly and
  on demand, not on pull requests, so an unrun bump is never shipped; say "not verified" in the reason instead.
- **Not here:** `engines.vscode` (`^1.90.0`) and `update:dts` (`1.90.0`) are a deliberate floor
  (VS Code 1.90 is the first Node 20 extension host; tests pin it). A newer VS Code is not drift.
  Raising the floor is a member's call. Any change to `dependencies` is also out: runtime dependencies
  need a member's review and this PR merges on green (`pr.auto_merge_scope: own`).

### 4. `docs-truth`: written claims against the files

Run the drift test and compare the inventories to the docs. Fix false claims in the docs, never the
code to match a doc.

```sh
# docs/architecture.md module map: every source module named, every named path real
npm test -- test/docs.test.ts --maxWorkers=1
# CLAUDE.md and docs/architecture.md counts: all TypeScript under src/ and the install scripts
git ls-files -z -- ':(glob)src/**/*.ts' | xargs -0 cat | wc -l
git ls-files -z -- ':(glob)src/scripts/*' | xargs -0 cat | wc -l
# every `npm run <script>` in CLAUDE.md, README.md, CONTRIBUTING.md and .dz/ exists
grep -rhoE 'npm run [[:alnum:]_][[:alnum:]_.:-]*' CLAUDE.md README.md CONTRIBUTING.md .dz | sort -u | while read -r _ _ s; do
  jq -e --arg s "$s" '.scripts[$s]' package.json >/dev/null || echo "no script: $s"; done
# Compare these job IDs to docs/build-and-verify.md, and the PR jobs to pr.required_checks
for workflow in .github/workflows/ci-pr.yml .github/workflows/ci-main.yml; do
  printf '%s\n' "$workflow"
  awk '/^[[:alnum:]_-]+:/ { in_jobs = ($0 ~ /^jobs:/) }
       in_jobs && /^  [[:alnum:]_-]+:[[:space:]]*(#.*)?$/ { sub(/:.*/, "", $1); print $1 }' "$workflow"
done
# docs/upstream-sync.md "Fork point" names the current sync point
git remote get-url upstream 2>/dev/null || git remote add upstream https://github.com/jeanp413/open-remote-ssh.git
git fetch --quiet upstream master && git merge-base origin/main upstream/master
# path:line citations in the .dz briefs still point at what they describe
grep -noE '`[A-Za-z0-9_./-]+:[0-9]+(-[0-9]+)?`' .dz/schedules/*.md
```

- Review module responsibilities in `docs/architecture.md` as well as running its drift test. Round
  the TypeScript count to the nearest thousand (17,048 rounds to 17k) and the scripts to the nearest
  hundred. Check `docs/build-and-verify.md` for job coverage and matrix scope, and confirm each
  `pr.required_checks` entry in `.dz/maintainer/maintainer.yml` names a real PR workflow job.
- The upstream sync point only differs from `docs/upstream-sync.md` after a member merged upstream;
  update the "Fork point" section (sha, subject, date) and leave the hunk table to that member's PR.
- For each `path:line` the last command prints, open the cited line; if it no longer holds what the
  sentence says, correct the number.
- One `docs:` commit per document.

## Ship

- Nothing changed: open no PR. End with the reason: each task's verdict (pass, fixed, or why not).
- Otherwise one pull request from the branch above, titled
  `chore(maintain): weekly maintenance <YYYY-MM-DD>` (the squash subject on `main`; commitlint judges it).
  Body: one section per task that changed something, with the command and its output before and
  after; lines ≤ 200 characters. `bin/check` is green on the final head before it is opened.
- Never in this PR: a version bump, `CHANGELOG.md` or `docs/changelog/`, `.github/workflows/publish.yml`, `.release-it.yml`,
  `dependencies`, the upstream merge, or any change under `src/` other than the `gate` fix.
- One PR per run (`docs/standards/pr-batching.md`): no second PR for a task, no PR for a lone typo.
