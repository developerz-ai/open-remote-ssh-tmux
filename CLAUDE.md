# CLAUDE.md — open-remote-ssh-tmux

## What this is

A VS Code / VSCodium extension that connects to a remote dev machine over SSH —
**identical to [jeanp413/open-remote-ssh](https://github.com/jeanp413/open-remote-ssh)
in look and feel** — but with one under-the-hood upgrade: the **remote terminals
are backed by [tmux](https://github.com/tmux/tmux)** so they persist and can be
re-attached from any machine.

It is a **fork of open-remote-ssh**. Upstream resolves the `ssh-remote`
authority over SSH, installs the VS Code server, and runs the remote session over
that SSH channel. We keep all of that. We add tmux-backed terminals so a long
task (e.g. a **Claude Code** run) survives client disconnects, window closes, and
**machine hand-off** (close the PC, open the laptop, re-attach to the same live
terminals).

**Read [`docs/idea/`](docs/idea/README.md) first** — it's the *why*: the
PC/laptop/VPS hand-off, keeping a long Claude Code task alive, the honest
[`persistence-model.md`](docs/idea/persistence-model.md), the tmux design in
[`tmux-approach.md`](docs/idea/tmux-approach.md), why-tmux-not-mosh in
[`decision-mosh-vs-tmux.md`](docs/idea/decision-mosh-vs-tmux.md), and the
[`ai-first.md`](docs/idea/ai-first.md) stance.

### The shape of the change

- **Scope is terminals only.** Editing, file changes, saving, extensions, and
  port forwarding already reconnect fine (the vscode-server persists) — **do not
  touch that path and do not regress it.** The one problem we fix is terminal
  lifetime.
- **SSH transport stays.** No transport rewrite, no mosh (considered for
  seamless roaming and deliberately dropped — it can't do machine hand-off; see
  `decision-mosh-vs-tmux.md`). The upstream SSH/server-install files are **not**
  untouched, though: `src/authResolver.ts`, `src/ssh/*`, `src/serverSetup.ts` and
  the install scripts carry fork hunks (marked `Fork:`) — a stricter host-key
  verifier (`@revoked`, `UserKnownHostsFile`/`GlobalKnownHostsFile`/`HostKeyAlias`),
  re-resolve teardown, the tmux capability probe, the diffed terminal environment
  (`common/envCollection.ts`), listeners bound to `127.0.0.1`, keepalive from
  `ServerAliveInterval`/`ServerAliveCountMax`, deadlines on the connect path, log
  redaction, and shell-quoting of templated settings. Keep each such hunk minimal
  and commented; the per-file inventory and merge procedure are in
  [`docs/upstream-sync.md`](docs/upstream-sync.md).
- **tmux owns process lifetime; VS Code owns the tabs.** Terminals run inside a
  long-lived tmux server on the remote, independent of the vscode-server and the
  SSH link. They are deliberately *not* `isTransient`: VS Code persists and
  revives the tabs (and their split layout), and every revive is answered by the
  profile provider with the *same* tmux session (`terminalProvider.ts`). Closing a
  tab kills its session; closing or reloading the window leaves it running (a
  remote close watch marks it so another machine can take it over at once).
- **Invisible to the user.** Same UX as open-remote-ssh — no tmux commands, no
  tmux UI. It's a pure under-the-hood upgrade.
- **No zombie sessions.** Deterministic session naming keyed to host+workspace +
  attach-or-create → re-opening re-attaches the *same* session, never a
  duplicate; dead sessions, and detached ones idle past
  `remote.SSH.tmux.orphanMaxAgeDays`, get reaped on connect. This is a hard requirement, not a
  polish item — see [`tmux-approach.md`](docs/idea/tmux-approach.md).
- **tmux is Unix-only** — degrade gracefully on Windows remotes (feature off /
  documented), never break the base SSH experience.

When a design choice can't meet "invisible + no zombies + terminals-only," say so
explicitly rather than shipping a leaky abstraction.

## Finding code: ulsp

Ask the `ulsp` MCP server before a grep and read loop: `explore` for where something is and how it works, `relations` for who calls it. Before you change a symbol run `impact`, and fix the cause its callers share. Grep stays right for strings, comments and config.

## Architecture — one responsibility per module (SRP)

The codebase is roughly 17k lines of TypeScript (`src/`, plus ~1.0k lines of
remote install scripts) and is organised by responsibility. Preserve that; each file below owns exactly one concern.

| File | Single responsibility |
|------|----------------------|
| `src/extension.ts` | Activation wiring only: the resolver, the SSH Targets view, the commands, and one `PersistentTerminals`. Nothing in `activate` is awaited (VS Code holds the connect until it returns) and each step is isolated, so one that fails costs only itself. Anything bigger belongs in a collaborator, not here. |
| `src/connectionExec.ts` *(new)* | `lazyExec`: running a command on whatever SSH connection the window is on right now, looked up per call. |
| `src/pasteImageCommand.ts` *(new)* | The clipboard bridge as this window uses it: the "Paste Image into Terminal" command and the once-per-window sweep of old uploads. |
| `src/diagnostics.ts` *(new)* | The "Copy Diagnostics" text, pure: only known facts and known log templates get in (an allowlist, never redaction of free text). |
| `src/diagnosticsCommand.ts` *(new)* | The "Copy Diagnostics" command: gathers the facts of this window, copies the text, offers to show it. |
| `src/runningTerminalsPick.ts` *(new)* | "Go to Running Terminal...": the wording, the order, and what picking an entry does. Everything it needs is injected. |
| `src/goToRunningTerminalCommand.ts` *(new)* | What `runningTerminalsPick.ts` works with in this window: the host's identities, the terminal layer, opening a folder and leaving word which terminal to show there. |
| `src/authResolver.ts` | Resolve the remote authority: auth handshake → ensure server → produce the connection VS Code connects to. Upstream's core with fork hunks (see "SSH transport stays" above); what could leave it is in the four files below. It runs `probeTmux` from `src/tmux/tmuxBootstrap.ts` after connecting and applies the terminal environment via `common/envCollection.ts`. |
| `src/ssh/connectTarget.ts` *(new)* | Pure reading of a destination plus the SSH config: host, user, port, jump chain, tokens, agent, known-hosts files, auth methods. `resolveTarget` is the one place that says what we dial. |
| `src/hostKeyVerifier.ts` *(new)* | Host-key verification per window: the ssh2 verifier, prompts, refusals, the unsaved-key warning. The decision itself is in `src/ssh/hostfile.ts`. |
| `src/connectPrompts.ts` *(new)* | Every question one connect asks: pauses the ready deadline, ends the login on dismissal. |
| `src/connectFailure.ts` *(new)* | How a resolve can fail, whether VS Code retries, and what the dialog and the log say. |
| `src/tmux/*` *(new)* | **The fork's addition**, the heart of open-remote-ssh-tmux. One file, one job: see [the table below](#srctmux-by-job). |
| `src/clipboard/*` *(new)* | Clipboard→remote image bridge, independent of `src/tmux/*` (no imports either way). `clipboardImage.ts` (pure command/path builders, the only place the clipboard's own home-lookup/mkdir/cleanup command lines are built), `clipboardWebview.ts` (last-resort local clipboard reader via a webview), `pasteImage.ts` (orchestration: read local clipboard → write to remote → bracketed-paste the path). |
| `src/serverSetup.ts` | Install / locate the VS Code server on the remote (script templating, path resolution, release fetch). |
| `src/serverConfig.ts` | Compute the wanted server version/quality/commit + validation policy. |
| `src/fetchRelease.ts` | Fetch release metadata (network I/O, no policy). |
| `src/commands.ts` | Command handlers invoked from the palette / menus, including the kill-workspace-sessions command. Thin — delegate. |
| `src/hostTreeView.ts` | The "SSH Targets" tree view (presentation only). |
| `src/remoteLocationHistory.ts` | Persist & recall recently opened remote folders. |
| `src/windowTarget.ts` *(new)* | Pure current-vs-new-window decision for the default connect/open actions (`remote.SSH.openInWindow`: `auto` reuses an empty local window) + the thin reader of the live window state. |
| `src/hostPresentation.ts` *(new)* | Pure "what we show about a host": the connected host/folder (from `env.remoteAuthority` / the open folder), `user@hostname:port` from the SSH config, the tree rows' icon + description. |
| `src/recentHosts.ts` *(new)* | MRU of connected destinations in `globalState` (the folder history only sees windows with a folder open). |
| `src/connectQuickPick.ts` *(new)* | The "Connect to Host..." quick pick: recent hosts, other hosts, add/configure entries, a typed `[user@]host[:port]`. |
| `src/ssh/sshConnection.ts` | The `ssh2` connection + tunnel primitives. Only `connect()` dials; a command refused for lack of a channel waits in line (`common/channelQueue.ts`). |
| `src/ssh/readyDeadline.ts` *(new)* | How long a connect may take, not counting the time a prompt is open. |
| `src/ssh/sshConfig.ts` | Load the user's SSH config (includes, unreadable files) and answer for one host: to connect (`Match exec` runs), for display (never runs a command), and as 1.5.1 read it (naming old sessions only). |
| `src/ssh/configEvaluator.ts` *(new)* | What an ssh_config says about one host, by `readconf.c`'s rules. Pure. |
| `src/ssh/patternMatch.ts` *(new)* | OpenSSH's patterns, for known_hosts, `Host`/`Match` and `SendEnv`. |
| `src/ssh/sshDestination.ts` | Parse/format a `user@host:port` destination. |
| `src/ssh/identityFiles.ts` | Discover & load identity/key files. |
| `src/ssh/hostfile.ts` | known_hosts handling. |
| `src/common/*` | Cross-cutting leaf utilities: `logger.ts` (also the last 200 entries, raw, for `diagnostics.ts` only), `ports.ts`, `files.ts`, `platform.ts`, `disposable.ts`, `deadline.ts` (`withDeadline` / `DeadlineError` — bounds any remote round-trip), `connectRetry.ts` (`isTransientConnectError` / `retryTransient` — a window's first SSH connect retries a cold network), `shellQuote.ts` (`escapeShellArg`, `loginShellCommand` for a login shell that may be fish or csh, and the PowerShell counterpart — the one shell-quoting implementation, re-exported by `tmuxSession.ts`), `envCollection.ts` (diff-before-write of the terminal environment so reconnects do not prompt to relaunch live terminals), `errorText.ts` (`errorText`: a message from whatever was thrown; never throws), `delay.ts` (a wait that can be cancelled), `channelQueue.ts` (commands in line on a server with a low `MaxSessions`; one given up while waiting is never sent). Depend on nothing in the project. |
| `src/scripts/*.sh \| *.ps1` | Remote-side install scripts (templated by `serverSetup`). |

### `src/tmux/` by job

Tmux command lines are built only in the last group (and quoted there). Two rules hold everywhere:
a session ends only on positive evidence, never because a question went unanswered; and an owner tag is
never overwritten without checking that nobody took the session over.

| Job | Files |
|---|---|
| **Put together per window** | `persistentTerminals.ts` (one per window: puts the rest together over the resolver's connection; housekeeping, the kill command); `layerController.ts` (wire once, refresh on every reconnect; rebuild or drop on a setting or folder change, or when a reconnect finds another tmux); `wireLayer.ts` (one wiring attempt: lands a layer or leaves nothing behind); `enablement.ts` (pure: setting × capability → wire / skip / error / retry); `tmuxSettings.ts` (the one read of `remote.SSH.tmux.*`); `settingsWatcher.ts` (the decision for a settings change, and carrying it out without a reload); `defaultProfile.ts` (sole writer of the default terminal profile; never replaces the user's own); `profileRegistration.ts` (sole owner of the one `tmux` profile id; dispose-then-register swap); `fallbackTerminalProvider.ts` (plain shells on that id when tmux is unavailable or off); `notifications.ts` (everything the layer says to the user) |
| **Tabs and sessions** | `terminalProvider.ts` (the VS Code `TerminalProfileProvider`: which session a new or revived tab gets); `terminalOptions.ts` (launch options, title, environment; why a tab closed); `windowTabs.ts` (which tab shows which slot); `processMatcher.ts` (recognise a revived tab by its process id); `foreignTabs.ts` (tabs showing another folder's session); `slotMapping.ts` (the saved slot → session record); `slotState.ts` (pure: reclaim, hand off, offer or leave a slot (`remote.SSH.tmux.handOff`)); `slotSurvey.ts` (re-read the remote and apply `slotState.ts`); `slotClaim.ts` (the lowest free slot for a new terminal); `sessionReconciler.ts` (the pass on every connect, and its bounded retries); `restoreQueue.ts` (sessions waiting for a tab); `reviveWait.ts` (how long VS Code gets to claim them); `takeOverOffers.ts` (the take-over question); `sessionJump.ts` (`goTo`: bring one session to the front); `tabPresence.ts` (whether a tab VS Code lists is really there: one dragged to another window stays listed); `legacyAdoption.ts` (rename sessions named by older versions); `clientIdentity.ts` (the per-window owner tag: hashed machine id + window nonce); `ownerTags.ts` (put this window's tag on a session it recognised, unless somebody took it over); `workspaceIdentity.ts` (the (host, folder) identity sessions are named by, and older versions' ones) |
| **Ending a session** | `closedSessions.ts` (**the only place that decides to end a session of this folder**: the user closed its tab, or nobody ever used it); `endSessions.ts` (carrying that out, sparing a tab that only moved); `sessionReaper.ts` (connect-time housekeeping across folders; the workspace kill path); `reapVerdict.ts` (pure: dead, aged out or alive. Anything unclear is alive) |
| **Finding what runs** | `runningTerminals.ts` (every persistent terminal on the host, for display; never decides a kill); `awayCheck.ts` (when to look for the while-you-were-away notice); `awayNotice.ts` (its pure verdict and wording); `linkLoss.ts` (since when this window has been without its host); `focusRequest.ts` (which terminal the window that opens a folder brings to the front); `workspaceFileWindows.ts` (which windows of this machine have a `.code-workspace` open) |
| **Talking to tmux** | `tmuxSession.ts` (re-exports the session model below; import from here); `sessionName.ts` (names, the canonical identity, what counts as ours); `sessionOptions.ts` (the tmux user options written on our sessions); `tmuxSyntax.ts` (`TMUX_BIN`, and literals tmux must not expand); `attachCommand.ts` (attach-or-create, claim, tmux version differences); `pagingKeys.ts` (the PageUp/PageDown bindings); `sessionList.ts` (session and client lists and their strict parsers); `sessionCommands.ts` (close watch, owner tag, has, rename, kill); `tmuxAnswers.ts` (what tmux's answers mean); `tmuxBootstrap.ts` (capability probe, tmux ≥ 2.6 floor, logind lifetime probe); `socketRecovery.ts` (reach a server whose socket file is gone); `remoteExec.ts` (every remote command under `sh -c` with an exit-code marker and a deadline; the close watch); `tmuxExec.ts` (the same on the window's current connection and tmux server); `workspaceSessions.ts` (every remote call about this workspace's sessions) |

Dependency direction: `extension` → feature modules → `ssh/*` / `serverSetup`
→ `common/*`. `common/*` never imports upward. Keep it that way.

## SOLID / SRP rules for changes here

Follow these — they override the temptation to "just add it where it's easy":

- **S — Single Responsibility.** One reason to change per module/function. If a
  file starts doing auth *and* UI *and* persistence, split it. The tmux
  integration gets its own module(s) (e.g. `src/tmux/tmuxSession.ts` for
  naming/attach-or-create/reaping, `src/tmux/terminalProvider.ts` for the VS Code
  terminal-profile wiring) — **do not bolt tmux logic onto the SSH classes** or
  the resolver.
- **O — Open/Closed.** Extend by adding a collaborator, not by editing a stable
  module's internals. The terminal layer plugs into the existing connection; it
  doesn't require rewriting `authResolver`.
- **L — Liskov.** Any abstraction the terminal layer introduces (e.g. a
  "terminal backend") must have implementations that honour the same contract
  callers assume — the tmux backend and a plain-shell fallback (Windows remotes)
  behave predictably, no "throws on this method" surprises.
- **I — Interface Segregation.** Small, purpose-specific interfaces. The tree
  view shouldn't depend on tmux internals; the tmux session manager shouldn't
  depend on view types.
- **D — Dependency Inversion.** High-level flow depends on abstractions (a
  command runner over the connection, a clock for reaping), not concrete `ssh2`
  or `child_process` calls scattered inline. Inject `Log` and collaborators via
  constructors — the code already does this (see `extension.ts`); keep it.

Practical: no god functions, no reaching across layers, delete before you
abstract, and introduce an abstraction only when there's a second real consumer
(e.g. tmux backend + Windows-shell fallback).

## AI-first

This is an **AI-first repo** — agents write ~100% of the code, humans review and
steer. Conventions inherit from [`../gold-standards-in-ai/`](../gold-standards-in-ai/docs/00-philosophy.md)
(great DX = fast agents; write everything down; low undefined behaviour; surgical
diffs). **Unit TDD is the workflow: write the failing unit test first, then the
code to pass it — no test, no merge.** See
[`docs/idea/ai-first.md`](docs/idea/ai-first.md) for what's already set up vs. the
gaps to close (unit suite: vitest, `npm test`; real tmux over real SSH: the docker
rig, `npm run test:tmux`; the F5/EDH acceptance record is in `docs/plans/` — see
"Build & verify"). For AI-first conventions
(DX scripts, hooks/permissions, testing) mirror the patterns in
[`../gold-standards-in-ai/`](../gold-standards-in-ai/docs/writing-for-agents/README.md)
and [`../ai-task-master/`](../ai-task-master/CLAUDE.md).

## Conventions (match the repo, don't invent)

- **Language:** TypeScript, `strict` mode, target ES2020, CommonJS. No `any`
  (`noImplicitAny`), no unused locals/params, explicit `override`. Honour the
  existing `tsconfig.json`.
- **Indentation:** 4-space (see `.editorconfig`). YAML 2-space, JSON tabs,
  shell/PowerShell 2-space. LF, final newline, trimmed trailing whitespace.
- **Lint:** ESLint (`@stylistic`, `typescript-eslint`, `jsdoc`). Run
  `npm run lint` / `npm run lint:fix`.
- **Comments:** match the surrounding density. The good examples
  (`splitProxyCommand` in `authResolver.ts`, the template helpers in
  `serverSetup.ts`) explain *why* + link the upstream issue. Do that when the
  reasoning is non-obvious; don't narrate the obvious.
- **Node:** the toolchain (build, tests, lint, CI, packaging, release) runs Node 24 LTS
  from `.nvmrc` (`v24.22.3`); every workflow reads it via `node-version-file`. The
  extension *runtime* is VS Code's Electron Node — Node 20 at the `engines.vscode`
  floor (1.90) — so `@types/node` stays on major 20 on purpose
  (`test/publish-node-engines.test.ts` pins both). npm, not pnpm/yarn/bun.

## Build & verify

```bash
npm install            # postinstall pulls vscode dts (and runs scripts/patch-ssh2.js)
npm run compile:src    # type-checks src/ (emits to out/), then test/ + vitest.config.mts
                       # via tsconfig.test.json (noEmit). Not `tsc -b`: that misses a changed dependency
npm run watch:src      # tsc-watch + dev bundle
npm run bundle         # webpack production → lib/extension.js
npm run build          # clean + compile + bundle (what vscode:prepublish runs)
npm run lint           # eslint
npm test               # vitest `unit` project — pure logic, no docker, seconds
npm run test:tmux      # vitest `integration` project against REAL tmux over real
                       # SSH: docker rig (test/rig/), tmux 2.6, 3.0a, 3.4, 3.5a, 3.8
npm run test:tmux:one  # the rig, reference version (3.4) only
npm run package        # produce the .vsix
```

`npm run test:tmux` needs docker with the compose plugin; without it the run is
skipped locally and **fails in CI**. `bin/setup` installs the dependencies; `bin/check`
runs compile, lint and unit tests at once and shows the log of a failing step
(`bin/check --full` adds the rig and does need docker). Every `bin/` script first checks
the environment (`bin/lib/preflight.sh`): it fails fast with "run bin/setup first" when
`node_modules` is missing, and warns when the Node major is not `.nvmrc`'s or the lockfile
is newer than the install.

**CI gates** (`.github/workflows/`; shared steps in `.github/actions/` and
`.github/scripts/`): every PR and push to `main`, Markdown-only changes included since the
docs have drift tests, runs the `check` job: `lint:package` (fixpack, must leave
`package.json` unchanged), then at once the `.vsix` build with its contents checked against
`.vscodeignore`, the unit tests under coverage thresholds (`npm run test:coverage`) and
`npm run lint` (zero warnings, typed rules), then commitlint. The `tmux-rig` job runs once per
tmux version: the oldest and newest on a PR, all of them on `main`, where `unit-os` also runs
the unit tests on Windows and macOS. A new push to a PR cancels its superseded run; every
job has a `timeout-minutes`; the PR/main jobs restore a cached `node_modules` and rig image,
the release workflows never restore a cache. `publish.yml` runs on a `v*` tag only, refuses a
tag that is not `v` + the `package.json` version, and passes the same `check.sh` gate before it
creates the GitHub Release (Open VSX only when the `PUBLISH_OPENVSX` variable is `yes`); it
is safe to re-run. `npm audit` and zizmor run weekly in `audit.yml`; a PR runs zizmor only when it
changes `.github`.
`edh.yml` runs the real-VSCodium acceptance rows (`test/rig/edh/`) weekly and on demand.

**Unit TDD** is the workflow: write the failing unit test first, then the code to
pass it. The pure logic (session naming, attach-or-create, slot and reap
decisions, `sshConfig`, `sshDestination`, `serverConfig`, `ports`,
`splitProxyCommand`) is unit-tested first; anything whose truth depends on how
tmux really behaves gets a rig test too. "Verify" then means: failing-test-first
→ code → `tsc` clean, `eslint` clean, unit tests green, the rig green for tmux
changes, and — for anything touching the resolver or the tmux terminal layer —
`F5` (Extension Development Host) and a real connect proving terminals persist and
re-attach (disconnect → reconnect → same session; re-open workspace → no
duplicate/zombie session). The v1.0.0 F5 acceptance run
([`results-2026-07-24.md`](docs/plans/2026/07/24/101-v1-tmux-release/results-2026-07-24.md),
matrix in
[`09-verify.md`](docs/plans/2026/07/24/101-v1-tmux-release/09-verify.md)) is
superseded by the hardening sweep's run
([`101-bulletproof-hardening-sweep/09-verify.md`](docs/plans/2026/11/13/101-bulletproof-hardening-sweep/09-verify.md)),
itself superseded row by row by the bug sweep's
([`results-2026-11-26.md`](docs/plans/2026/11/26/101-bug-sweep/results-2026-11-26.md))
and by v1.6.0's
([`results-2026-12-22.md`](docs/plans/2026/12/22/101-v1.6.0/results-2026-12-22.md));
read the newest results file before trusting a row. Re-run the zombie rows (6-9)
for any change to the tmux terminal layer.

## Git / PR discipline

- **No git hooks.** Run `bin/check` before every push; CI runs the rest.
- **Conventional Commits**, enforced by commitlint in CI. Allowed types:
  `build chore ci docs enhance feat fix perf refactor remodel revert style test vcs`.
  Body lines ≤ 200 chars. (`chore` is allowed for the platform's automated
  follow-up commits — see `commitlint.config.js`; prefer a specific type by hand.)
  `test/commitlint-policy.test.ts` keeps this list equal to the config.
  The PR title becomes the subject on `main` with ` (#<number>)` behind it, 100 characters at most
  in all: PR CI lints that too, and again when you edit the title.
- Branch off `main`; never commit straight to it.
- **Fork hygiene:** we track upstream `jeanp413/open-remote-ssh`. Keep the tmux
  changes isolated and well-labelled (their own `src/tmux/*` module) so upstream
  fixes still merge cleanly. Don't gratuitously reformat upstream files — it
  poisons future merges. Merging upstream: [`docs/upstream-sync.md`](docs/upstream-sync.md).
- Commit / push only when asked. Co-author trailer as configured.

## Guardrails

- This extension executes remote commands/scripts and handles credentials/keys.
  Treat `src/ssh/*`, `src/authResolver.ts`, `src/hostKeyVerifier.ts`,
  `src/connectPrompts.ts`, `src/connectFailure.ts`, `src/scripts/*` and `src/tmux/*` as
  security-sensitive: no logging of secrets, no weakening
  host-key verification, no shell injection when building `tmux` command lines
  sent to the remote (quote/escape session names and paths).
- **Terminals only** — don't change the editing/file/protocol path; don't
  regress the base open-remote-ssh experience.
- **Invisible + no zombies** are hard requirements. If a design leaks tmux to the
  user or risks orphaned sessions, surface it — don't ship it quietly.
- tmux is Unix-only — degrade gracefully on Windows remotes, never break the base
  SSH connect.

## Note

Do not use git worktrees — work directly in this checkout. If a task is big enough to need subagents, run them as a team in this same checkout: split the work into disjoint pieces so no two agents touch the same files.
