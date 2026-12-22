import type * as vscode from 'vscode';
import { delay } from '../common/delay';
import { errorText } from '../common/errorText';
import { UNANSWERED_RETRY_MS, type TmuxLog } from './workspaceSessions';

// Recognising a terminal of ours by its process. VS Code can revive a persisted terminal through
// its own pty host (`attachPersistentProcess`, after a window close), re-spawning our tmux argv
// while the terminal the extension sees carries no launch arguments. The tmux client is that
// terminal's process (tmux is its `shellPath`), and on a remote window `processId` is the remote
// pid (EDH row 11: terminal pid 11126 was the `list-clients` pid 11126), so one `list-clients`
// round-trip maps it to its session.

/** How many `list-clients` answers a terminal's pid may be missing from before it is taken
 * as not ours (a plain shell). More than one: a revived tmux client can report its pid a
 * moment before it has attached. */
const PID_MISS_LIMIT = 2;

/** How long after a miss the terminals missed are asked about once more. */
const MISSED_RETRY_MS = 250;

export interface ProcessMatcherDeps {
    readonly listTerminals: () => readonly vscode.Terminal[];
    /** The terminal needs no recognising: it has a slot, names a session, or runs something else. */
    readonly isKnown: (terminal: vscode.Terminal) => boolean;
    /** Client pid → session, every client on the server; `undefined` when not readable. */
    readonly clientSessions: () => Promise<ReadonlyMap<number, string> | undefined>;
    /** The remote just missed a deadline; asking would only cost another. */
    readonly isHung: () => boolean;
    /** `terminal`'s process is a client of `session`. False when that is not one of this workspace's
     * sessions (the user's own tmux, another workspace), which counts as a miss: a pid can never
     * adopt something that is not ours. */
    readonly onMatch: (terminal: vscode.Terminal, session: string) => boolean;
    readonly log: TmuxLog;
}

export class ProcessMatcher {
    private readonly deps: ProcessMatcherDeps;
    private disposed = false;
    /** How often `list-clients` did not report a terminal's pid ({@link PID_MISS_LIMIT}). */
    private readonly misses = new WeakMap<vscode.Terminal, number>();
    /** Resolved terminal pids; `null` when VS Code says there is none. */
    private readonly pids = new WeakMap<vscode.Terminal, number | null>();
    /** Terminals whose pid is still being resolved ({@link watch}). */
    private readonly pending = new WeakSet<vscode.Terminal>();
    /** Terminals seen opening that are not recognised yet — scanned alongside the window's own
     * list, which an early event may not include yet. */
    private readonly waiting = new Set<vscode.Terminal>();
    /** The shared scan in flight, if any ({@link scan}). */
    private scanning: Promise<void> | undefined;
    /** Another pass was asked for while {@link scanning} was out… */
    private rescan = false;
    /** …and whether it must re-ask about terminals already missed. */
    private rescanMissed = false;
    /** Scans in a row the remote did not answer. */
    private unanswered = 0;
    /** The pending shared re-ask ({@link scheduleRetry}). */
    private retry: ReturnType<typeof setTimeout> | undefined;

    constructor(deps: ProcessMatcherDeps) {
        this.deps = deps;
    }

    dispose(): void {
        this.disposed = true;
        this.waiting.clear();
        clearTimeout(this.retry);
        this.retry = undefined;
    }

    /** A terminal opened that names no session: possibly one of ours. */
    opened(terminal: vscode.Terminal): void {
        if (this.isCandidate(terminal)) {
            this.waiting.add(terminal);
            this.watch(terminal);
        }
    }

    closed(terminal: vscode.Terminal): void {
        this.waiting.delete(terminal);
    }

    /**
     * Ask the remote about every unrecognised terminal of the window whose pid is known.
     *
     * One scan at a time, shared: callers arriving while one is out join it (and get one more
     * pass after it), so a burst of N plain shells costs one round-trip, not N. `retryMissed`
     * also re-asks about terminals a scan has already missed (below {@link PID_MISS_LIMIT}); the
     * reconcile's own calls pass it, a pid arriving does not. Never rejects.
     */
    scan(retryMissed: boolean): Promise<void> {
        if (this.disposed) {
            return Promise.resolve();
        }
        this.rescanMissed ||= retryMissed;
        if (this.scanning !== undefined) {
            this.rescan = true;
            return this.scanning;
        }
        const scan = (async (): Promise<void> => {
            do {
                const missed = this.rescanMissed;
                this.rescan = false;
                this.rescanMissed = false;
                await this.pass(missed);
            } while (this.rescan && !this.disposed);
        })()
            .catch(err => this.deps.log.trace(`tmux terminal: recognising terminals by process failed: ${errorText(err)}`))
            .finally(() => {
                this.scanning = undefined;
            });
        this.scanning = scan;
        return scan;
    }

