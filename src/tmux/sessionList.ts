import { escapeShellArg } from '../common/shellQuote';
import { CLOSED_OPTION, OWNER_OPTION, parseClosedMarker, type CloseMarker } from './sessionOptions';
import { RESTORE_SOCKET } from './socketRecovery';
import { BOOT_TAG, classifyTmuxFailure, NOW_TAG, taggedEpoch, toNonNegativeInt } from './tmuxAnswers';
import { TMUX_BIN } from './tmuxSyntax';

// What runs on the server and who is attached: the list commands and their parsers. Sessions are
// killed on what `parseListSessions` returns, so anything a line does not say outright is left
// unknown there, never guessed. For showing terminals to the user see `runningTerminals.ts`.

/** A parsed row from `tmux list-sessions` (see `buildListSessions` `-F`). */
export interface TmuxSession {
    /** `#{session_name}` */
    readonly name: string;
    /** `#{session_attached}` as a boolean (client count > 0). */
    readonly attached: boolean;
    /** `#{session_windows}` — window count. Always ≥ 1 for a live session: tmux
     * destroys a session when its last window closes (we set `remain-on-exit off`),
     * so this never reaches 0 and is NOT a corpse signal — see `paneDead`. */
    readonly windows: number;
    /** Every pane of the session is reported dead: its processes exited but the session
     * lingers (a `remain-on-exit on` corpse). This, not `windows`, is the reapable-corpse
     * signal `shouldReap` gates on. The active pane alone is not enough: a program can open a
     * second window, and a dead one of those must not cost the live one its session. */
    readonly paneDead: boolean;
    /** `#{session_created}` — unix epoch seconds. */
    readonly createdEpoch: number;
    /** Unix epoch seconds of the session's last activity, the age evidence of the orphan rule
     * in {@link reapVerdict}: the later of `#{session_activity}` (client input, attach) and
     * the newest `#{window_activity}` (pane output) of ANY of its windows, so a detached
     * task that is still printing — in whichever window — is not idle. Needs the output
     * side in full: unless every one of its `windows` reported, its age is unknown. `undefined` for a row that carried neither — and then the session is never aged out. */
    readonly activityEpoch?: number;
    /** No client has ever attached: a session claimed a moment ago ({@link
     * buildClaimSessionCommand}) whose terminal is still on its way, or one it never reached.
     * `true` only on tmux's word. */
    readonly neverAttached?: true;
    /** `#{@orst_owner}` — the client id of the window that last attached, or `undefined` for
     * a session that carries no tag (created before tags existed, or never attached by us). */
    readonly owner?: string;
    /** `#{@orst_closed}` — the window whose connection dropped while it owned this session,
     * and when (remote epoch seconds). `undefined` when the session carries no marker. A
     * marker is only evidence about the client it names; whether that client still owns the
     * session is the reader's question (`slotState.ts`). */
    readonly closed?: CloseMarker;
}

/**
 * `tmux list-sessions` with a stable `-F` format — the reap/restore paths must
 * parse machine output, never the localised human table. A row's `#{pane_dead}` is its
 * active pane's (`0`/`1`, so always a token: the last of the four numeric fields, which
 * `parseListSessions` reads from the right once the tagged fields behind it (`a:` `l:` `o:` `c:`)
 * are taken off); whether the whole session is a corpse takes every pane, so
 * `list-panes -a` reports each (`__pane <dead> <session>`). `#{session_windows}` can never
 * fall to 0 on a live session (tmux destroys it with its last window) and says nothing here.
 *
 * It starts by restoring a lost server socket ({@link RESTORE_SOCKET}); without that, a server
 * whose socket file was deleted reads as "no server", i.e. as no sessions at all.
 *
 * The rows are preceded by the remote's clock (`__now <epoch>`, as in
 * {@link buildListClientsCommand}; read with {@link parseListSessionsClock}): the reaper
 * ages sessions against it, never against the local clock — two machines' clocks differ,
 * and a local clock running days ahead aged a fresh session into an orphan. Then the boot
 * time where there is a `/proc` (`__boot <epoch>`, {@link parseListSessionsBoot}).
 *
 * Output activity is a WINDOW's (`#{session_activity}` only moves on client input and
 * attach: a detached pane printing every second left it unchanged, verified on 3.4), and a
 * program in the pane can open a second window (`tmux new-window`) and print there while
 * the current one sits idle. So `list-windows -a` reports every window
 * (`__win <epoch> <session>`), and `parseListSessions` takes the newest per session.
 *
 * All lists come from ONE tmux invocation, `list-windows … ; … ; list-sessions …`: a client's
 * commands run back to back inside the server, so they are a single snapshot. As two
 * invocations, a window created between them was in neither list's favour — its session was
 * listed, its output was not, and a session still printing could be reaped. Verified on
 * 2.6, 3.0a, 3.4, 3.5a and 3.8: the outputs in order with exit 0; with no server, one
 * "error connecting"/"no server running" on stderr and exit 1 — what callers already
 * classify. A session whose window lines do not number its `#{session_windows}` — none, or
 * fewer — has a window nobody observed: unknown output, and it is never aged.
 */
