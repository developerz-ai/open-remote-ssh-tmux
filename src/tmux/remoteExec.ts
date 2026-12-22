import type { ChannelOptions } from '../common/channelQueue';
import { withDeadline } from '../common/deadline';
import { errorText } from '../common/errorText';
import { escapeShellArg, loginShellCommand } from '../common/shellQuote';

// The tmux layer's command runner. Upstream's `SSHConnection#exec` resolves only when the
// remote stream closes and reports no exit code, so on a half-dead link it waits forever and
// on a live one it cannot tell "tmux said no" from "tmux never ran". Both are fixed here, on
// top of that unchanged signature (fork hygiene: no upstream hunk):
//
//   * every call is bounded by `withDeadline` — a hung channel becomes a rejection the
//     provider/reaper already treat as "could not ask", never a pending promise;
//   * the command runs as `sh -c '<start marker>; <cmd>; <exit status marker>'`: the remote
//     shell itself prints the exit status, and whatever the login shell prints around our
//     command (a banner, an exit trap) falls outside the two markers.
//
// `sh -c` because the login shell, which parses the outermost word, may be csh or fish and
// would otherwise read `;`/`$?` its own way. `loginShellCommand` is the only quoting of that
// word; it adds no injection surface.

/** The raw remote runner this module wraps — the shape of `SSHConnection#exec` (and of
 * `connectionExec.ts`'s `lazyExec`), declared locally so the tmux layer never imports `ssh2`. */
export type RawExec = (command: string, params?: undefined, options?: ChannelOptions) => Promise<{ stdout: string; stderr: string }>;

/** One remote command's outcome. `code` is the command's exit status, or `undefined` when
 * the marker never came back (the command did not run to completion under our shell), which
 * callers must read as "unknown", never as success or as "absent". */
export interface RemoteExecResult {
    readonly stdout: string;
    readonly stderr: string;
    readonly code: number | undefined;
}

/** The command-runner abstraction every remote call in `src/tmux/*` goes through. Rejects on
 * a failed channel or a missed deadline (`DeadlineError`). */
export type RemoteExec = (command: string) => Promise<RemoteExecResult>;

/** Which tmux server a connection uses, as the capability probe found it (`TmuxCapability`). */
export interface TmuxServer {
    /** `TMUX_TMPDIR` for every tmux command and terminal of this connection. Absent: the
     * default server. */
    readonly tmpdir?: string;
}

/** `script` made to talk to `server`, and unchanged for the default one. A terminal is sent to
 * the same server through its environment (`terminalOptions.ts`); a command that skipped this
 * would list, mark or kill somewhere else than where the terminals are. */
export function onTmuxServer(script: string, server: TmuxServer | undefined): string {
    return server?.tmpdir === undefined
        ? script
        : `TMUX_TMPDIR=${escapeShellArg(server.tmpdir)}; export TMUX_TMPDIR; unset TMUX; ${script}`;
}

/** The line printed before the command, with the pid of the shell that runs it: what precedes it
 * came from the login shell. */
const OUTPUT_MARKER = '__out';
const OUTPUT_LINE_RE = new RegExp(`(?:^|\\n)${OUTPUT_MARKER} (\\d+)\\n`);

/** Marker prefix of the exit-status line the wrapper appends. */
const RC_MARKER = '__rc=';

/** Wrap `command` so the remote shell marks where its output (stdout and stderr) starts and prints its exit status
 * on a final marker line. The leading `\n`s keep the markers on their own lines even when the
 * output before them does not end with a newline. */
export function wrapWithExitCode(command: string): string {
    const start = `printf '\\n${OUTPUT_MARKER} %s\\n' "$$"`;
    return loginShellCommand(`${start}; ${start} >&2; ${command}; printf '\\n${RC_MARKER}%s %s\\n' "$?" "$$"`);
}

/** What came after the start marker; all of it when there is no marker (the callers' parsers skip
 * lines they do not recognise). */
function afterStart(output: string): string {
    const start = OUTPUT_LINE_RE.exec(output);
    return start ? output.slice(start.index + start[0].length) : output;
}

/** Split a {@link wrapWithExitCode} run into the command's own output and its exit status. No
 * status marker → `code: undefined`: the answer was cut short, so its last line is dropped
 * unless it is complete. Half a line can read as a different answer, and callers end sessions
 * and forget terminals on what a line says.
 *
 * The status line is whole, on a line of its own, and from the shell that wrote the start line:
 * a folder or a session may be called `__rc=0`, and an answer cut off after that is not a
 * success. The LAST such line counts; an exit trap of the login shell may still print after it. */
