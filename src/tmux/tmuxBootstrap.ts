// Remote capability gate — decides, per connection, whether tmux-backed terminals
// are available: a Unix remote with a tmux binary new enough for the options the
// session model builds (`tmuxSession.ts`). When unavailable the terminal layer
// stays off and the connection behaves exactly like upstream open-remote-ssh — a
// hard requirement: tmux is Unix-only and must never break the base SSH connect.
//
// Dependency-inverted (D in SOLID): `probeTmux` takes an `exec` function rather
// than an `SSHConnection`/`ssh2` handle, so the whole decision is pure and unit-
// testable. It is also side-effect-free by design — no logging here; the caller
// (the resolver wiring) logs one line from `reason`, keeping this module a leaf.
// The second, advisory probe here (`probeLifetimeRisk`) asks whether the host ends a
// user's processes at logout, which would take every terminal down on disconnect.
// See docs/plans/2026/07/24/101-v1-tmux-release/03-remote-bootstrap.md.

import { withDeadline } from '../common/deadline';

/** The single remote-exec capability the probe needs. Matches the shape of
 * `SSHConnection#exec` (whose extra optional params are compatible), but named as
 * its own abstraction so this module never imports `ssh2`/`ssh`. */
export type TmuxExec = (command: string) => Promise<{ stdout: string; stderr: string }>;

/** Why tmux terminals are unavailable, when they are. Absent when available.
 * `unreachable` is the one transient reason: the probe could not be asked (channel error
 * or {@link PROBE_DEADLINE_MS} passed). Nothing is cached — the resolver probes again on
 * the next resolve, and the wiring retries then (`idempotentResolveHandler`). */
export type TmuxUnavailableReason = 'windows' | 'not-installed' | 'too-old' | 'unreachable';

/** The capability decision for one remote. */
export interface TmuxCapability {
    /** True iff a usable tmux is present (≥ floor, or an exotic build we won't punish). */
    readonly available: boolean;
    /** Reported tmux version token (e.g. `3.2a`) when a numeric version was parsed. */
    readonly version?: string;
    /** Absolute path to the tmux binary, as resolved by `command -v` on the remote.
     * Present only when tmux is available and the probe printed a path line. Lets the
     * terminal layer invoke tmux by absolute path instead of re-resolving PATH under a
     * possibly non-login shell — nix / `~/.local/bin` installs aren't on the default
     * PATH, so a bare `tmux` would fail there. */
    readonly path?: string;
    /** Why tmux is unavailable. Absent when `available` is true. */
    readonly reason?: TmuxUnavailableReason;
    /** Present when the probe found this user's tmux server cut off from its deleted socket
     * and restored it — worth one log line, since it explains sessions that seemed gone. */
    readonly socketRecovered?: true;
}

/** Printed by the probe when it restored a lost server socket. */
const SOCKET_RECOVERED_MARKER = 'orst-socket-recovered';

/** Restore the socket of a tmux server that lost it, before anything else asks tmux.
 * A server whose socket file (or its whole `tmux-<uid>` directory) was deleted keeps every
 * session alive but unreachable: `tmux ls` then says "no server", the reconcile prunes the
 * window's sessions as dead and the next terminal starts a SECOND server — the user's live
 * terminals orphaned, which reads exactly like "it killed them" (seen on a real host).
 * tmux's documented recovery is SIGUSR1: the server recreates its socket.
 *
 * Only when the default socket is missing, and only to the ONE `tmux: server` of this user
 * still listening on exactly that path — found by the listening inode in `/proc/net/unix`
 * (an unlinked socket keeps its path there; the whole path, every space kept (read through `ENVIRON`: `-v` would decode
 * backslash escapes), compared with
 * repeated slashes collapsed — tmux 3.0a binds `/tmp//tmux-<uid>/default`) and that server's
 * own fds. The socket is re-checked just before the signal, so a server another window started
 * in between is not displaced (what is left is a window of microseconds, not a round-trip). Never a server of
 * another `-L`/`-S` socket, and nothing at all when two servers claim the path (each was
 * started after an earlier deletion; which one the user wants is not ours to guess). The
 * directory is created (0700) only when missing — an existing one, a symlink included, is
 * never chmod-ed; a concurrent probe that loses that race still re-checks and waits. Prints a marker only once the socket is back. One line without `!`: a csh
 * login shell rejects newlines and history-expands `!`. Linux-only by design (`/proc`);
 * elsewhere it finds no server and does nothing. */
