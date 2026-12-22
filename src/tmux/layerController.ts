import type * as vscode from 'vscode';
import type { GoToResult, TmuxSessionContext } from './terminalProvider';
import type { TmuxSettings } from './tmuxSettings';

/**
 * A wired tmux terminal layer. `refresh()` is what a later resolve-success (reconnect)
 * invokes in place of re-wiring: it re-reconciles provider state but never re-registers the
 * profile provider / event handlers / default-profile write (those survive the reconnect).
 */
export interface TmuxTerminalLayer extends vscode.Disposable {
    /** The (canonical) session identity the layer serves. */
    readonly identity: TmuxSessionContext;
    /** The tmux it starts terminals with is still the one of the current connection, as far as
     * the latest check can tell. If not, a reconnect rebuilds the layer. */
    stillFits(): boolean;
    refresh(): void;
    /** Take changed settings without rebuilding (see `decideSettingsChange`'s `refresh`). */
    reconfigure(settings: TmuxSettings): void;
    /** Sessions housekeeping must not age out — this window's mapping, once planned. */
    protectedSessions(): Promise<string[]>;
    /** Sessions this window remembers as its own, planned or not. */
    mappedSessions(): readonly string[];
    /** Sessions with a tab in this window right now. */
    openSessions(): ReadonlySet<string>;
    /** Bring one of this folder's sessions to the front, attaching it if need be. Never rejects. */
    goTo(session: string): Promise<GoToResult>;
}

/** What {@link TmuxLayerController} hands each wiring attempt, so a switch-off or rebuild
 * reaches an attempt that is still in flight. */
export interface WireAttempt {
    /** False once `unwire`/`rewire` has superseded this attempt. */
    stillCurrent(): boolean;
    /** Run `rollback` the moment this attempt is superseded — at once if it already is. Never
     * run once the attempt's layer has landed: the layer's own `dispose` owns that. */
    onSuperseded(rollback: () => void): void;
}

/**
 * Owns the one tmux terminal layer of this window across resolves, settings changes and
 * folder changes: wire it once, refresh it on every reconnect, rebuild or drop it when a
 * setting or the folder says so, or a reconnect finds another tmux. `wire` is injected so the lifecycle is unit-testable
 * without the VS Code terminal surface; it resolves `undefined` while a gate is unmet, in
 * which case wiring is retried on the next resolve.
 *
 * Wiring is asynchronous (the identity reads the SSH config, the default-profile write
 * takes seconds), so four guards matter:
 *  - a resolve arriving while wiring is in flight JOINS it rather than wiring a second layer,
 *    and refreshes that layer once it lands: it is a reconnect, and the attempt planned its
 *    restore over the connection that was just replaced;
 *  - `unwire`/`rewire` meanwhile makes that wiring stale. The {@link WireAttempt} handed to
 *    `wire` rolls back what it has registered right then (`onSuperseded`) and lets it stop
 *    before registering more (`stillCurrent`); whatever it still hands back is disposed
 *    instead of installed — a layer nobody owns would keep allocating slots;
 *  - a live setting change ({@link reconfigure}) while wiring is held and applied when the
 *    layer lands, since the attempt read its settings when it started;
 *  - {@link idle} lets a cleanup wait until every attempt, stale ones included, has landed.
 */
export class TmuxLayerController {
    private layer: TmuxTerminalLayer | undefined;
    private wiring: Promise<TmuxTerminalLayer | undefined> | undefined;
    /** Bumped by every unwire; a wiring started under an older value is stale. */
    private generation = 0;
    /** The latest live setting change that arrived while the current wiring was in flight. */
    private pendingSettings: TmuxSettings | undefined;
    /** A reconnect arrived while the current wiring was in flight. */
    private reconnected = false;
    /** Settles once every wiring started so far has landed. Never rejects. */
    private landed: Promise<void> = Promise.resolve();
    /** Rolls back the in-flight attempt; cleared when it lands. */
    private supersede: (() => void) | undefined;

    constructor(private readonly wire: (attempt: WireAttempt) => Promise<TmuxTerminalLayer | undefined>) {
    }

    /** The live layer, if one is wired. */
    get current(): TmuxTerminalLayer | undefined {
        return this.layer;
    }

    /** A layer is wired, or being wired — either way a settings change must treat it as live. */
    get wired(): boolean {
        return this.layer !== undefined || this.wiring !== undefined;
    }

    /** A resolve succeeded: wire the first time; after that (reconnect) refresh the layer, or
     * rebuild it where the host has another tmux now. */
    resolved(): Promise<TmuxTerminalLayer | undefined> {
        if (this.layer) {
            return this.reconnect(this.layer);
        }
        this.reconnected = this.wiring !== undefined;
        return this.wireNow();
    }

    /** Drop the current layer (if any) and wire a fresh one. */
    rewire(): Promise<TmuxTerminalLayer | undefined> {
        this.unwire();
        return this.wireNow();
    }

    /** Hand changed live settings to the layer — now, or when the in-flight wiring lands. */
    reconfigure(settings: TmuxSettings): void {
        if (this.layer) {
            this.layer.reconfigure(settings);
        } else if (this.wiring) {
            this.pendingSettings = settings;
        }
    }

    /** Resolves once every wiring started so far — superseded ones included — has landed. */
    idle(): Promise<void> {
        return this.landed;
    }

    /** Drop the current layer, cancel an in-flight wiring, and hand back the dropped
     * layer's identity (what the "still running" offer is about). */
    unwire(): TmuxSessionContext | undefined {
        this.generation++;
        this.wiring = undefined;
        this.pendingSettings = undefined;
        this.reconnected = false;
        const supersede = this.supersede;
        this.supersede = undefined;
        supersede?.();
        const layer = this.layer;
        this.layer = undefined;
        layer?.dispose();
        return layer?.identity;
    }

    private reconnect(layer: TmuxTerminalLayer): Promise<TmuxTerminalLayer | undefined> {
        if (!layer.stillFits()) {
            return this.rewire();
        }
        layer.refresh();
        return Promise.resolve(layer);
    }

    private wireNow(): Promise<TmuxTerminalLayer | undefined> {
        if (this.wiring) {
            return this.wiring;
        }
        const generation = this.generation;
        const stillCurrent = (): boolean => generation === this.generation;
        const rollbacks: Array<() => void> = [];
        const attempt: WireAttempt = {
            stillCurrent,
            onSuperseded: rollback => {
                if (stillCurrent()) {
                    rollbacks.push(rollback);
                } else {
                    rollback();
                }
            },
        };
        this.supersede = () => rollbacks.splice(0).forEach(rollback => rollback());
        const settle = (layer: TmuxTerminalLayer | undefined): TmuxTerminalLayer | undefined | Promise<TmuxTerminalLayer | undefined> => {
            if (!stillCurrent()) {
                layer?.dispose(); // superseded while wiring: nobody owns it
                return undefined;
            }
            rollbacks.length = 0; // landed: the layer's dispose owns teardown now
            this.supersede = undefined;
            this.wiring = undefined;
            this.layer = layer;
            const pending = this.pendingSettings;
            this.pendingSettings = undefined;
            const reconnected = this.reconnected;
            this.reconnected = false;
            if (layer && pending) {
                layer.reconfigure(pending);
            }
            return layer && reconnected ? this.reconnect(layer) : layer;
        };
        const wiring = Promise.resolve()
            .then(() => this.wire(attempt))
            .then(settle, () => settle(undefined));
        this.wiring = wiring;
        this.landed = this.landed.then(() => wiring).then(() => undefined, () => undefined);
        return wiring;
    }
}