export function buildListSessions(tmuxPath = TMUX_BIN): string {
    const next = escapeShellArg(';');
    return `${RESTORE_SOCKET}; printf '${NOW_TAG} %s\\n' "$(date +%s)"; awk '/^btime /{print "${BOOT_TAG} " $2}' /proc/stat 2>/dev/null; `
        + `${escapeShellArg(tmuxPath)} list-windows -a -F ${escapeShellArg(`${WINDOW_TAG} #{window_activity} #{session_name}`)} `
        + `${next} list-panes -a -F ${escapeShellArg(`${PANE_TAG} #{pane_dead} #{session_name}`)} `
        + `${next} list-sessions -F `
        + escapeShellArg(`#{session_name} #{session_attached} #{session_windows} #{session_created} #{pane_dead} `
            + `${ACTIVITY_FIELD}#{session_activity} ${LAST_ATTACHED_FIELD}#{session_last_attached} ${OWNER_FIELD}#{${OWNER_OPTION}} ${CLOSED_FIELD}#{${CLOSED_OPTION}}`);
}

/** The remote's own clock (epoch seconds) from a {@link buildListSessions} run, or `undefined`
 * when its line did not come back. Every epoch in a row is the remote's, so this — never the
 * local clock — is what an age may be measured against. */
export function parseListSessionsClock(stdout: string): number | undefined {
    return taggedEpoch(stdout, NOW_TAG);
}

/** When the remote booted, from a {@link buildListSessions} run; `undefined` where there is no
 * `/proc`. In a container it is its host's boot, which is earlier and so still sound here. */
export function parseListSessionsBoot(stdout: string): number | undefined {
    return taggedEpoch(stdout, BOOT_TAG);
}

/** Prefix of the activity field in a {@link buildListSessions} row — tagged like the owner
 * field, so a row from before it existed (or a fixture) still parses unambiguously. */
const ACTIVITY_FIELD = 'a:';

/** Prefix of the `#{session_last_attached}` field: empty until a client has attached once
 * (verified 2.6 … 3.8). */
const LAST_ATTACHED_FIELD = 'l:';

/** Tag on each per-window line of {@link buildListSessions}: `__win <window_activity> <session
 * name>` — the name last, so one with spaces survives. */
const WINDOW_TAG = '__win';

/** Tag on each per-pane line of {@link buildListSessions}: `__pane <pane_dead> <session name>`. */
const PANE_TAG = '__pane';

/** Tags whose lines in a {@link buildListSessions} run are never session rows. */
const LINE_TAGS = [WINDOW_TAG, PANE_TAG, BOOT_TAG];

/** Prefix of the owner field in a {@link buildListSessions} row. An untagged session prints
 * just the prefix, so the field is always exactly one token and the numeric fields stay
 * right-anchored behind it. */
const OWNER_FIELD = 'o:';

/** Prefix of the close-marker field in a {@link buildListSessions} row (last on the line). */
const CLOSED_FIELD = 'c:';

/**
 * Parse `buildListSessions` output into typed rows. Tolerant by design: empty
 * output, whitespace-only, and the `no server running …` message all mean "zero
 * sessions" (not an error); malformed lines — the remote-clock line among them — are
 * skipped. The four fields after the name are numeric, so fields are read from the right —
 * a foreign session name containing spaces still parses.
 */
