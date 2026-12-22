# Roadmap — deferred, not dropped

The v1 release ([`tmux-approach.md`](tmux-approach.md)) ships the terminals-only
scope: tmux-backed terminal profile, deterministic naming/attach-or-create,
connect-time reaping, and multi-client no-steal semantics. The items below were
considered and explicitly deferred — recorded here so they aren't re-litigated
or silently forgotten, per the "honesty over completeness" principle
([`principles.md`](principles.md)).

## Delivered in 1.6.0

- **Claude Code first-class attach**, as **Go to Running Terminal...**: every
  persistent terminal on the host by what runs in it, from any window, without
  knowing a session name.
- **While you were away**: one notification after a reconnect when a program
  finished or went quiet.

Both are UI that stock open-remote-ssh does not have. Neither mentions tmux, and
terminals come back without them.

## Terminals tree view

A permanent view (mirroring `src/hostTreeView.ts`) of the terminals on the
connected host.

**Why deferred:** it repeats Go to Running Terminal, and it either polls the host
or shows stale rows. `src/tmux/runningTerminals.ts` can feed it if that changes.

## Local server download

Fetch the VS Code server on the local machine and send it over the connection, for
hosts without internet access (upstream #411 does this for its native backend).

**Why deferred:** a large change to the install path, best made on its own.

## ProxyCommand through a shell

`ssh` runs a ProxyCommand with the user's shell, so redirects and `~` work in it
(upstream #378). Here it is split into arguments and run without one.

**Why deferred:** running without a shell is a stated security property (README,
"Security"): no host or user name can become a command. Giving that up is the owner's
decision. Until then `sh -c '...'` in the config opts in, per host.

## Small gaps known at 1.6.0

Found by review, none of them loses work:

- A tab dragged in from another folder's window and closed within one round trip leaves
  its program running in the background (`src/tmux/foreignTabs.ts`).
- After a host's address changed under an open window, Go to Running Terminal lists
  terminals opened under the new address without their folder until a reload
  (`src/goToRunningTerminalCommand.ts`).
- Replacing a dead installer's lock leaves a gap of milliseconds for a second installer,
  and waiting for a repair download rescans `/proc` on every poll
  (`src/scripts/server-setup.sh`).
- EDH row 61b does not check that the destination window of the drag survives.

## Mosh-over-tmux

Layering mosh's roaming transport underneath tmux-backed terminals, so a
network change reconnects invisibly instead of requiring VS Code's own SSH
reconnect-and-reattach.

**Why deferred:** [`decision-mosh-vs-tmux.md`](decision-mosh-vs-tmux.md) already
ruled mosh out as *this release's* transport — it solves live-connection roaming,
not machine hand-off, and hand-off is the headline problem. tmux alone accepts
"reconnect (fast), re-attach" as the honest cost of a dropped network
([`persistence-model.md`](persistence-model.md)). Running mosh underneath the
existing SSH-based server/protocol channel (not replacing it — the protocol
channel is out of scope, see [`CLAUDE.md`](../../CLAUDE.md)) to smooth *just* the
terminal reconnect is a real idea, but it reintroduces a second transport
dependency for a UX polish gain, not a persistence gain. Worth a fresh look only
if seamless roaming becomes an explicit ask, not a nice-to-have.