const SOCKET_RECOVERY = 'd="${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"; s="$d/default"; [ -S "$s" ] || { p=; r=; n=0; '
    + 'for i in $(S="$s" awk "BEGIN { s = ENVIRON[\\"S\\"]; gsub(\\"/+\\", \\"/\\", s) } NF >= 8 { p = \\$0; sub(\\"^[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ \\", \\"\\", p); gsub(\\"/+\\", \\"/\\", p) } NF >= 8 && \\$4 == \\"00010000\\" && p == s {print \\$7}" /proc/net/unix 2>/dev/null); do '
    + 'for q in $(pgrep -U "$(id -u)" -x "tmux: server" 2>/dev/null); do '
    + 'ls -l "/proc/$q/fd" 2>/dev/null | grep -q "socket:\\[$i\\]" && p=$q && n=$((n+1)); done; done; '
    + '[ "$n" = 1 ] && { [ -d "$d" ] || mkdir -m 700 "$d" || [ -d "$d" ]; } && { [ -S "$s" ] || { kill -USR1 "$p" && r=1; }; } && k=0 '
    + '&& until [ -S "$s" ] || [ $k -ge 20 ]; do sleep 0.1; k=$((k+1)); done; '
    + `[ "$r" = 1 ] && [ -S "$s" ] && echo ${SOCKET_RECOVERED_MARKER}; }`;

/** Exact remote command: restore a lost server socket ({@link SOCKET_RECOVERY}), resolve
 * the binary, then print its version. Wrapped in
 * `sh -c '…'` so it runs under POSIX sh even when the remote login shell is
 * csh/tcsh — those lack a `command` builtin and treat `&&` differently, so the raw
 * form errors and tmux would be silently disabled on those hosts. If tmux is
 * absent, `command -v tmux` exits non-zero and `&&` short-circuits, so no version
 * line is printed — that absence is how we detect "not installed" (the real
 * `SSHConnection#exec` surfaces no exit code, so detection is by parsed stdout). On
 * success stdout is two lines: the resolved path (`command -v`) then `tmux <version>`,
 * after the recovery marker when a socket was restored. */
const PROBE_COMMAND = `sh -c '${SOCKET_RECOVERY}; command -v tmux && tmux -V'`;

/** Minimum tmux the session model's options require. Bumping this is a real
 * compatibility decision — keep it as named constants, not inline magic numbers. */
const FLOOR_MAJOR = 2;
const FLOOR_MINOR = 6;

/** How long the probe may take. It is awaited inside the resolver's `resolve()`, so this is
 * the most a hung channel can ever delay the base SSH connect — the bound lives here, in the
 * probe, rather than at the (upstream-derived) call site. */
export const PROBE_DEADLINE_MS = 5000;

/**
 * Probe a remote for a usable tmux.
 *
 * Platform gate first: an explicit Windows remote short-circuits to
 * `{available: false, reason: 'windows'}` and `exec` is never called — a
 * `command -v` probe errors noisily on cmd/powershell, and tmux is Unix-only
 * anyway. Only the literal `'windows'` marker (the sole non-Unix value
 * `serverSetup` produces) gates off; an unlabelled/`undefined` platform is a Unix
 * remote and is still probed, so tmux is never silently disabled on Linux/macOS.
 *
 * @param exec dependency-inverted remote command runner.
 * @param platform remote platform as surfaced by `serverSetup` (`'windows'` for a
 *   Windows remote, otherwise a Unix label or `undefined`).
 * @param deadlineMs how long to wait for the probe before settling as `unreachable`.
 */
export async function probeTmux(exec: TmuxExec, platform?: string, deadlineMs = PROBE_DEADLINE_MS): Promise<TmuxCapability> {
    if (platform === 'windows') {
        return { available: false, reason: 'windows' };
    }

    let stdout: string;
    try {
        ({ stdout } = await withDeadline(exec(PROBE_COMMAND), deadlineMs, 'tmux probe'));
    } catch {
        // The probe channel failed or hung — not a tmux verdict, but tmux is unusable for
        // this resolve. Degrade gracefully (terminals off) rather than break or stall the
        // connect; `unreachable` (not `not-installed`) so the log says what happened.
        return { available: false, reason: 'unreachable' };
    }

    const version = parseVersionToken(stdout);
    if (version === undefined) {
        return { available: false, reason: 'not-installed' };
    }

    // Only surfaced on the available branches: an unusable tmux (too old / absent)
    // has no path worth threading downstream. Omitted when no path line was printed.
    const path = parsePath(stdout);
    const meetsFloor = versionMeetsFloor(version);
    if (meetsFloor === undefined) {
        // Exotic build (e.g. `tmux master`): can't compare, so don't punish it —
        // assume usable, but report no version since we couldn't parse one.
        return path ? { available: true, path } : { available: true };
    }
    if (!meetsFloor) {
        return { available: false, version, reason: 'too-old' };
    }
    const capability: TmuxCapability = path ? { available: true, version, path } : { available: true, version };
    return socketRecovered(stdout) ? { ...capability, socketRecovered: true } : capability;
}

/** Whether the probe printed {@link SOCKET_RECOVERED_MARKER} on a line of its own. */
function socketRecovered(stdout: string): boolean {
    return stdout.split('\n').some(line => line.trim() === SOCKET_RECOVERED_MARKER);
}