export function parseListSessions(stdout: string): TmuxSession[] {
    const sessions: TmuxSession[] = [];
    const lines = stdout.split('\n').map(line => line.trim());
    const observed = observedWindows(lines);
    const dead = deadPanes(lines);
    for (const line of lines) {
        const tokens = line.split(/\s+/);
        if (line === '' || line.startsWith('no server running') || LINE_TAGS.includes(tokens[0])) {
            continue;
        }
        // The tagged fields are optional on read: rows from before they existed (and test
        // fixtures) carry five fields. They are popped right to left, in the order written.
        // A noise line of one or two such tokens (a banner reading `c:`) runs out of tokens
        // here: `popTagged` then finds nothing, and the length check below skips the line.
        const closedToken = popTagged(tokens, CLOSED_FIELD);
        const ownerToken = popTagged(tokens, OWNER_FIELD);
        const lastAttachedToken = popTagged(tokens, LAST_ATTACHED_FIELD);
        const activityToken = popTagged(tokens, ACTIVITY_FIELD);
        if (tokens.length < 5) {
            continue;
        }
        const paneDeadFlag = toNonNegativeInt(tokens[tokens.length - 1]);
        const createdEpoch = toNonNegativeInt(tokens[tokens.length - 2]);
        const windows = toNonNegativeInt(tokens[tokens.length - 3]);
        const attachedCount = toNonNegativeInt(tokens[tokens.length - 4]);
        if (paneDeadFlag === undefined || createdEpoch === undefined
            || windows === undefined || attachedCount === undefined) {
            continue;
        }
        const name = tokens.slice(0, tokens.length - 4).join(' ');
        sessions.push({
            name,
            attached: attachedCount > 0,
            windows,
            // Every window has a pane, so fewer lines than windows is a pane nobody reported on.
            paneDead: paneDeadFlag > 0 && (dead.get(name) ?? 0) >= Math.max(windows, 1),
            createdEpoch,
            activityEpoch: lastAlive(
                activityToken === undefined ? undefined : toNonNegativeInt(activityToken.slice(ACTIVITY_FIELD.length)),
                // The output side counts only when EVERY window of the session reported
                // (`#{session_windows}` of them): with one unobserved, the live task may be
                // printing in exactly that one, so the age stays unknown — never reaped.
                observed.get(name)?.count === windows ? observed.get(name)?.newest : undefined,
            ),
            neverAttached: lastAttachedToken === LAST_ATTACHED_FIELD ? true : undefined,
            owner: ownerToken === undefined || ownerToken === OWNER_FIELD ? undefined : ownerToken.slice(OWNER_FIELD.length),
            closed: closedToken === undefined ? undefined : parseClosedMarker(closedToken.slice(CLOSED_FIELD.length)),
        });
    }
    return sessions;
}

/**
 * Read a `buildListSessions` run by its exit status: the sessions when tmux answered (exit 0,
 * or a "no server running" style failure — no server simply means no sessions), `undefined`
 * when the list could not be read at all. Callers must keep the two apart: treating "could
 * not list" as "zero sessions" clears the no-steal guard and hides a dead link.
 */
export function readListSessionsResult(result: {
    readonly stdout: string;
    readonly stderr: string;
    readonly code: number | undefined;
}): TmuxSession[] | undefined {
    if (result.code === 0 || classifyTmuxFailure(result.stderr, result.code) === 'absent') {
        return parseListSessions(result.stdout);
    }
    return undefined;
}

/** Take the last token off `tokens` iff it carries `prefix`; `undefined` otherwise, an empty
 * list included. */
function popTagged(tokens: string[], prefix: string): string | undefined {
    return tokens.length > 0 && tokens[tokens.length - 1].startsWith(prefix) ? tokens.pop() : undefined;
}

/** What the {@link WINDOW_TAG} lines of a {@link buildListSessions} run say per session name:
 * the newest `#{window_activity}` and how many windows reported one. Names are joined the way
 * `parseListSessions` joins a row's, so the two agree; a line without an epoch and a name is
 * skipped — and so not counted as an observation of its window. */
function observedWindows(lines: readonly string[]): Map<string, { newest: number; count: number }> {
    const observed = new Map<string, { newest: number; count: number }>();
    for (const line of lines) {
        const tokens = line.split(/\s+/);
        const epoch = tokens.length >= 3 && tokens[0] === WINDOW_TAG ? toNonNegativeInt(tokens[1]) : undefined;
        if (epoch === undefined) {
            continue;
        }
        const name = tokens.slice(2).join(' ');
        const seen = observed.get(name);
        observed.set(name, { newest: Math.max(epoch, seen?.newest ?? 0), count: (seen?.count ?? 0) + 1 });
    }
    return observed;
}