    /**
     * One pass. A pid still on its way is never waited for: a terminal whose process has not
     * started must not hold up the reconcile, or the terminals that are ready. Its arrival starts
     * a scan of its own ({@link watch}). Checks `disposed` after every await: a lookup that lands
     * once the layer is off must not touch a tab.
     */
    private async pass(retryMissed: boolean): Promise<void> {
        const candidates = [...new Set([...this.deps.listTerminals(), ...this.waiting])].filter(t => this.isCandidate(t));
        for (const terminal of this.waiting) {
            if (!candidates.includes(terminal)) {
                this.waiting.delete(terminal);
            }
        }
        if (candidates.length === 0) {
            return;
        }
        if (this.deps.isHung()) {
            this.retryUnanswered();
            return;
        }
        candidates.forEach(terminal => this.watch(terminal));
        await delay(0); // lets a pid VS Code already knows settle — never one that is not ready
        if (this.disposed) {
            return;
        }
        const known = candidates.flatMap(terminal => {
            const pid = this.pids.get(terminal);
            const asked = (this.misses.get(terminal) ?? 0) > 0;
            return typeof pid === 'number' && this.isCandidate(terminal) && (retryMissed || !asked) ? [{ terminal, pid }] : [];
        });
        if (known.length === 0) {
            return;
        }
        const sessionByPid = await this.deps.clientSessions();
        if (sessionByPid === undefined) {
            this.retryUnanswered();
            return;
        }
        this.unanswered = 0;
        if (this.disposed) {
            return;
        }
        let missed = false;
        for (const { terminal, pid } of known) {
            if (!this.isCandidate(terminal)) {
                continue; // accounted for while the round-trip was out
            }
            const session = sessionByPid.get(pid);
            if (session === undefined || !this.deps.onMatch(terminal, session)) {
                const misses = (this.misses.get(terminal) ?? 0) + 1;
                this.misses.set(terminal, misses);
                missed ||= misses < PID_MISS_LIMIT;
            }
        }
        if (missed) {
            this.scheduleRetry(MISSED_RETRY_MS);
        }
    }

    /** Listen for `terminal`'s pid, once. VS Code reports it when the process has started, which
     * on a busy host can be long after the tab appeared, so there is no time limit: nothing waits
     * for it, and its arrival starts a scan. */
    private watch(terminal: vscode.Terminal): void {
        if (this.pids.has(terminal) || this.pending.has(terminal)) {
            return;
        }
        this.pending.add(terminal);
        const arrived = (pid: number | undefined): void => {
            this.pending.delete(terminal);
            this.pids.set(terminal, pid ?? null);
            if (pid !== undefined && this.isCandidate(terminal)) {
                void this.scan(false);
            }
        };
        void Promise.resolve(terminal.processId).then(arrived, () => arrived(undefined));
    }

    /** A tab nobody recognised has no slot, and closing it would not end its session. */
    private retryUnanswered(): void {
        const wait = UNANSWERED_RETRY_MS[this.unanswered];
        if (wait !== undefined && this.retry === undefined) {
            this.unanswered++;
            this.scheduleRetry(wait);
        }
    }

    /** One shared re-ask, `ms` from now, for terminals a scan missed or got no answer about. */
    private scheduleRetry(ms: number): void {
        if (this.retry !== undefined || this.disposed) {
            return;
        }
        this.retry = setTimeout(() => {
            this.retry = undefined;
            void this.scan(true);
        }, ms);
    }

    /** A live terminal not recognised yet and still worth asking the remote about. */
    private isCandidate(terminal: vscode.Terminal): boolean {
        return !this.disposed
            && terminal.exitStatus === undefined
            && this.pids.get(terminal) !== null
            && (this.misses.get(terminal) ?? 0) < PID_MISS_LIMIT
            && !this.deps.isKnown(terminal);
    }
}