/** Extract the version token `tmux -V` prints (the `<version>` in `tmux <version>`),
 * e.g. `3.2a`. Returns `undefined` when no such line exists (tmux not installed) —
 * the `command -v` path line (`/usr/bin/tmux`) never matches. */
function parseVersionToken(stdout: string): string | undefined {
    return /^tmux (\S+)/m.exec(stdout)?.[1];
}

/** Extract the resolved binary path that `command -v tmux` prints. POSIX `command -v`
 * prints an absolute path for an external command, so we require a leading `/` — that
 * also rejects the `tmux <version>` line, so it is never mistaken for a path. Only lines
 * BEFORE the version line count (the path is printed right before it), and the last
 * absolute one wins: a login shell's rc file may print a banner first (verified on the
 * real-tmux rig — reading line 1 only dropped the path and fell back to a bare `tmux`).
 * Returns `undefined` when no such line was printed. */
function parsePath(stdout: string): string | undefined {
    const lines = stdout.split('\n').map(line => line.trim());
    const versionLine = lines.findIndex(line => /^tmux \S/.test(line));
    const candidates = versionLine === -1 ? lines : lines.slice(0, versionLine);
    return candidates.filter(line => line.startsWith('/')).pop();
}

/** Whether a version token clears the floor. `undefined` when the token has no
 * parseable `major.minor` (an exotic build we choose not to reject). */
function versionMeetsFloor(versionToken: string): boolean | undefined {
    const match = /(\d+)\.(\d+)/.exec(versionToken);
    if (!match) {
        return undefined;
    }
    const major = parseInt(match[1], 10);
    const minor = parseInt(match[2], 10);
    if (major !== FLOOR_MAJOR) {
        return major > FLOOR_MAJOR;
    }
    return minor >= FLOOR_MINOR;
}

/** What the remote's service manager says about the tmux server outliving the SSH login. */
export interface LifetimeFacts {
    /** logind's `KillUserProcesses`; `undefined` when it could not be read. */
    readonly killUserProcesses?: boolean;
    /** This user's `Linger`; `undefined` when it could not be read. Informational only. */
    readonly linger?: boolean;
    /** The terminals will probably not survive a disconnect on this host. */
    readonly lifetimeRisk: boolean;
}

/**
 * Ask systemd-logind whether it ends a user's processes at logout. The tmux server is
 * started from the SSH login, so it lives in that login's session scope; with logind's
 * `KillUserProcesses=yes` the scope — server and every terminal in it — is terminated when
 * the connection closes. `Linger` is read too, for the log: it keeps the user's service
 * manager running but does NOT exempt the session scope, so it does not change the verdict.
 * `loginctl show-session` with no id prints the manager's properties. Each call is bounded
 * by `timeout` where it exists (a wedged D-Bus must not hold the channel) and silenced; no
 * loginctl at all (non-systemd, macOS) answers nothing, which reads as "unknown". It is POSIX
 * sh and must be run as such: the caller's runner (`tmuxExec`, `remoteExec.ts`) wraps it in
 * `sh -c '…'`, so a csh or fish login shell never parses it. One line because that wrapper
 * is a single-quoted argument, and csh rejects a newline inside quotes.
 */
export const LIFETIME_PROBE_COMMAND = 'if command -v loginctl >/dev/null 2>&1; then '
    + 't=; command -v timeout >/dev/null 2>&1 && t="timeout 3"; '
    + '$t loginctl show-session -p KillUserProcesses 2>/dev/null; '
    + '$t loginctl show-user "$(id -un)" -p Linger 2>/dev/null; fi; true';

/** Read {@link LIFETIME_PROBE_COMMAND} output. Anything unrecognised is "unknown" — and
 * unknown is never a risk: the warning is only worth showing on evidence. */
export function parseLifetimeFacts(stdout: string): LifetimeFacts {
    const flag = (key: string): boolean | undefined => {
        const value = new RegExp(`^${key}=(yes|no)\\s*$`, 'm').exec(stdout)?.[1];
        return value === undefined ? undefined : value === 'yes';
    };
    const killUserProcesses = flag('KillUserProcesses');
    const linger = flag('Linger');
    return {
        ...(killUserProcesses === undefined ? {} : { killUserProcesses }),
        ...(linger === undefined ? {} : { linger }),
        lifetimeRisk: killUserProcesses === true,
    };
}

/** Run the lifetime probe over a deadline-bounded runner. Never throws: a failed probe is
 * "unknown". Kept apart from {@link probeTmux}, which the resolver awaits on every connect —
 * this is advisory, so it must never be able to delay or fail the connect. */
export async function probeLifetimeRisk(exec: TmuxExec): Promise<LifetimeFacts> {
    try {
        return parseLifetimeFacts((await exec(LIFETIME_PROBE_COMMAND)).stdout);
    } catch {
        return { lifetimeRisk: false };
    }
}
