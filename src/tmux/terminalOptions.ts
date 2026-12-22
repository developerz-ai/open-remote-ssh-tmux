import type * as vscode from 'vscode';
import { buildAttachOrCreateArgv, TMUX_BIN, type AttachOrCreateOptions } from './tmuxSession';

// How one of our terminals looks to VS Code: plain terminal options, nothing that names tmux. And,
// at the end, what VS Code says about one that closed.

export interface TerminalLaunch {
    /** The session to attach, by name. */
    readonly session: string;
    readonly slot: number;
    /** The workspace folder on the remote. */
    readonly cwd: string;
    /** The tmux binary: the probe's absolute path, else a bare `tmux` on PATH. */
    readonly tmuxPath: string;
    /** `TMUX_TMPDIR` as the layer's own remote commands see it; `undefined` when they see none. */
    readonly tmuxTmpdir?: string;
    readonly attach: Omit<AttachOrCreateOptions, 'tmuxPath' | 'detached'>;
}

export function terminalOptions({ session, slot, cwd, tmuxPath, tmuxTmpdir, attach }: TerminalLaunch): vscode.TerminalOptions {
    return {
        // Invisible UX: title the tab after the workspace folder, never "tmux".
        name: tabTitle(cwd, slot),
        shellPath: tmuxPath,
        shellArgs: buildAttachOrCreateArgv(session, cwd, undefined, { ...attach, tmuxPath }),
        cwd,
        // `null` deletes the variable from the pty's environment. An inherited `TMUX`
        // naming this same server makes `new-session` refuse ("sessions should be nested
        // with care"), failing the attach chain after it borrowed the global
        // history-limit — and a stale `TMUX_PANE` would misdirect tools inside. Programs in
        // the pane are unaffected: tmux sets both there itself.
        //
        // `TMUX_TMPDIR` picks the tmux SERVER, so the terminal has to see what our own commands
        // see. It did not: VS Code gives a terminal the login shell's environment, and a value
        // from the user's ~/.profile put the visible session on another server than the one
        // claims, lists, kills and the reaper talk to — closing its tab ended nothing.
        env: { TMUX: null, TMUX_PANE: null, TMUX_TMPDIR: tmuxTmpdir ?? null },
        // Deliberately NOT `isTransient: true`. That opted the terminal out of VS Code's
        // own persistence, on the reasoning that tmux owns lifetime so VS Code should
        // keep its hands off. It owns the *session*, but not the *window*: the same
        // persistence layer is what restores split and group layout, so opting out threw
        // away every split the user had made and returned their terminals as flat tabs.
        // Letting VS Code revive them is harmless — it relaunches this same
        // `new-session -A` argv, which re-attaches the session it left — and the
        // duplicate-restore race that creates is handled in `windowTabs.ts`. It does so without
        // asking us, but not before the resolve has probed tmux and restored a lost socket.
    };
}

/**
 * The tab's title: the workspace folder, numbered from the second terminal on (`api`, `api 2`).
 * The number is the slot's, so a terminal keeps it on every machine. Never used to recognise a
 * terminal: VS Code may bring one back under a title from an older version or one the user typed.
 */
export function tabTitle(remotePath: string, slot: number): string {
    const folder = lastSegment(remotePath);
    return slot === 0 ? folder : `${folder} ${slot + 1}`.trimStart();
}

/** The terminal was launched with a program that is not tmux (a plain shell), so its process
 * cannot be a tmux client. One revived without its launch arguments names no program. */
export function runsAnotherProgram(terminal: vscode.Terminal, tmuxPath: string): boolean {
    const options = terminal.creationOptions;
    if (options === undefined || !('shellPath' in options) || options.shellPath === undefined) {
        return false;
    }
    return options.shellPath !== tmuxPath && lastSegment(options.shellPath) !== TMUX_BIN;
}

/** Last path segment of a POSIX path (remote paths are Unix — tmux is Unix-only). Falls back to
 * the whole path for edge inputs. */
function lastSegment(remotePath: string): string {
    const trimmed = remotePath.replace(/\/+$/, '');
    const slash = trimmed.lastIndexOf('/');
    const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
    return base || remotePath;
}

// Why a terminal closed. Terminal close has exactly two meanings, decided by
// `TerminalExitReason`: the user closed it, which ends its session, or anything else (the window
// went away, the shell exited, another machine took the session over), which never does.

/** `TerminalExitStatus` with `reason` (added in VS Code 1.71) declared optional. The
 * engines floor (^1.90.0) always has it, but {@link exitReason} keeps reading it through
 * this structural view so a host that omits it reads as `undefined` — exactly how the
 * callers below must (and do) treat an unknown reason. */
type TerminalExitStatusWithReason = vscode.TerminalExitStatus & {
    /** Upstream numeric `TerminalExitReason`: Unknown=0, Shutdown=1, Process=2, User=3. */
    readonly reason?: number;
};

/** `TerminalExitReason.User` (upstream 1.71+: "The user closed the terminal"). Written as
 * a literal rather than referencing `vscode.TerminalExitReason.User`, so no host that lacks
 * the enum object can make this event handler throw on dereferencing it. */
const EXIT_REASON_USER = 3;

/** `TerminalExitReason.Shutdown` (upstream 1.71+: the window closed or reloaded). A literal
 * for the same reason as {@link EXIT_REASON_USER}. */
const EXIT_REASON_SHUTDOWN = 1;

/** The terminal's exit reason as a plain number — upstream `TerminalExitReason`
 * (Unknown=0, Shutdown=1, Process=2, User=3) — when the host reports one, `undefined`
 * when it does not (read through {@link TerminalExitStatusWithReason}). */
function exitReason(terminal: vscode.Terminal): number | undefined {
    return (terminal.exitStatus as TerminalExitStatusWithReason | undefined)?.reason;
}

/** Whether a closed terminal was closed *by the user*, as opposed to a window
 * reload/shutdown or the shell process exiting — the one case that kills the session.
 *
 * When the host reports no `exitStatus.reason`, the reason is simply unknowable. The two
 * possible mistakes are not symmetric: wrongly keeping a session costs one stale terminal
 * that the next reconcile re-attaches, wrongly killing one destroys work that cannot be
 * recovered. So an absent reason means "not a user close". */
export function isUserClose(terminal: vscode.Terminal): boolean {
    return exitReason(terminal) === EXIT_REASON_USER;
}

/** Whether the terminal closed because its window is going away. */
export function isWindowShutdown(terminal: vscode.Terminal): boolean {
    return exitReason(terminal) === EXIT_REASON_SHUTDOWN;
}

/** Human-readable close reason for the trace log. */
export function closeReason(terminal: vscode.Terminal): string {
    switch (exitReason(terminal)) {
        case 1: return 'window shutdown/reload';
        case 2: return 'shell process exit';
        default: return 'unknown';
    }
}
