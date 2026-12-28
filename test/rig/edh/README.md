# EDH driver — real VSCodium against the real-tmux rig

The acceptance matrix (`docs/plans/2026/07/24/101-v1-tmux-release/09-verify.md`, extended by
`docs/plans/2026/11/13/101-bulletproof-hardening-sweep/09-verify.md`) run by script instead of
by hand. A real VSCodium with the `.vsix` under test, on its own Xvfb inside docker, connects
over real SSH to a rig container (`../Dockerfile`, tmux built from the pinned release), and
xdotool drives it through keybindings. Every assertion reads the **remote** — `tmux ls`,
`list-clients`, the children of the VS Code pty host, files — not pixels.

```bash
test/rig/edh/run.sh [--jobs N] [--shard I/N] <extension.vsix> [row …]
test/rig/edh/run.sh ./open-remote-ssh-tmux-1.3.0.vsix        # every row
test/rig/edh/run.sh ./x.vsix 06 07 08 09                     # the zombie rows (number or file stem)
test/rig/edh/run.sh --jobs 1 ./x.vsix 24                     # one at a time, in the order given
EDH_TMUX=2.6 EDH_OUT=/tmp/edh test/rig/edh/run.sh ./x.vsix 01 09
test/rig/edh/run.sh --list                                   # the rows, without running any
```

Needs docker on Linux only — nothing is installed on the host and the host display is never used.
The first run builds three images (rig tmux, `orst-edh-remote`, `orst-edh-client`; a few
minutes, then cached), and a remote variant only when a chosen row runs on it. Output: `EDH_OUT` (default a fresh `mktemp -d`) holds `results.tsv`
(row, PASS/FAIL/NOT-AUTOMATED/NOT-RUN, duration, dir; one file whatever the number of jobs, in
the order asked for) and per row a `transcript.txt`, the `… .remote-ssh.log` ("Remote - SSH"
output channel), screenshots (`*.png`) and `remote-state.txt`. Exit status 0 only when every
selected row passed, no job failed and the results could be written. An older `results.tsv` in
`EDH_OUT` is removed first.

## Running rows in parallel

`--jobs N` runs N rows at once. Each job has a private network, remote and clients and takes the
next row from the shared list when it is done with one, long rows first. A row therefore meets
the same machine it would meet alone, only a busier one, and its waits are for states, not for
times (see "Waiting" below). Rows that do measure time, or have to press a key within an
instant, say `# edh: alone=yes` (01b, 24, 35) and run one by one once the others are done.

Without `--jobs` the driver takes as many as half of the machine's *available* memory and half
of its *idle* cores hold, at least one (`plan.sh`), so it leaves room for whatever else runs
there. One job is a remote plus one or two VSCodiums: 1 GB and 1.2 cores on average, up to
2 GB and 3 cores while windows start. An explicit `--jobs` is obeyed, with a warning when it is more
than that. Measured 2026-12-22 on a machine under heavy load: rows 01 06 08 09 12 14 took 347 s
one at a time and 160 s with `--jobs 3`; the whole matrix takes 19 minutes with `--jobs 2`.

## In CI

`.github/workflows/edh.yml` runs every row weekly against main, on tmux 3.4, and by hand for
chosen rows and a chosen tmux: *Actions → EDH acceptance → Run workflow*, or
`gh workflow run edh.yml --ref <branch> -f rows='06 07 08 09' -f tmux=2.6`. It never runs on a
pull request. The `.vsix` is built once and the rows are split over four runners with
`run.sh --shard I/4` (`plan.sh`: longest first, each to the shard with the least work; the same
split everywhere). A failed shard uploads its whole `EDH_OUT` as the artifact `edh-<shard>`.

## What runs where

