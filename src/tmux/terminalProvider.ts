import * as vscode from 'vscode';
import { errorText } from '../common/errorText';
import { ClosedSessions } from './closedSessions';
import { ForeignTabs } from './foreignTabs';
import { LegacyAdoption } from './legacyAdoption';
import { ProcessMatcher } from './processMatcher';
import { OwnerTags } from './ownerTags';
import type { RemoteExec } from './remoteExec';
import { RestoreQueue, type Attach } from './restoreQueue';
import { REVIVE_DEADLINE_MS, REVIVE_GRACE_MS, REVIVE_QUIET_MS } from './reviveWait';
import { SessionJump, type GoToResult } from './sessionJump';
import { SessionReconciler } from './sessionReconciler';
import { SlotClaim } from './slotClaim';
import { SlotMapping } from './slotMapping';
import { DEFAULT_HAND_OFF, STALE_CLIENT_SECONDS, type HandOffPolicy } from './slotState';
import { SlotSurveyor } from './slotSurvey';
import type { ActiveTab } from './tabPresence';
import { TakeOverOffers, type OfferTakeOver } from './takeOverOffers';
import { closeReason, isUserClose, isWindowShutdown, runsAnotherProgram, terminalOptions } from './terminalOptions';
import { TMUX_BIN } from './tmuxSession';
import { WindowTabs, type ListTerminals } from './windowTabs';
import { WorkspaceSessions, type TmuxLog, type TmuxSessionContext } from './workspaceSessions';

export type { GoToResult } from './sessionJump';
export { REVIVE_DEADLINE_MS, REVIVE_GRACE_MS, REVIVE_QUIET_MS } from './reviveWait';
export { SLOT_MAPPING_STATE_KEY } from './slotMapping';
export type { OfferTakeOver } from './takeOverOffers';
export type { ListTerminals } from './windowTabs';
export { UNREACHABLE_RETRY_MS, type TmuxLog, type TmuxSessionContext } from './workspaceSessions';

// The VS Code-facing heart of the fork: a terminal-profile provider that backs
// each integrated terminal with a tmux session (`tmuxSession.ts` builds the
// session command lines; this module only supplies the tmux binary as shellPath
// and never concatenates a tmux string). It answers VS Code — a profile requested, a terminal
// opened or closed — and wires the parts that decide *which slot* a terminal maps to, so the
// two hard invariants hold:
//
//   * Invisible — profiles are plain `{shellPath:'tmux', shellArgs, cwd}`, the tab
//     is titled after the workspace folder (never "tmux"); no tmux UI (Route A, see
//     docs/idea/tmux-approach.md). The one settings write in the whole layer —
//     `terminal.integrated.defaultProfile.linux`, Workspace-scoped, only when the user
//     has no default at any scope — lives in `defaultProfile.ts`, not here.
//   * No zombies / no stealing — a *new* terminal takes the lowest slot free here and on the
//     remote, claimed there before it is handed out, so two machines opening a terminal at once
//     never share one. On reload we re-attach this client's own mapped survivors and *adopt*
//     detached orphans (hand-off). A session another machine's client holds is taken over only
//     when that client is provably stale, or when the user accepts the offer (`slotState.ts`
//     decides; `-D` never hits a live foreign client on its own).
//
//   workspaceSessions  what the remote says about this workspace's sessions, and does to them
//   slotMapping        this client's saved slot → session record
//   windowTabs         which tab of this window shows which slot (processMatcher: by process)
//   closedSessions     the only place that decides to kill one: its tab was closed (endSessions)
//   foreignTabs        tabs of this window that show another folder's session
//   ownerTags          the owner tag follows a tab VS Code hands to another window
//   sessionReconciler  a connect: plan, restoreQueue, reviveWait, takeOverOffers, legacyAdoption
//   slotClaim          a new terminal: the lowest free slot, claimed on the remote
//   sessionJump        bring one session the user picked to the front (tabPresence: is its tab there)
//   terminalOptions    what VS Code is given to launch, and why a terminal closed
//
// Everything is dependency-inverted (D in SOLID): the remote command runner
// (`RemoteExec` — deadline-bounded and exit-code-reporting, see `remoteExec.ts`, so no
// call here can wait forever), the persistence (`vscode.Memento`), the terminal opener, and the
// logger are all injected, so the allocation/restore/adoption logic is pure and
// unit-testable with no real ssh2.
//
// Terminal close has exactly two meanings, and they are decided by `TerminalExitReason`:
//
//   * the *window* went away (shutdown/reload) or the shell exited — detach only. The
//     session lives on in the tmux server; that is the whole close-PC/open-laptop use case.
//   * the *user* closed the terminal (reason User) — `kill-session` (`closedSessions.ts`), unless
//     its process lives on: a tab detached or dragged to another window is reported the same way.
//     Session death is otherwise a process exiting (`remain-on-exit off`, 02); empty leftovers
//     are cleaned by the reaper (`sessionReaper.ts`), not here.
//
// A third kind of close looks like a shell exit but is not one: another machine took the
// session over (`-D` detaches our client, which exits 0 — reason Process, exactly like a
// shell that ended). The session is alive and in use elsewhere, so it is neither killed nor
// re-attached (that would evict the other machine right back: ping-pong); see
// `settleClosedSlot`.

