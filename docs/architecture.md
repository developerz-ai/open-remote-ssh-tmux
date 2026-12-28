# Architecture

Moved out of the root `CLAUDE.md`, which says when to read it.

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
| `src/authResolver.ts` | Resolve the remote authority: auth handshake → ensure server → produce the connection VS Code connects to. Upstream's core with [fork hunks](upstream-sync.md#upstream-owned-files-and-our-hunks); what could leave it is in the four files below. It runs `probeTmux` from `src/tmux/tmuxBootstrap.ts` after connecting and applies the terminal environment via `common/envCollection.ts`. |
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