export function parseExitCode(stdout: string): { stdout: string; code: number | undefined } {
    const shell = OUTPUT_LINE_RE.exec(stdout)?.[1];
    const rcLine = new RegExp(`\\n${RC_MARKER}(\\d+)${shell === undefined ? '' : ` ${shell}`}\\n`, 'g');
    const rc = [...stdout.matchAll(rcLine)].pop();
    return rc
        ? { stdout: afterStart(stdout.slice(0, rc.index)), code: parseInt(rc[1], 10) }
        : { stdout: afterStart(stdout.slice(0, stdout.lastIndexOf('\n') + 1)), code: undefined };
}

/** Build the tmux layer's {@link RemoteExec} over a raw runner: exit-code marker plus a
 * deadline of `deadlineMs` per call. A command still waiting for a channel at its deadline is
 * withdrawn: its caller has moved on, and a kill must not happen behind its back. `server` is
 * asked on every call, because a reconnect can find another one. */
export function createRemoteExec(raw: RawExec, deadlineMs: number, server: () => TmuxServer | undefined = () => undefined): RemoteExec {
    return async (command: string) => {
        const script = wrapWithExitCode(onTmuxServer(command, server()));
        const over = new AbortController();
        try {
            const { stdout, stderr } = await withDeadline(raw(script, undefined, { signal: over.signal }), deadlineMs, 'tmux command');
            return { ...parseExitCode(stdout), stderr: afterStart(stderr) };
        } finally {
            over.abort();
        }
    };
}

// The close watch (bug A of the 2026-11-14 EDH run) — the one remote command the layer leaves
// RUNNING. A window that closes cannot tell the remote so itself: VS Code kills the extension
// host ~4 ms after "terminate", which no round-trip outruns, and disposes the extension's
// subscriptions — the SSH connection among them — without waiting for `deactivate`. Meanwhile
// VS Code's pty host keeps the window's tmux clients alive for its reconnection grace (3 h),
// so another machine found every session still held: a take-over offer, or two minutes of
// waiting, where a hand-off was meant to be instant.
//
// What does reach the remote, every time, is the connection dropping. The watch command
// (`buildCloseWatchCommand`) waits for exactly that and then marks this window's sessions as
// closed; `createCloseWatch` only makes sure each connection carries one. It is started on
// every resolve (a reconnect brings a new connection) and needs no stopping: it ends with the
// connection it watches.

//
// On a server that runs one command at a time (sshd's `MaxSessions 1`) it holds the only
// channel. The terminals matter more, so there it is told to stop (`WATCH_STOP`), and exits
// without marking anything. Then a closed window looks like one that is still open: another
// machine waits out the idle threshold before it takes the terminals over.

/** Ends the watch without the connection ending: anything at all on its stdin does. */
const WATCH_STOP = 'stop';

/** What the watch prints when it was told to stop, so that its end is not taken for the end of
 * the connection. */
export const WATCH_STOPPED_MARKER = 'orst-watch-stopped';

/** What the watch needs, injected so this is testable without ssh2 (D in SOLID). */
export interface CloseWatchDeps<C extends object> {
    /** The SSH connection this window is on right now; `undefined` between connections. */
    current(): C | undefined;
    /** Run `command` on `connection`. Settles when its channel closes — for the watch, when
     * the connection is gone or it was told to stop. */
    run(connection: C, command: string, options: ChannelOptions): Promise<unknown>;
    readonly log: { trace(message: string): void };
}

/**
 * Returns `ensure(command)`: start the watch `command` (`buildCloseWatchCommand`) on the
 * current connection unless that connection already carries one. Create it once per window,
 * so a layer rebuilt on the same connection (a settings or folder change) does not start a
 * second, nor bring back one that had to give way. Never throws — a watch that cannot start
 * costs only the fallback (the other machine waits out the idle threshold) until the next call
 * retries it, never the connect.
 */
export function createCloseWatch<C extends object>(deps: CloseWatchDeps<C>): (command: string) => void {
    const watched = new WeakSet<C>();
    return (command: string) => {
        const connection = deps.current();
        if (connection === undefined || watched.has(connection)) {
            return;
        }
        watched.add(connection);
        // A watch that could not start (a channel refused just then) must not leave the
        // connection marked for its whole life: forget it, so the next `ensure` — the next
        // resolve or layer rebuild, never a loop — tries again. Only while the window is
        // still on that connection; a watch that failed because its connection died has
        // nothing left to watch.
        const failed = (err: unknown): void => {
            if (deps.current() === connection) {
                watched.delete(connection);
            }
            deps.log.trace(`Persistent terminals: close watch failed: ${errorText(err)}`);
        };
        try {
            deps.run(connection, command, { stopWith: WATCH_STOP }).catch(failed);
        } catch (err) {
            failed(err);
        }
    };
}