/** Open a VS Code terminal for a restored/adopted session. Injected (rather than
 * calling `vscode.window.createTerminal` inline) so restore/adoption orchestration
 * is unit-testable. The production wiring passes a thin `createTerminal` adapter. */
export type OpenTerminal = (options: vscode.TerminalOptions) => void;

/** The settings a live provider can take without being rebuilt (`configure`). */
export interface TmuxProviderSettings {
    readonly historyLimit?: number;
    readonly handOff: HandOffPolicy;
}

/** Collaborators + config for a `TmuxTerminalProvider`. */
export interface TmuxTerminalDeps {
    readonly ctx: TmuxSessionContext;
    readonly exec: RemoteExec;
    /** Client-local persistence — `context.workspaceState` (see `slotMapping.ts`). */
    readonly state: vscode.Memento;
    readonly openTerminal: OpenTerminal;
    /** The window's current terminals, read at reconcile time so slots VS Code has already
     * revived from its own persistence are not restored a second time. Defaults to "none",
     * which is the correct answer for a window that has no persistence to revive from. */
    readonly listTerminals?: ListTerminals;
    /** Tells a tab that is there from one VS Code only lists (`tabPresence.ts`). Undefined → every
     * listed one is taken to be there. */
    readonly activeTab?: ActiveTab;
    readonly log: TmuxLog;
    /** This window's client id (`clientIdentity.ts`): written into every session it attaches
     * as the owner tag, and compared against it to tell our stale clients from another
     * machine's. */
    readonly clientId: string;
    /** `remote.SSH.tmux.handOff`. Default {@link DEFAULT_HAND_OFF}. */
    readonly handOff?: HandOffPolicy;
    /** The take-over offer for sessions a live client of another machine holds. Default:
     * never accepted (no UI). */
    readonly offerTakeOver?: OfferTakeOver;
    /** Idle seconds after which a foreign client counts as abandoned. Default
     * {@link STALE_CLIENT_SECONDS}; injectable so the rig need not wait two minutes. */
    readonly staleClientSeconds?: number;
    /** Scrollback lines for new sessions (`remote.SSH.tmux.historyLimit`, 05).
     * Undefined → the session model's default (50000). */
    readonly historyLimit?: number;
    /** Absolute path to the remote tmux binary, as resolved by the bootstrap probe
     * (`command -v tmux`, see `tmuxBootstrap.ts`'s `TmuxCapability.path`). Used as
     * the launched terminal's `shellPath` so VS Code invokes tmux by absolute path.
     * VS Code spawns `shellPath` directly, not through a login shell, so a bare
     * `tmux` misses installs off the default PATH (nix profile, `~/.local/bin`) and
     * fails with a tmux-naming spawn error. Undefined → fall back to a bare `tmux`
     * on PATH (probe printed no path line, or an exotic build). */
    readonly tmuxPath?: string;
    /** The probed tmux version (`TmuxCapability.version`); picks the attach chain's
     * variant (see `tmuxFeatures`). Undefined → the modern chain. */
    readonly tmuxVersion?: string;
    /** The probed `TMUX_TMPDIR` of our own remote commands (`TmuxCapability.tmpdir`), which picks
     * the tmux server; every terminal is launched with the same. Asked for each terminal, because
     * a reconnect may find another one and does not rebuild the provider. Undefined → they see
     * none. */
    readonly tmuxTmpdir?: () => string | undefined;
    /** How long reconcile waits for VS Code to revive its own persisted terminals before
     * deciding anything ({@link REVIVE_GRACE_MS}). Injectable so tests need not sleep. */
    readonly reviveGraceMs?: number;
    /** Backstop for the claim-driven wait ({@link REVIVE_DEADLINE_MS}). Injectable so tests
     * need not sleep. */
    readonly reviveDeadlineMs?: number;
    /** Quiet period that ends the wait once a revive has started ({@link REVIVE_QUIET_MS}).
     * Injectable so tests need not sleep. */
    readonly reviveQuietMs?: number;
}

