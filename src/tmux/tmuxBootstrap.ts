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
import { parseExitCode, wrapWithExitCode, type TmuxServer } from './remoteExec';
import { RESTORE_SOCKET, SOCKET_RECOVERED_MARKER } from './socketRecovery';
import { ownedSessionPattern } from './tmuxSession';

/** The single remote-exec capability the probe needs. Matches the shape of
 * `SSHConnection#exec` (whose extra optional params are compatible), but named as
 * its own abstraction so this module never imports `ssh2`/`ssh`. */
export type TmuxExec = (command: string) => Promise<{ stdout: string; stderr: string }>;

/** Why tmux terminals are unavailable, when they are. Absent when available.
 * `unreachable` is the one transient reason: the probe got no answer (channel error, cut short,
 * or {@link PROBE_DEADLINE_MS} passed). Nothing is cached — the resolver probes again on
 * the next resolve, and the wiring retries then (`idempotentResolveHandler`). */
export type TmuxUnavailableReason = 'windows' | 'not-installed' | 'too-old' | 'unreachable';

/** The capability decision for one remote. */
export interface TmuxCapability extends TmuxServer {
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
    /** `TMUX_TMPDIR` for this connection's commands (`onTmuxServer`) AND terminals (their
     * environment); absent for the default server. It is the value our commands run with, which
     * a terminal does not see by itself: VS Code gives it the environment of an interactive
     * login shell. Unless terminals are found running elsewhere, see {@link otherServer}. */
    readonly tmpdir?: string;
    /** This user has terminals of ours on a second tmux server. Older versions started them
     * there when `TMUX_TMPDIR` was set in the login profile only. `followed`: this connection
     * works on that server ({@link tmpdir} names it). `ignored`: it was not clear which server
     * to use, so it is the default one. Worth one log line either way. */
    readonly otherServer?: 'followed' | 'ignored';
    /** Why tmux is unavailable. Absent when `available` is true. */
    readonly reason?: TmuxUnavailableReason;
    /** Present when the probe found this user's tmux server cut off from its deleted socket
     * and restored it — worth one log line, since it explains sessions that seemed gone. */
    readonly socketRecovered?: true;
}

/** Prefix of the line carrying {@link TmuxCapability.tmpdir}. */
const TMPDIR_MARKER = 'orst-tmpdir ';

/** Where tmux is installed without being on the PATH of a non-login ssh command: per-user
 * installs first, then Homebrew (Linux and macOS), nix, snap, MacPorts and pkgsrc. */
const OFF_PATH_DIRS = [
    '"$HOME/.local/bin"', '"$HOME/bin"', '"$HOME/.nix-profile/bin"', '"$HOME/.linuxbrew/bin"',
    '/usr/local/bin', '/opt/homebrew/bin', '/home/linuxbrew/.linuxbrew/bin',
    '"/etc/profiles/per-user/$(id -un)/bin"', '/run/current-system/sw/bin', '/nix/var/nix/profiles/default/bin',
    '/snap/bin', '/opt/local/bin', '/usr/pkg/bin',
];

/** Print tmux's path, then its version: the one on PATH, else the first of
 * {@link OFF_PATH_DIRS}. Nothing at all when there is none, which is how "not installed" reads. */
const FIND_TMUX = `t=$(command -v tmux) || for b in ${OFF_PATH_DIRS.join(' ')}; do [ -x "$b/tmux" ] && t="$b/tmux" && break; done; `
    + '[ -n "$t" ] && printf \'%s\\n\' "$t" && "$t" -V';

/** Prefix of the line naming the directory of another server to work on. */
const FOLLOW_MARKER = 'orst-follow ';
/** Printed when there may be such a server but it is not clear that it is the one to use. */
const OTHER_IGNORED_MARKER = 'orst-other-ignored';

/**
 * Terminals of ours on another tmux server of this user: older versions listed and claimed on
 * the server the ssh command saw while the terminal, started with the login profile's
 * `TMUX_TMPDIR`, ran on another. A session cannot be moved, so the connection moves instead.
 *
 * Another server is one listening on `<dir>/tmux-<uid>/default`, read from `/proc/net/unix`.
 * Without one, the usual case, that is a single `awk` and nothing more. Each is only ever asked
 * for its session names, never written to; `list-sessions` does not start a server either. What
 * counts is a session of our exact naming that a client has attached to: a claim nobody used
 * says nothing about where the terminals are. It is followed only when it is the one server
 * with such sessions and ours has none. Two of them, sessions on both, no proper answer within
 * a second, or so many servers that asking them takes two: stay, and say so. (The reading happens INSIDE the `timeout`: a tmux client
 * hands its stdout to the server, so with a server that hangs, a `$(tmux …)` out here would
 * wait for ever even with the client killed; reproduced on 3.8.) A socket that is not at that path HERE belongs to a container on
 * the host's network (or was deleted), and one that is `-ef` ours is ours under another name.
 */
