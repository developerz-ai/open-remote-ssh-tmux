import type * as vscode from 'vscode';

/** workspaceState key of the {@link Loss} not told yet. */
export const LINK_LOSS_STATE_KEY = 'tmux.linkLoss.v1';

/** Since when the window has been without its host, and what it had on screen then. */
export interface Loss {
    /** This machine's clock, in milliseconds. */
    readonly at: number;
    /** Sessions that had a tab. */
    readonly open: readonly string[];
}

const TICK_MS = 30_000;
/** Timers this late mean that the machine slept, not that it was busy. */
const SLEPT_MS = 3 * TICK_MS;
/** A connection still up this long after the machine woke has survived the sleep. */
const SURVIVED_MS = 5 * 60_000;

/**
 * When this window lost its host, by this machine's clock. The end of the connection is not
 * enough: a laptop that slept finds it dead only after waking up, and then it "ended" a moment
 * ago. So a slow timer notes when the machine was last awake.
 *
 * Kept in workspaceState, for the window that has to be reloaded to get its host back: that is
 * every window whose host restarted, since the editor's own server went with it.
 */
export class LinkLoss {
    private awakeAt: number;
    /** The machine slept from `from`, woke at `until`, and the connection has yet to prove itself. */
    private slept: { from: number; until: number } | undefined;

    constructor(private readonly deps: {
        readonly state: Pick<vscode.Memento, 'get' | 'update'>;
        openSessions(): ReadonlySet<string>;
        now?(): number;
    }) {
        this.awakeAt = this.now();
    }

    start(): vscode.Disposable {
        const timer = setInterval(() => this.tick(), TICK_MS);
        return { dispose: () => clearInterval(timer) };
    }

    tick(): void {
        const now = this.now();
        if (now - this.awakeAt > SLEPT_MS) {
            this.slept = { from: this.slept?.from ?? this.awakeAt, until: now };
        } else if (this.slept && now - this.slept.until > SURVIVED_MS) {
            this.slept = undefined;
        }
        this.awakeAt = now;
    }

    /** The connection ended. */
    lost(): void {
        this.tick();
        if (this.stored() === undefined) {
            this.store({ at: this.slept?.from ?? this.awakeAt, open: [...this.deps.openSessions()] });
        }
    }

    /** There is a connection again: the loss before it, told once. */
    take(): Loss | undefined {
        this.tick();
        this.slept = undefined;
        const stored = this.deps.state.get<unknown>(LINK_LOSS_STATE_KEY);
        const loss = this.stored();
        if (stored !== undefined) {
            this.store(undefined);
        }
        return loss;
    }

    private stored(): Loss | undefined {
        const { at, open } = (this.deps.state.get<unknown>(LINK_LOSS_STATE_KEY) ?? {}) as { at?: unknown; open?: unknown };
        return typeof at === 'number' && Array.isArray(open) && open.every(name => typeof name === 'string') ? { at, open } : undefined;
    }

    /** Not saved is no error: then nothing is said about this absence. */
    private store(loss: Loss | undefined): void {
        Promise.resolve(this.deps.state.update(LINK_LOSS_STATE_KEY, loss)).catch(() => undefined);
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now();
    }
}