export class TmuxTerminalProvider implements vscode.TerminalProfileProvider {
    private readonly ctx: TmuxSessionContext;
    private readonly openTerminal: OpenTerminal;
    private readonly log: TmuxLog;
    private readonly clientId: string;
    /** Resolved `shellPath` for every launched terminal — the probe's absolute tmux
     * path when known, else a bare `tmux` on PATH ({@link TMUX_BIN}). */
    private readonly tmuxPath: string;
    private readonly tmuxVersion?: string;
    private readonly tmuxTmpdir?: () => string | undefined;
    /** Not readonly: `configure` applies a changed `remote.SSH.tmux.historyLimit` at runtime. */
    private historyLimit?: number;

    private readonly sessions: WorkspaceSessions;
    private readonly mapping: SlotMapping;
    private readonly tabs: WindowTabs;
    private readonly matcher: ProcessMatcher;
    private readonly closed: ClosedSessions;
    private readonly foreign: ForeignTabs;
    private readonly ownerTags: OwnerTags;
    private readonly surveyor: SlotSurveyor;
    private readonly queue: RestoreQueue;
    private readonly reconciler: SessionReconciler;
    private readonly jump: SessionJump;
    private readonly claim: SlotClaim;
    /** Set by {@link dispose}: the layer was switched off. Nothing more is opened. */
    private disposed = false;

