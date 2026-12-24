# Syncing with upstream open-remote-ssh

This repository is a fork of
[jeanp413/open-remote-ssh](https://github.com/jeanp413/open-remote-ssh). The fork's
own work lives in `src/tmux/*`, `src/clipboard/*` and a few new `src/common/*`
leaves, but the upstream files are **not** untouched: security and correctness
fixes landed in them too. This page records where we forked, which upstream files
carry our hunks, and how to merge upstream without losing either side.

## Fork point

`a00e61a` — "build(deps): bump softprops/action-gh-release from 3.0.1 to 3.0.2
(#313)", upstream `master` on 2026-07-20. Verified 2026-12-23:

```bash
git cat-file -t a00e61a                         # commit (present in our history)
git merge-base --is-ancestor a00e61a HEAD       # exit 0
git fetch --quiet upstream master && git merge-base origin/main upstream/master
                                                # a00e61ad5e8d64d2a63bf2abf60449ba919dabdf
gh api repos/jeanp413/open-remote-ssh/compare/a00e61ad5e8d64d2a63bf2abf60449ba919dabdf...master \
  --jq '.status, .ahead_by, .behind_by'         # ahead, 81, 0 — upstream master descends from it
```

No upstream commit after `a00e61a` has been merged yet. Upstream has moved far
since: 81 commits as of 2026-12-23 (upstream `master` is at `e925fc0`), including a
native-`ssh` connection mode (`src/native/*`), a `src/server-config/` split, and
reworked `src/ssh/*`. The first merge will be a real one, not a fast-forward.

After a merge, the fork point becomes the merge base:
`git merge-base HEAD upstream/master`. Update this section when that happens.

### Judged up to `e925fc0` (v0.6.2, 2026-11-14)

Upstream rewrote its transport around the native `ssh` binary (#397), which
`CLAUDE.md` rules out here, so its commits are judged one by one and fixes are ported
by hand. The `Fork:` comment of a port names the upstream PR.

| Commits | Verdict |
|---|---|
| 3ba888b #315, 4b613a5 #326, ae88975 #348 | ported in 1.6.0 |
| 41e5095 #332 | multi-name hosts covered; Include: ported in 1.6.0 |
| c293d53 #340 | plain directives covered; included hosts: ported in 1.6.0 |
| 948cbde #338 | ported in 1.6.0 |
| 95ba636 #339 | ported in 1.6.0 |
| 1ece661 #268 | ported in 1.6.0 |
| e7480f9 #323 | ported in 1.6.0, own fix |
| dabe1fd #198 | HostName/ProxyCommand covered; identity paths: ported in 1.6.0 |
| 96f766f #390 | ported in 1.6.0 |
| c357c42 #310 | not ported: needs an extra session held open on every server |
| afc9cd1 #358 | ported in 1.6.0 |
| 3e1847a #378 | quoting covered; shell: not ported, see `docs/idea/roadmap.md` |
| 8ebea6f #411 | deferred, see `docs/idea/roadmap.md` |
| 0accfa1 #356 | ported in 1.6.0 |
| 5c4169d #241 | ported in 1.6.0, own design |
| 341371d #353 | `.gitattributes` only |
| 29e3d08 #319, ef36eb9 #380 | covered |
| f1c6554 #321 | covered: extension ids are quoted |
| 58d1817 #249 | covered |
| c88941b #360 | covered |
| dd44505 #342 | covered |
| f089ee5 #337 | covered |
| 17cd419 #334 | covered; its `accept` policies would weaken verification |
| 8e0b3b4 #376 | covered |
| 7684171 #383, 687f28d #384 | covered |
| e3546b3 #250 | not ported: `sshDestination.ts` reads both forms and nothing of ours failed. Hex-encoding every host changes folder URIs, which would orphan saved window state |
| 6673c59 #379, b46de15 #393 | n/a: guards for client-side `uname` parsing from #371; ours runs in the script |
| 5c0fc1e #370, 64f9729 #371 | n/a: refactors |
| 34a8ede #364 | n/a: regression, fixed by #378 |
| 5302e1a #324 | n/a: our `simple-socks` is pinned to a commit |
| 1c1f30b #328, 46ed05b #329, 95069bf #331 | n/a: follow-ups to #323's check |
| 55b4a26 #184 | n/a: we pipe the script to `bash -l` |
| 5e7070c #346, 6b5b86f #395, d6f76ed #397 | n/a: native ssh transport; script fixes taken with #339 and #390 |
| ae808f8 #407 | n/a: syntax error introduced by #397 |
| 50e83b3, 58d9c43, 815d8d7, d01176d, d963c85, 9251f6d, d29417b, 007dc93, c56dc20 | n/a: dependencies/build |
| c26aba5, d031ec4, a1f611f, ae4b0b1, ac9229a, 22ecb7d, 021ecb6, 0a62a37, 9f25c90, 3bbdafb | n/a: CI |
| d7b9af1, bb6fb3d, 27a6e3a, eb3c8c8, 86d122f | n/a: tests |
| 56aaee2, 2c01db4, fea2b4c, e439031, 1e88324 | n/a: docs/gitignore |
| 552fd44, 1240a12, 15767d4, 1911064, 63b406e, c927a5f, 446edaf, e925fc0 | n/a: releases |

## Setup

```bash
git remote add upstream https://github.com/jeanp413/open-remote-ssh.git
git fetch upstream
git log --oneline "$(git merge-base HEAD upstream/master)"..upstream/master   # what is new upstream
```

## Upstream-owned files and our hunks

Generated from the working tree of 1.6.0 plus follow-ups (2026-12-23), against the fork
point. Regenerate before every merge — the counts move with every PR:

```bash
git diff a00e61a --stat -- src ':!src/tmux' ':!src/clipboard'
```

| File | +/- vs. fork point | Our hunks (search for `Fork:` comments) |
|---|---|---|
| `src/authResolver.ts` | 1120 changed | tmux capability probe after connect, and a log line when it restored a deleted tmux server socket; a window's first connect retries a transient network failure for up to 60 s (`connectDestination`, `common/connectRetry.ts` — VS Code retries only reconnects); terminal env written through `common/envCollection.ts` (diffed); re-resolve teardown of the previous connection, proxy child and tunnels; ProxyCommand stderr drained, `none` honoured, Windows backslashes kept, `.bat`/`.cmd` metacharacter refusal, argument redaction; keepalive from `ServerAliveInterval`/`ServerAliveCountMax`; ProxyJump `forwardOut` bounded by `connectTimeout`; SOCKS and forwarding servers on `127.0.0.1`; host verifier with known-hosts options and `@revoked`; token redaction; explicit `void` on fire-and-forget thenables and two wrapped async callbacks (typed lint); ProxyJump/ProxyCommand chosen by first-specified (`chooseProxy`, `none` cancels both); destination user/port beat ssh_config `User`/`Port` for the target and each ProxyJump hop (`resolveUser`, `resolveHopPort` — reverses upstream precedence, matches OpenSSH); `HostName` `%h` expansion for hops (`resolveHostName`); a ProxyJump hop's user is its own (`resolveProxyJumpHop`: entry, then that hop's config, then the local user — never the destination's login, as upstream had it); the local user is looked up only when no user is given; the `%h`/`%n`/`%r`/`%p` a ProxyCommand actually uses are vetted on every platform before it is spawned (`UNSAFE_TOKEN_VALUE`: OpenSSH `valid_hostname`/`valid_ruser` plus `$`, `\`, whitespace, `%`, `!`, glob characters, `~`, `#` — deliberately stricter than OpenSSH); a token in the ProxyCommand's program name is refused; SSH-config Include warnings logged; POSIX single-quote grouping in `splitProxyCommand`; host-key algorithms reordered to the key types on file (`hostKeyAlgorithms`, `algorithms.serverHostKey`); passphrase prompt for every encrypted key format (`isPassphraseRequired`); `NextAuth` callback type (`false`/`null` that @types/ssh2 1.x omits) with one cast at the `authHandler` boundary; verifier typed `ssh2.HostVerifier`; since 1.6.0 the parsing of the target and its config is in `ssh/connectTarget.ts`, the prompts in `connectPrompts.ts`, host-key verification in `hostKeyVerifier.ts` and the failure texts in `connectFailure.ts`, so upstream changes to those parts are ported there; an overtaken `resolve()` releases what it built |
| `src/extension.ts` | 121 changed | activation split into isolated steps, none of them awaited; the tmux layer is one `PersistentTerminals` (`src/tmux/persistentTerminals.ts`), the other commands have files of their own. Upstream\'s activation body is a few lines; expect to re-apply its changes by hand |
| `src/commands.ts` | 160 changed | kill-workspace-sessions command; explicit `void`s (typed lint) |
| `src/serverSetup.ts` | 375 changed | settings shell/PowerShell-quoted into the install scripts; `uname` (30 s) and install (30 min) deadlines; only the install options are logged, never the script; `listeningOn` parse; launch flags as arrays; a line break in the download URL template is refused; the connection token is made on the remote; platform detection for BusyBox and `cmd.exe`; retryable and final install errors told apart |
| `src/scripts/server-setup.sh` | 518 changed | quoted variables and launch-flag arrays; release resolution fixes; an install lock shared by all windows; download and unpack beside the target, check, then rename; the token in a private file; a BusyBox tar and `ps` |
| `src/scripts/server-setup.ps1` | 285 changed | single-quoted (escaped) assignments; parity with the bash script; the same order of steps as the bash script |
| `src/serverConfig.ts` | 22 changed | version/quality resolution fixes |
| `src/fetchRelease.ts` | 83 changed | release lookup fixes; an unparseable URL template falls back to the local version |
| `src/ssh/sshConnection.ts` | 326 changed | `exec` rejects on stream error; tunnel sockets tracked and destroyed; `close()` bounded to 2 s; listeners on `127.0.0.1`; `execPartial` stops buffering once answered; `execPartial` rejects on stream error like `exec`; both `addTunnel` channel-open error branches (`forwardOut`, `openssh_forwardOutStreamLocal`) destroy the accepted socket; a failed `connect()` is not cached, so the next call really retries; a command refused for lack of a channel waits in line (`common/channelQueue.ts`); the ready deadline pauses while a prompt is open (`readyDeadline.ts`) |
| `src/ssh/hostfile.ts` | 456 changed | marker lines (`@revoked`, `@cert-authority` ignored), trailing-newline-safe append, `UserKnownHostsFile` / `GlobalKnownHostsFile` file sets, `HostKeyAlias` lookup name; host fields matched as OpenSSH pattern lists (`*`/`?`, `!` negation, case-insensitive; only the pattern's `*`/`?` are special, matched on UTF-8 bytes with ASCII-only case folding, linear-backtrack matcher; lookup and recorded name lower-cased, verbatim hash still matched for older records); `knownHostKeyTypes` / `serverHostKeyPreference` / `readKnownHostKeyTypes` for the host-key algorithm order; the pattern matcher moved to `ssh/patternMatch.ts` |
| `src/ssh/sshConfig.ts` | 226 changed | `Match` blocks, whitespace-separated `Include`, five more directive names normalised; `includePatterns`: `Include` pathname list read from ssh-config 5.3's multi-value shape (word list or single string), whitespace-separated as in OpenSSH with quoted pathnames kept whole — upstream's comma-splitting is gone (a comma is part of the pathname); a pattern with a comma that matches no file is reported through `loadFromFS`'s optional `warn` (the resolver logs it); loading only: what the config says about a host is `ssh/configEvaluator.ts`, by OpenSSH's rules |
| `src/ssh/identityFiles.ts` | 132 changed | agent lookup bounded to 10 s, then key files; `isPassphraseRequired`: an encrypted legacy-PEM or PPK key with no `.pub` is kept (`isPrivate`) like an encrypted OpenSSH key, instead of being dropped as a parse error; agent identities narrowed to parsed keys for @types/ssh2 1.x; an unreadable key file is skipped, not fatal |
| `src/ssh/sshDestination.ts` | 98 changed | bracketed IPv6 literals (`[::1]:2222`) and port parsing; `validPort` / `INVALID_DESTINATION`: `parse` returns an empty-hostname destination for a port outside 1-65535, so callers' existing empty-hostname check rejects it |
| `src/remoteLocationHistory.ts` | 168 changed | read-through `globalState`, empty-host guard, failures never reject activation |
| `src/hostTreeView.ts` | 143 changed | root nodes include hosts known only from folder history |
| `src/common/logger.ts` | 91 changed | Trace lines gated on VS Code's log level; the last 200 entries kept for Copy Diagnostics |
| `src/common/disposable.ts` | 27 changed | `disposeAll` releases everything, then reports |
| `src/common/files.ts` | 6 changed | small fixes |
| `src/common/ports.ts` | 114 removed | unused helpers dropped; `findRandomPort` binds `127.0.0.1` |
| `src/common/platform.ts` | unchanged | — |

Ours alone (no upstream counterpart): `src/tmux/*`, `src/clipboard/*`, and every file marked
*(new)* in `CLAUDE.md`'s table, plus `src/common/` `channelQueue.ts`, `connectRetry.ts`,
`deadline.ts`, `delay.ts`, `envCollection.ts`, `errorText.ts` and `shellQuote.ts`.

Outside `src/`, `package.json` (name, publisher, `contributes`, scripts, pinned
dependencies), `README.md`, `CHANGELOG.md` (ours is an index of `docs/changelog/`), the workflows and the lint/test
configuration all diverge; see `git diff a00e61a --stat -- . ':!src' ':!docs' ':!test'`.
For these, keep ours and port upstream's intent by hand.

## Merging

1. Branch: `git checkout -b vcs/upstream-sync-<date> main`.
   This repository allows squash merges only; a member enables merge commits for
   the sync PR (a squash drops upstream's ancestry and the merge base never moves).
2. `git fetch upstream && git merge upstream/master` (a merge commit, never a
   rebase — the history of both sides must stay reachable).
3. Resolve conflicts file by file against the table above: keep every `Fork:` hunk
   unless upstream fixed the same thing, and say which in the merge commit body.
   For `src/extension.ts`, take ours and re-apply upstream's activation changes.
   Upstream files that are new to us (`src/native/*`, …) come in as they are; if
   they open a terminal or connection path that bypasses the tmux layer, note it
   and decide in a follow-up, not in the merge.
4. If upstream changed the `ssh2` dependency, follow the refresh steps at the top
   of `scripts/patch-ssh2.js` — it is fail-closed and exits 1 on any version or
   anchor mismatch. Then run
   `npx vitest run test/patch-ssh2.test.ts test/package-ssh2.test.ts test/ssh/ssh2.security.test.ts`.
5. Gate: `npm install` (runs the ssh2 patch), `npm run compile:src`, `npm run lint`,
   `npm test`, `npm run test:tmux`, `npm run build`, then an F5 connect (the zombie
   rows of the acceptance matrix) — upstream changes to the resolver can break the
   terminal layer without touching `src/tmux/*`.
6. Regenerate the table above and update the fork point section in the same PR.

**Cadence:** checked by a member (the weekly `upstream-drift` bot row was retired 2026-11-28), and immediately when upstream ships a security fix. Prefer
several small merges to one large one.

## Never use GitHub's "Sync fork" → "Discard commits"

That button resets this repository's `main` onto upstream, dropping every fork
commit. It has happened once: `main` had to be restored by hand, and the commit
lint in `.github/workflows/ci-main.yml` still carries the workaround for the
broken `before` SHA it left behind. Always merge through a branch and a PR as
above.