| Piece | What it is |
|---|---|
| `run.sh` | the command: options, image builds, the jobs, the merged result, and removing all of it again |
| `plan.sh` | which rows, which shard, how many at once; no docker, so `test/edh-workflow.test.ts` covers it |
| `job.sh` | one job: its own network, remote and clients, on which it runs the rows no other job has taken |
| `remote.Dockerfile` | `orst-tmux-rig:<EDH_TMUX>` (default 3.4) + user `wedh` with the VSCodium REH pre-installed at `~/.vscodium-server/bin/<commit>` (no download at connect; the rig has no wget/curl); user `wpw` likewise, password-only in sshd (row 51 sets a random password per run) |
| `remote-variants.Dockerfile` | the same remote with one change, per row header `# edh: remote=<target>`: `notmux` (row 12, no tmux binary), `logind` (row 36, a `loginctl` stub, `remote/loginctl-kill-user-processes`, answering `KillUserProcesses=yes`). Same host keys, so the clients' pinned entry holds |
| `client.Dockerfile` | Debian + pinned VSCodium (`run.sh`: version + sha256) + Xvfb + xdotool + ImageMagick + `ss` + `xclip`; user `pc`; the previous release's `.vsix` (`run.sh`: `RELEASED_VERSION` + `RELEASED_SHA256`; set both to the newest release after each one) for the rows that upgrade from it; row 17's probe extension (`fixtures/edh-probe-ext`, `"extensionKind": ["workspace"]`) zipped into `/opt/edh/edh-probe-0.0.1.vsix` (row 17 copies it to the remote and installs it from there) |
| `client/entrypoint.sh` | key + `~/.ssh/config` + pinned host key (`ssh-keyscan`; pristine copies kept for `reset_client`), `argv.json` `enable-proposed-api` (as README "Activation"), Xvfb `:99 -nolisten tcp`, installs the mounted `.vsix` |
| `client/settings.json` | quiet start-up, no confirmations, in-workbench dialogs (`window.dialogStyle: custom`, so a modal takes Enter/Esc), `remote.SSH.remotePlatform`, driver commands in `commandsToSkipShell`, and `-workbench.action.toggleSidebarVisibility` so Ctrl+B reaches the terminal (stock VS Code eats it — upstream behaviour, not this extension) |
| `client/keybindings.json` | Ctrl+Alt+Shift+F1 new terminal, F2 reload window, F3 close window, F4 kill terminal, F5 focus terminal, F6 Remote-SSH: Connect to Host..., F7 Remote Explorer, F8 clear notifications, F9 Forward a Port, F10 show the notification center |
| `client/dom.js` | asks VSCodium, over its DevTools port on the client's loopback, whether an element is on screen and what it says (`lib.sh` `dom`, `dom_text`) — used to wait, and to assert only what nobody but the editor knows (which notification it shows) |
| `lib.sh` | remote probes, client control (`palette`, `file_dialog`, `set_setting`, `EDH_CONNECT_HOST`/`EDH_CONNECT_WS` for another alias or folder), remote variants (`ensure_remote`), another version of the extension (`install_vsix`), a job that must keep running (`start_ticker`/`ticking`), what the notification center lists (`notifications`), a tmux server elsewhere (`EDH_TMUX_TMPDIR`), `wait_until`/`wait_stable`/`wait_dom`/`expect` |
| `rows/*.sh` | one per row; header settings, one per line: `# edh: machines=2` starts the second client ("laptop"), `# edh: remote=<target>` runs the row against a remote variant, `# edh: alone=yes` keeps other rows from running beside it, `# edh: seconds=<n>` is roughly how long it takes (30 when absent; only spreads the work) |