const FOLLOW_OTHER_SERVER = `[ -z "$t" ] || S="$s" U="/tmux-$(id -u)/default" awk 'BEGIN { s = ENVIRON["S"]; u = ENVIRON["U"]; gsub("/+", "/", s) } `
    + `NF >= 8 && $4 == "00010000" { p = $0; sub("^[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ ", "", p); gsub("/+", "/", p); `
    + `if (p != s && length(p) > length(u) && substr(p, length(p) - length(u) + 1) == u) print p }' /proc/net/unix 2>/dev/null | sort -u | { `
    + `used() { timeout -s KILL 1 sh -c 'l=$("$@" list-sessions -F "#{session_name} #{session_last_attached}") || exit 2; `
    + `printf "%s\\n" "$l" | grep -Eq "^${ownedSessionPattern()} [0-9]+$"' sh "$t" "$@" </dev/null >/dev/null 2>&1; }; `
    + 'f=; n=0; x=; e=$(($(date +%s)+2)); while IFS= read -r p; do [ -S "$p" ] && [ -O "$p" ] || continue; [ "$p" -ef "$s" ] && continue; '
    + '[ "$(date +%s)" -lt $e ] || { x=1; break; }; used -S "$p"; case $? in 0) f=$p; n=$((n+1));; 1) ;; *) x=1; break;; esac; done; '
    + 'if [ "$n" = 1 ] && [ -z "$x" ]; then used; case $? in 1|2) ;; *) x=1;; esac; fi; '
    + `if [ "$n" = 1 ] && [ -z "$x" ]; then printf "${FOLLOW_MARKER}%s\\n" "\${f%/tmux-*/default}"; `
    + `elif [ "$n" != 0 ] || [ -n "$x" ]; then echo ${OTHER_IGNORED_MARKER}; fi; }`;

/** The whole probe, one round trip: restore a lost server socket, report `TMUX_TMPDIR`, find
 * tmux, find our terminals on another server. Runs under POSIX sh whatever the login shell is,
 * and what that shell prints by itself is told apart from the answer ({@link wrapWithExitCode}). */
const PROBE_COMMAND = wrapWithExitCode(
    `${RESTORE_SOCKET}; [ -z "$TMUX_TMPDIR" ] || printf '${TMPDIR_MARKER}%s\\n' "$TMUX_TMPDIR"; ${FIND_TMUX}; ${FOLLOW_OTHER_SERVER}`);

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
        const answer = parseExitCode((await withDeadline(exec(PROBE_COMMAND), deadlineMs, 'tmux probe')).stdout);
        if (answer.code === undefined) {
            // It did not run to its end: a dropped connection, a login shell that cannot run
            // `sh`. What did arrive is not an answer.
            return { available: false, reason: 'unreachable' };
        }
        stdout = answer.stdout;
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

    const meetsFloor = versionMeetsFloor(version);
    if (meetsFloor === false) {
        return { available: false, version, reason: 'too-old' };
    }
    // Only surfaced on the available branch: an unusable tmux has nothing worth threading
    // downstream. Each is left out when its line was not printed.
    const path = parsePath(stdout);
    const followed = markedValue(stdout, FOLLOW_MARKER);
    const tmpdir = followed ?? markedValue(stdout, TMPDIR_MARKER);
    const otherServer = followed !== undefined ? 'followed' as const : hasLine(stdout, OTHER_IGNORED_MARKER) ? 'ignored' as const : undefined;
    return {
        available: true,
        // An exotic build (e.g. `tmux master`) cannot be compared, so don't punish it: assume
        // usable, but report no version since we couldn't parse one.
        ...(meetsFloor === undefined ? {} : { version }),
        ...(path === undefined ? {} : { path }),
        ...(tmpdir === undefined ? {} : { tmpdir }),
        ...(otherServer === undefined ? {} : { otherServer }),
        ...(hasLine(stdout, SOCKET_RECOVERED_MARKER) ? { socketRecovered: true as const } : {}),
    };
}

/** Whether the probe printed `marker` on a line of its own. */
function hasLine(stdout: string, marker: string): boolean {
    return stdout.split('\n').some(line => line.trim() === marker);
}

/** What follows `marker` on the line that starts with it. */
function markedValue(stdout: string, marker: string): string | undefined {
    return stdout.split('\n').find(line => line.startsWith(marker))?.slice(marker.length);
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