    constructor(deps: TmuxTerminalDeps) {
        const { ctx, log } = deps;
        this.ctx = ctx;
        this.openTerminal = deps.openTerminal;
        this.log = log;
        this.clientId = deps.clientId;
        this.tmuxPath = deps.tmuxPath ?? TMUX_BIN;
        this.tmuxVersion = deps.tmuxVersion;
        this.tmuxTmpdir = deps.tmuxTmpdir;
        this.historyLimit = deps.historyLimit;

        // In this order because each part is handed the ones it uses; a look the other way is a function.
        const isDisposed = (): boolean => this.disposed;
        const isOpen = (slot: number): boolean => this.tabs.isOpen(slot);
        const open = (slot: number, takeOver: boolean): void => this.reopen(slot, takeOver);
        const listTerminals = deps.listTerminals ?? ((): readonly vscode.Terminal[] => []);
        const sessions = new WorkspaceSessions({
            ctx,
            exec: deps.exec,
            log,
            clientId: deps.clientId,
            tmuxPath: this.tmuxPath,
            tmuxVersion: deps.tmuxVersion,
            staleClientSeconds: deps.staleClientSeconds ?? STALE_CLIENT_SECONDS,
        });
        const mapping = new SlotMapping(deps.state, slot => sessions.nameOf(slot));
        const closed = new ClosedSessions({
            sessions, mapping, isOpen, log,
            save: () => void this.saveMapping('closed tab'),
            isDisposed,
        });
        const legacy = new LegacyAdoption({ ctx, sessions, mapping, closed, isOpen, isDisposed, log });
        const tabs = new WindowTabs({ listTerminals, sessions, adoptedLegacy: legacy.adopted, log, onPlaced: slot => this.placed(slot) });
        const matcher = new ProcessMatcher({
            listTerminals,
            isKnown: terminal => tabs.isSettled(terminal) || tabs.isNamed(terminal) || runsAnotherProgram(terminal, this.tmuxPath),
            clientSessions: () => sessions.clientSessions(),
            isHung: () => sessions.hung,
            onMatch: (terminal, session) => this.matched(terminal, session),
            log,
        });
        const surveyor = new SlotSurveyor(sessions, tabs, mapping, deps.handOff ?? DEFAULT_HAND_OFF);
        const offers = new TakeOverOffers({
            sessions, tabs, mapping, closed, open, isDisposed, log,
            offerTakeOver: deps.offerTakeOver ?? ((): Promise<boolean> => Promise.resolve(false)),
            onUnanswered: () => this.reconciler.noteUnanswered(),
        });
        const queue = new RestoreQueue({
            tabs, mapping, surveyor, log,
            onHeldElsewhere: slot => offers.offerOnce([slot]),
            onUnanswered: () => this.reconciler.noteUnanswered(),
        });
        this.reconciler = new SessionReconciler({
            sessions, tabs, matcher, mapping, closed, legacy, surveyor, queue, open, log,
            offer: slots => offers.offerOnce(slots),
            ownTab: (slot, session) => {
                const terminal = tabs.terminalOf(slot);
                if (terminal !== undefined) {
                    void this.ownerTags.follow(terminal, session);
                }
            },
            waits: {
                graceMs: deps.reviveGraceMs ?? REVIVE_GRACE_MS,
                deadlineMs: deps.reviveDeadlineMs ?? REVIVE_DEADLINE_MS,
                quietMs: deps.reviveQuietMs ?? REVIVE_QUIET_MS,
            },
        });
        this.jump = new SessionJump({
            sessions, tabs, matcher, mapping, closed, legacy, surveyor, queue, offers, open, isDisposed, log,
            activeTab: deps.activeTab,
            planned: () => this.reconciler.planned,
        });
        this.claim = new SlotClaim({ sessions, tabs, mapping, queue, closed, isDisposed, log });
        this.sessions = sessions;
        this.mapping = mapping;
        this.closed = closed;
        this.foreign = new ForeignTabs({ tabs, sessions, log });
        this.ownerTags = new OwnerTags({ tabs, sessions, isDisposed });
        this.tabs = tabs;
        this.matcher = matcher;
        this.surveyor = surveyor;
        this.queue = queue;
    }

    /** Apply changed settings without rebuilding the provider: new terminals use the new
     * scrollback, and the next decision the new hand-off policy. */
    configure(settings: TmuxProviderSettings): void {
        this.historyLimit = settings.historyLimit;
        this.surveyor.handOff = settings.handOff;
    }

    /**
     * The layer was switched off (`remote.SSH.tmux.enabled` → off, or the folder changed):
     * stop opening terminals, and stop writing the saved mapping, which whatever comes next now
     * owns. Sessions are left exactly as they are on the remote.
     */
    dispose(): void {
        this.disposed = true;
        this.reconciler.dispose();
        this.queue.clear();
        this.queue.release();
        this.matcher.dispose();
        this.closed.dispose();
        this.mapping.retire();
    }

    /** Resolves once the restore decision of the latest {@link initialize} is made; already
     * resolved before the first. See `SessionReconciler.planned`. */
    get initialized(): Promise<void> {
        return this.reconciler.planned;
    }