/** How many panes of each session are reported, provided every single one is reported dead
 * ({@link PANE_TAG} lines). An answer about a pane that is anything but `1` is a live pane, and
 * a session no line names is not here at all: only evidence makes a corpse. */
function deadPanes(lines: readonly string[]): Map<string, number> {
    const dead = new Map<string, number>();
    const alive = new Set<string>();
    for (const line of lines) {
        const match = /^__pane (?:(\S+) )? *(\S.*)$/.exec(line);
        if (match?.[1] === '1') {
            dead.set(match[2], (dead.get(match[2]) ?? 0) + 1);
        } else if (match) {
            alive.add(match[2]);
        }
    }
    alive.forEach(name => dead.delete(name));
    return dead;
}

/** When a session was last alive: the later of its last input and its newest window output.
 * `undefined` without the output side — its windows did not all report, so its real age is
 * unknown, and unknown is never old enough to reap. */
function lastAlive(input: number | undefined, output: number | undefined): number | undefined {
    if (output === undefined) {
        return undefined;
    }
    return input === undefined ? output : Math.max(input, output);
}

/**
 * Every client on the server with its session and `#{client_activity}` (epoch seconds of its
 * last keyboard/mouse input — output does not move it, verified on the rig), preceded by the
 * remote's own clock so idleness is measured entirely on the remote. The exit status is
 * `list-clients`'s, so "no server" classifies like any other tmux answer. Parse with
 * {@link parseListClients}.
 */
export function buildListClientsCommand(tmuxPath = TMUX_BIN): string {
    return `printf '${NOW_TAG} %s\\n' "$(date +%s)"; ${escapeShellArg(tmuxPath)} list-clients -F `
        + escapeShellArg('#{client_session} #{client_activity}');
}

/** One attached client as {@link buildListClientsCommand} reports it. */
export interface TmuxClient {
    readonly session: string;
    /** `#{client_activity}`, epoch seconds on the remote clock. */
    readonly activity: number;
}

/** Read {@link buildListClientsCommand} output: the remote clock (`undefined` when its line is
 * missing) and the clients. The epoch is the right-most token, so a session name with spaces
 * survives; unrecognised lines are skipped. */
export function parseListClients(stdout: string): { now: number | undefined; clients: TmuxClient[] } {
    let now: number | undefined;
    const clients: TmuxClient[] = [];
    for (const rawLine of stdout.split('\n')) {
        const tokens = rawLine.trim().split(/\s+/);
        if (tokens.length < 2) {
            continue;
        }
        const epoch = toNonNegativeInt(tokens[tokens.length - 1]);
        if (epoch === undefined) {
            continue;
        }
        if (tokens.length === 2 && tokens[0] === NOW_TAG) {
            now = epoch;
        } else {
            clients.push({ session: tokens.slice(0, -1).join(' '), activity: epoch });
        }
    }
    return { now, clients };
}

/**
 * Every client on the server as `<pid> <session>` — the process id of the `tmux` client
 * itself, which for one of our terminals is the terminal's own process (tmux is its
 * `shellPath`). How a terminal VS Code revived without its launch arguments is told apart
 * (`TmuxTerminalProvider`). Parse with {@link parseListClientPids}.
 */
export function buildListClientPidsCommand(tmuxPath = TMUX_BIN): string {
    return `${escapeShellArg(tmuxPath)} list-clients -F ${escapeShellArg('#{client_pid} #{client_session}')}`;
}

/** One client as {@link buildListClientPidsCommand} reports it. */
export interface TmuxClientPid {
    readonly pid: number;
    readonly session: string;
}

/** Read {@link buildListClientPidsCommand} output. The pid is the left-most token, so a session
 * name with spaces survives; a line without a positive pid and a name is skipped. */
export function parseListClientPids(stdout: string): TmuxClientPid[] {
    const clients: TmuxClientPid[] = [];
    for (const rawLine of stdout.split('\n')) {
        const match = /^(\d+) (.+)$/.exec(rawLine.trim());
        const pid = match ? toNonNegativeInt(match[1]) : undefined;
        if (match && pid !== undefined && pid > 0) {
            clients.push({ pid, session: match[2] });
        }
    }
    return clients;
}