**Waiting.** A row never sleeps to give something time to appear: it waits, with a deadline,
for the state itself. On the remote that is `wait_until` and its relatives. In the window it is
`wait_dom`: `wait_input` before typing into an input box, `wait_dialog` before Enter or Esc
answers a modal, `wait_terminal` before typing into a plain shell. The sleeps that are left are
part of the stimulus (row 05's 30 s without a network) or a look at something that must *not*
happen. A row stuck for 15 minutes in spite of that is stopped and fails.

Containers are `orst-edh-{remote,pc,laptop}-<run>-<job>` on a private network
`orst-edh-net-<run>-<job>` (row 50 adds `orst-edh-jump-…` and an internal `orst-edh-net2-…`),
`<run>` being pid and start time; no port is published. The ed25519 key is generated per run in
a temp dir. All of it is removed when the run ends, fails or is interrupted (Ctrl-C, `kill`):
the containers and networks are found by the label `orst-edh-run=<run>` that each one carries,
so nothing else on the machine can match. Only `kill -9` or a power cut leaves them behind; look with
`docker ps -a --filter label=orst-edh-run` and `docker network ls --filter label=orst-edh-run`.
Every docker call is under `timeout`; nothing attaches a TTY.

Between rows: VSCodium is killed, its user-data and log dirs wiped and `~/.ssh` restored; on
the remote every `wedh`/`wpw` process (vscode-server, pty host, tmux server, sshd sessions) is
killed and per-row files removed (remote-installed extensions, `~/.tmux.conf`, `~/.profile`, other folders, sshd settings). A client on which a row installed another version of the extension gets the one under test back. Rows that kill a machine (`23`) get a fresh one from the next row's
`ensure_client`.

## Rows

| Script | Matrix row | Pass condition checked on the remote |
|---|---|---|
| `01-connect` | 1 (+10 screenshot) | one `code-*` session, one client, pty host runs tmux and no plain shell |
| `01b-first-terminal-race` | 1 (strict) | New Terminal pressed the moment the window logs "wired" on a first connect is already tmux, and the default-profile write had landed by then (`connect` waits for "wired" and nothing else) |
| `02-reload-reattach` | 2 (reload) | after Reload Window: same session name + creation time, `sleep` alive, marker in scrollback, 1 tmux / 0 plain |
| `03-close-reopen` | 2 (close) | closing marks the session closed (`@orst_closed`, set by the remote when the window's connection drops); reopen: same session, process + marker, no duplicate, marker withdrawn |
| `03b-machine-handoff` | 3 | two machines: PC starts a ticker and closes; laptop opens → same session (name + creation time), ticker alive and still ticking, scrollback, laptop's typed command runs in it; 1 session, 1 tmux / 0 plain |
| `04-server-restart` | 4 | REH main process killed → VS Code re-resolves, a new server starts, stock "Cannot reconnect" dialog → Enter (Reload) → same session, process + marker, one client, 1 tmux / 0 plain (dialog: screenshot) |
| `05-link-drop` | 5 (+ base pass "reconnect after link drop") | PC off the network 30 s (`docker network disconnect`) and back → reconnect over a new SSH connection; same session AND same tmux client, ticker alive and ticking, marker, typing works |
| `06-exit-closes` | 6 | `exit` → session gone, no pty left |
| `07-churn` | 7 | 5× open/Kill Terminal: session killed each time, slot 0 reused; 3 open − 1 = 2 sessions = 2 tmux ptys |
| `08-reopen-3x` | 8 | close + reopen 3×: same single session, one client, no plain shell |
| `09-revive-no-dup` | 9 | reload with 2 terminals: same 2 sessions, one client each, 2 tmux / 0 plain ptys |
| `11-user-tmux-untouched` | 11 | user `~/.tmux.conf` (history-limit, `@marker`, status-style, prefix, escape-time, an F12 binding) + the user's own `dev` and `edh-user-11` sessions; open 3 / kill 1 / reload / close + reopen / exit → user sessions, their creation times, process, options and binding unchanged; the log never names a user session |
| `12-no-tmux` | 12 | remote variant `notmux`: connect works, New Terminal is a plain shell that runs commands, exactly one `Persistent terminals unavailable: not-installed` line, no Error line, no default-profile write (no notification: screenshot) |
| `14-feature-off` | 14 | `remote.SSH.tmux.enabled: "off"` before the first connect: 2 plain shells, no `code-*` session, no tmux server started, layer not wired, no default-profile write, no Error line |
| `15-kill-command` | 15 | Command Palette "Kill Persistent Terminal Sessions": Esc on the modal → both sessions untouched; Enter (Kill Sessions) → both gone, their terminals closed, the user's `dev` session and process untouched (modal: screenshot) |
| `16-hostile-path` | 16 / 27 | workspace folder `hostile-it's a $HOME #(touch …) ; \`touch …\` dir`: tmux terminal whose process cwd (`/proc`) and `pwd` are exactly it, nothing executed |
| `17-editing-path` | 17 (+ base pass) | with a tmux terminal open: File: Open File + edit + Ctrl+S → remote file changed; Install from VSIX (`fixtures/edh-probe-ext`, workspace kind, copied to the remote) → in the remote server's extensions and activated there, not on the client; Forward a Port 8765 → `curl` in the client reaches the remote's 127.0.0.1 server |
| `19-concurrent-no-steal` | 19 | PC with 2 live terminals; laptop opens + New Terminal → a new session, PC's sessions keep their own clients, 3 sessions × 1 client, laptop took nothing over |
| `20-reconcile-both-closed` | 20 | row 19, then laptop closes, PC closes, PC reopens → the same 3 sessions, one client each, 3 tmux / 0 plain, the laptop's adopted, no new slot |
| `21-handoff-adoption` | 21 | PC fills 200 lines of scrollback and closes; laptop opens → adopt/take-over logged (never an offer, no new slot), one session, whole scrollback, laptop's typed command runs |
| `22-handoff-clean` | 22 | laptop closes cleanly → PC takes over at once (`-> handoff-takeover` or `-> adopt`, never `-> offer`), one session, no `new slot` → laptop reopens: PC's client pid unchanged, laptop logs `-> offer` (notification: screenshot) |
| `23-handoff-cut` | 23 | PC cut off the network then killed; after the PC client idles > 120 s the laptop takes over (`-> handoff-takeover`), sole client, process + scrollback intact |
| `24-exec-hang` | 24 | tmux server SIGSTOPped: new terminal is a plain shell within 13 s (one 8 s deadline + overhead) + info log line; reload completes while hung, and New Terminal after it is plain within 13 s too; SIGCONT → session intact |
| `24b-exec-hang-resume` | 24 (no reload) | tmux server SIGSTOPped, New Terminal times out to a plain shell, SIGCONT → within a minute the original session is the only one (what the window had asked for still runs), same creation time and client, also 15 s later; New Terminal is persistent again |
| `28-toggle-enabled` | 28 | setting `off` live → next terminal plain, existing tmux terminal stays; `auto` → tmux again (cleanup offer: screenshot) |
| `30-reconnect-storm` | 30 | remote `sshd: wedh` killed 3× in ~10 s → same 2 sessions, one client each, 2 tmux / 0 plain ptys |
| `32-listener-audit` | 32 | `ss -ltnp`/`-lunp` in the client: every VSCodium-owned listener is loopback (VSCodium started without the driver's DevTools port) |
| `35-keys-esc` | 35 | Ctrl-B → `0x02`, Esc → `0x1b`, each exactly once; worst Esc latency ≤ worst baseline + 100 ms (truecolor: screenshot) |
| `36-logind-warning` | 36 | remote variant `logind` (`loginctl` stub: `KillUserProcesses=yes`): probe logs `-> at risk` and the warning shows (screenshot); a reconnect does not probe again; after the notification is closed a reload neither probes nor warns |
| `36b-logind-absent` | 36 control | normal remote: probed once, `-> ok`, never "at risk" |
| `40-open-in-window` | 40 | not the remote — the client's windows (`xdotool`, title set to carry `${remoteName}`): Connect to Host from an empty local window connects that window (1 window, remote); from a local-folder window it opens a second, remote one and keeps the local one; in SSH Targets the twistie only expands and a host-label click connects (new window from a remote one). Screenshots: the quick pick, the view (connected mark, tooltip, inline buttons) |
| `50-proxyjump` | base pass | a jump container `edh-jump`; the remote also on an internal network as `edh-hidden`, which the client cannot resolve; `ProxyJump edh-jump` → connects, tmux terminal, the remote's SSH peer is the jump |
| `51-password-auth` | base pass | user `wpw` (password only, random per run): the password input box → xdotool types it → connected, tmux session for `wpw`, password not in the log |
| `52-hostkey-prompt` | base pass | empty `known_hosts`: connect stops at the host-key modal (screenshot), Enter accepts → connected and the remote's ed25519 key recorded; the second connect wires with no prompt |
| `60-socket-deleted` | field bug 2026-12-18 | the tmux socket dir deleted while the window is closed: reopen restores the socket (log line), same session + creation time, same single tmux server, `sleep` alive, marker in scrollback, nothing pruned, 1 tmux / 0 plain |
| `61-detach-session` | 1.6.0 | "Terminal: Detach Session" with a ticker running: 15 s later same session, client and process; "Go to Running Terminal..." brings it back (one client, none new); closing that tab ends it. "Attach to Session..." is not used: with an extension's profile as the default, VS Code opens a new terminal instead |
| `61b-drag-tab` | 1.6.0 | a tab dragged into another window: session, client and process untouched 15 s later; "Go to Running Terminal..." in the first window brings it back, one client; closing it ends that session only |
| `62-upgrade` | 1.6.0 | the previous release opens 2 terminals (ticker, scrollback); updated, reopened: same 2 sessions and names, one client each, tickers, scrollback; and once more after going back to the previous release |
| `62b-upgrade-include` | 1.6.0 | the same for a host whose `HostName` is in a `Host` block of a file included below a `Host` line, which 1.5.1 did not read: the sessions get new names and are adopted (log line) |
| `63-go-to-running` | 1.6.0 | picked by its program from a window on another folder: its folder opens in a second window, that terminal in front with the focus (typed text lands in it); picked again while it is in the background of that second window: that window gets the focus, the terminal in front; from a window with no folder: in that window. No new session, one client each |
| `64-away` | 1.6.0 | really waits 5 minutes: a program that ended while the window was closed gives exactly one notice, also when the host only notices after the close that an earlier connection had died; none after a 30 s link drop, none after a reload |
| `65-tmux-tmpdir` | 1.6.0 | `TMUX_TMPDIR` exported in `~/.profile`: one session on one server, the same after a reload, gone on both servers once its tab is closed (1.5.1: the terminal ran on the profile's server while an empty session sat on the default one, a reload put a second client on it, and closing the tab left it running) |
| `65b-tmux-tmpdir-upgrade` | 1.6.0 | the terminal 1.5.1 left on the profile's server is found after the update: same session, one client, ticker; closing its tab ends it |
| `66-max-sessions` | 1.6.0 | sshd with `MaxSessions` 2, then 1: 2 terminals back after a reopen, one client each; New Terminal is persistent and ends with its tab |
| `67-copy-diagnostics` | 1.6.0 | after a reconnect: the clipboard (`xclip`) holds the report with the terminal counts and log lines, and no host, user, folder, address, key or session name |

"Tabs" are counted as the children of the remote VS Code pty host: one process per terminal
VS Code keeps, `tmux: client` for ours and the login shell for a plain one. Both machines
share one vscode-server (same user, same commit), so the two-machine rows identify a
machine's terminal by its tmux client pid instead.

Row 24 freezes the tmux **server**, not the sshd session: stopping sshd freezes VS Code's own
server channel too, so no terminal of any kind could open; the sshd-SIGSTOP variant is the
rig itest `deadlines.itest.ts` instead.

Rows covered by the rig integration suite (`npm run test:tmux`) are not re-scripted here:
25 → `hardening.itest.ts` (04a historyLimit); 26 → `hardening.itest.ts` (baseline, 04b, 04c);
27 → `hardening.itest.ts` (04f) + `attachOrCreate.itest.ts` (cwd); 29 →
`lifecycle.itest.ts` (05 c legacy adoption) + unit tests for identity canonicalisation;
31 → `reaper.itest.ts` (orphan aging); 33 → every itest on each version in
[`../compose.yml`](../compose.yml); 34 → `probe.itest.ts` / `listParse.itest.ts` (every login shell).

For the EDH part of row 33, run the EDH rows with `EDH_TMUX` set in turn to the floor and
latest stable Compose versions (currently `2.6` and `3.8a`). The
[v1.6.0 EDH results](../../../docs/plans/2026/12/22/101-v1.6.0/results-2026-12-22.md)
used `3.8` for the latest leg; they do not verify `3.8a` in VSCodium.
The CI dispatch menu still offers 3.8; use the local command for 3.8a.

## Not automated

- **Notifications** (row 22 offer, row 28 cleanup offer) and **row 10** tab titles / no tmux
  text: screenshots only — read the PNGs.
- **Truecolor** (row 35): `truecolor.png`.
- **Row 13** (Windows remote): needs a real Windows OpenSSH host.
- **Row 18** (Claude Code TUI redraw): Claude Code is not in the rig; its mechanics are rows 2, 3, 21, 35.
- Base pass "SSH Targets tree + recent folders": row 40's screenshots (the expanded host shows the
  remembered folder).