    /**
     * Connect/reload reconciliation. Re-attaches this client's mapped survivors,
     * prunes dead mappings, then adopts any detached-but-live orphan session of
     * this workspace that no client holds (hand-off: PC closed → laptop takes over;
     * reconciliation: PC reconnects → its own + the laptop's orphan). Attached
     * sessions of another client are left strictly untouched (no steal, no mirror).
     *
     * `awaitRevive` is false for a reconnect (`TmuxTerminalLayer#refresh`), where VS Code has
     * nothing to revive (`SessionReconciler.reconcile`).
     */
    initialize(options: { awaitRevive?: boolean } = {}): Promise<void> {
        return this.reconciler.reconcile(options.awaitRevive !== false);
    }

    /**
     * VS Code asks for a profile when a terminal of ours is created, or when it revives one.
     * Serve a session still waiting for its tab, else claim the lowest free slot, and return
     * plain terminal options; VS Code spawns the process (on the remote — Route A). The
     * token param is intentionally omitted (nothing to cancel in this cheap path).
     *
     * Always settles: every remote call is deadline-bounded (`RemoteExec`), and when the
     * remote cannot be asked the answer is a plain shell for this one terminal — never a
     * spinner, never a guessed slot.
     */
    async provideTerminalProfile(): Promise<vscode.TerminalProfile> {
        // Wait for the restore *decision* so a brand-new terminal never races onto a slot it
        // is about to claim (duplicate mirrored tab). A failed restore must not block new
        // terminals, so its rejection is swallowed here.
        await this.initialized.catch(() => { /* restore failure never blocks a new terminal */ });
        const queued = this.disposed ? undefined : await this.queue.take();
        const profile = queued !== undefined
            ? await this.commit(queued, 'claimed from the restore queue')
            : await this.newTerminal();
        return profile ?? new vscode.TerminalProfile({});
    }

    /** A profile on a slot of its own, or `undefined` for a plain shell. */
    private async newTerminal(): Promise<vscode.TerminalProfile | undefined> {
        const slot = this.disposed ? undefined : await this.claim.take(this.historyLimit);
        if (slot === undefined) {
            if (this.sessions.silent && !this.disposed) {
                // This terminal does not persist, but it opens now; the next one tries again. One
                // info line in the log, worded without internals — nothing reaches the UI.
                this.log.info('Persistent terminals: the remote did not answer in time — opening a plain shell for this terminal');
            }
            return undefined;
        }
        const profile = await this.commit({ slot, takeOver: false }, 'new slot');
        if (profile === undefined) {
            this.closed.killUnusedClaim(slot); // created a moment ago, for a terminal that is not coming
        }
        return profile;
    }

    /**
     * Record a slot already occupied and build its profile — the one exit of every claim. A
     * claim must never outlive a failure: when the options cannot be built (a programming error
     * past the claim), or the layer was switched off meanwhile, the slot is released and
     * `undefined` returned, so the caller answers with a plain shell instead of leaking the slot
     * for the life of the window. A mapping that cannot be SAVED is not such a failure — the slot
     * backs the terminal about to open either way, and a session missing from the saved
     * mapping is found again by adoption on the next connect — so it is logged and the
     * terminal opens.
     */
    private async commit({ slot, takeOver }: Attach, what: string): Promise<vscode.TerminalProfile | undefined> {
        let options: vscode.TerminalOptions;
        try {
            options = this.buildOptions(slot, takeOver);
        } catch (err) {
            this.tabs.vacate(slot);
            this.log.trace(`tmux terminal: slot ${slot} could not be prepared: ${errorText(err)}`);
            return undefined;
        }
        this.mapping.set(slot);
        await this.saveMapping(`slot ${slot}`);
        if (this.disposed) {
            this.tabs.vacate(slot);
            return undefined;
        }
        this.log.trace(`tmux terminal: ${what === 'new slot' ? `new slot ${slot}` : `slot ${slot} ${what}`} (${this.sessions.nameOf(slot)})`);
        return new vscode.TerminalProfile(options);
    }

    /**
     * Wire from `vscode.window.onDidOpenTerminal`. Records which slot the terminal shows so the
     * matching {@link handleTerminalClosed} can free it. No-op for terminals that aren't ours.
     */
    handleTerminalOpened(terminal: vscode.Terminal): void {
        const slot = this.tabs.slotNamedBy(terminal);
        if (slot === undefined) {
            // Possibly one of ours revived without its arguments (`processMatcher.ts`):
            // recognised once its pid is known.
            this.matcher.opened(terminal);
            return;
        }
        this.tabs.place(terminal, slot);
    }

    /**
     * Wire from `vscode.window.onDidCloseTerminal`. Without this, closing and reopening a
     * terminal in the same window session never freed a slot, so every "New Terminal" after a
     * close minted a brand-new, ever-growing remote session.
     *
     * Only an *explicit user close* may kill. The event fires on disposal for four distinct
     * reasons (`isUserClose`), and everything except User must leave the session running —
     * killing on Shutdown would destroy a long Claude Code run every time the window closes,
     * which is the precise opposite of what this fork is for.
     */
    handleTerminalClosed(terminal: vscode.Terminal): void {
        this.matcher.closed(terminal);
        // Closed before anything recorded it (persistent terminals were only just switched on): its
        // launch arguments still say what it showed.
        const named = this.tabs.isSettled(terminal) ? undefined : this.tabs.slotNamedBy(terminal);
        if (named !== undefined && !this.tabs.isOnScreen(named)) {
            this.tabs.place(terminal, named);
        }
        const slot = this.tabs.closed(terminal);
        if (slot === undefined) {
            void this.foreign.closed(terminal);
        } else if (isUserClose(terminal)) {
            this.log.trace(`tmux terminal: slot ${slot} closed by the user — killing ${this.sessions.nameOf(slot)}`);
            this.mapping.delete(slot);
            this.closed.killClosedByUser(slot); // saves the mapping too
        } else if (isWindowShutdown(terminal)) {
            // The window is going away. Nothing is sent from here: VS Code kills the extension
            // host within milliseconds, before any remote call could land. The remote learns of
            // the close from the connection dropping (the close watch, `remoteExec.ts`).
            this.log.trace(`tmux terminal: slot ${slot} closed (${closeReason(terminal)}) — session kept`);
        } else {
            // A shell exit, an unknown reason, or no reason at all (VS Code < 1.71). Whether
            // the session survived is a question for the remote, not something to assert.
            this.log.trace(`tmux terminal: slot ${slot} closed (${closeReason(terminal)})`);
            void this.settleClosedSlot(slot, this.reconciler.isPlanning);
        }
    }

    /**
     * After a non-user, non-shutdown close, find out what became of the slot's session:
     *  - gone (the shell exited and took it down) — forget the slot now, rather than leaving a
     *    mapping for the next reconcile to probe and prune;
     *  - attached by another machine — our client was detached because that machine took the
     *    session over. Forget the slot (it is theirs now) and do NOT re-attach — that would
     *    evict the other machine in turn, and the two would ping-pong on every reconcile;
     *  - otherwise still there and free — kept; the next reconcile re-attaches it. When one was
     *    reading the remote as the tab closed, it has left the slot out, so another follows.
     * A probe that fails changes nothing: the mapping is kept and the next reconcile decides.
     */
    private async settleClosedSlot(slot: number, missedByPlan: boolean): Promise<void> {
        const remote = await this.sessions.read();
        if (remote === undefined || this.tabs.isOpen(slot)) {
            return;
        }
        const session = remote.find(candidate => candidate.slot === slot);
        if (session !== undefined && (!session.attached || session.owner === 'me')) {
            this.log.trace(`tmux terminal: slot ${slot} — session kept`);
            if (missedByPlan) {
                await this.initialize({ awaitRevive: false }).catch(err => this.log.trace(`tmux reconcile failed: ${errorText(err)}`));
            }
            return;
        }
        this.mapping.delete(slot);
        await this.saveMapping('close');
        if (session === undefined) {
            this.log.trace(`tmux terminal: slot ${slot} — session ended`);
        } else {
            this.log.info(`tmux terminals: slot ${slot} was taken over by another machine — session kept, not re-attaching`);
        }
    }

    /** Slots this client currently maps — observability for wiring and tests. */
    mappedSlots(): number[] {
        return this.mapping.slots();
    }

    /** The sessions this window maps, by slot — what connect-time housekeeping must leave
     * alone however long they have been idle: this window is about to restore them. */
    mappedSessionNames(): string[] {
        return this.mapping.names();
    }

    /** The sessions shown in this window right now, a tab still being opened included. */
    openSessionNames(): ReadonlySet<string> {
        return new Set(this.tabs.openSlots().map(slot => this.sessions.nameOf(slot)));
    }

    /** Bring one session of this window's folder to the front, attaching it first if it has no
     * tab here (`sessionJump.ts`). Never rejects. */
    goTo(sessionName: string): Promise<GoToResult> {
        return this.jump.goTo(sessionName);
    }

    /** `slot` has a tab on screen: it is mapped, and whatever was planned for it is done. */
    private placed(slot: number): void {
        this.queue.served(slot);
        this.closed.settled(slot);
        if (!this.mapping.has(slot)) {
            this.mapping.set(slot);
            void this.saveMapping(`slot ${slot}`);
        }
    }

    /** A terminal's process is a client of `session` (`ProcessMatcherDeps.onMatch`). */
    private matched(terminal: vscode.Terminal, session: string): boolean {
        const slot = this.tabs.slotOf(session);
        if (slot === undefined) {
            void this.foreign.recognised(terminal, session);
            return false;
        }
        if (this.tabs.place(terminal, slot)) {
            this.log.trace(`tmux terminal: slot ${slot} revived by VS Code without its arguments — recognised by its process`);
            void this.ownerTags.follow(terminal, session);
        }
        return true;
    }

    private saveMapping(what: string): Promise<void> {
        return this.mapping.save().catch(err => this.log.trace(`tmux terminal: ${what}: mapping not saved: ${errorText(err)}`));
    }

    /** Open a terminal for `slot` (`-A` is idempotent) unless it has one: a slot already backing
     * an open terminal in this window is skipped rather than spawning a second, mirrored tab. */
    private reopen(slot: number, takeOver: boolean): void {
        if (this.tabs.isOpen(slot) || this.disposed) {
            return;
        }
        this.tabs.occupy(slot);
        try {
            this.openTerminal(this.buildOptions(slot, takeOver));
        } catch (err) {
            // `createTerminal` is documented to throw ("@throws When running in an
            // environment where a new process cannot be started") and
            // this runs inside reconcile's loop. Letting it propagate would abandon every
            // remaining survivor AND skip the save that follows the loop, silently
            // discarding an already-mutated in-memory mapping (adoptions recorded, entries
            // pruned) — losing bookkeeping for sessions that are still alive on the remote.
            // Drop the slot back so a later open can retry it, and keep reconciling.
            this.tabs.vacate(slot);
            this.log.trace(`tmux terminal: slot ${slot} failed to open: ${errorText(err)}`);
        }
    }

    private buildOptions(slot: number, takeOver: boolean): vscode.TerminalOptions {
        return terminalOptions({
            session: this.sessions.nameOf(slot),
            slot,
            cwd: this.ctx.cwd,
            tmuxPath: this.tmuxPath,
            tmuxTmpdir: this.tmuxTmpdir?.(),
            attach: { historyLimit: this.historyLimit, takeOver, tmuxVersion: this.tmuxVersion, owner: this.clientId },
        });
    }
}
