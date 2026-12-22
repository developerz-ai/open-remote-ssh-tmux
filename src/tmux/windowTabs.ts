import type * as vscode from 'vscode';
import { errorText } from '../common/errorText';
import { isOurSession } from './tmuxSession';
import type { TmuxLog, WorkspaceSessions } from './workspaceSessions';

// Which tab of this window shows which slot. VS Code gives a profile provider no handle to the
// terminal it makes from a returned profile (nor does the `createTerminal` adapter return one), so
// the pairing is read back from the terminals themselves: from the session name in their launch
// arguments, or, for one revived without them, from its process (`processMatcher.ts`).
//
// It also keeps the one-client-per-session rule on this side of the link: a second tab for a slot
// that is already on screen is discarded here, because two tmux clients on one session mirror
// each other's keystrokes and clamp the window to the smaller size.

/** The terminals currently open in this window. Injected so the terminal layer is testable;
 * production passes `() => vscode.window.terminals`. */
export type ListTerminals = () => readonly vscode.Terminal[];

/** Terminals that no longer count: duplicate tabs disposed here, and tabs that turned out not to be
 * in this window any more ({@link WindowTabs.letGo}). Their close event must not be mistaken for the
 * user closing a terminal — VS Code may well report an extension-initiated dispose as
 * `TerminalExitReason.User`, and that kills the session, which here is still in use by the
 * tab we kept. Kept for the life of the window, not of a `WindowTabs`: when a changed setting puts
 * another in its place, VS Code still lists such a terminal, or is about to report its close. */
const discarded = new WeakSet<vscode.Terminal>();

export interface WindowTabsDeps {
    readonly listTerminals: ListTerminals;
    readonly sessions: WorkspaceSessions;
    /** Legacy session names adopted in this window → the slot they hold now. A terminal VS Code
     * reconnected after the upgrade still carries the old name in its arguments. */
    readonly adoptedLegacy: ReadonlyMap<string, number>;
    readonly log: TmuxLog;
    /** `slot` has a tab on screen that this module had not seen before. */
    readonly onPlaced: (slot: number) => void;
}

export class WindowTabs {
    private readonly deps: WindowTabsDeps;
    /** Slots backing a terminal of this window, one still being opened included. */
    private readonly open = new Set<number>();
    /** Live terminal → slot, so a later close finds the right one. */
    private readonly slots = new Map<vscode.Terminal, number>();
    /** Tab closes so far, and for each slot which one was its last ({@link closedSince}). */
    private closes = 0;
    private readonly lastClose = new Map<number, number>();
    /** Slots to bring to the front as soon as their tab exists ({@link showOnceOpen}). */
    private readonly wantedInFront = new Set<number>();

    constructor(deps: WindowTabsDeps) {
        this.deps = deps;
    }

    isOpen(slot: number): boolean {
        return this.open.has(slot);
    }

    /** `slot`'s tab is on screen, not merely on its way. */
    isOnScreen(slot: number): boolean {
        return this.terminalOf(slot) !== undefined;
    }

    openSlots(): number[] {
        return [...this.open];
    }

    /** Hold `slot` for a terminal about to open. Every claim does this in the same synchronous
     * step that chooses the slot, so two callers can never both find it free. */
    occupy(slot: number): void {
        this.open.add(slot);
    }

    vacate(slot: number): void {
        this.open.delete(slot);
        this.wantedInFront.delete(slot);
    }

    /** The terminal already has a slot, or no longer counts. */
    isSettled(terminal: vscode.Terminal): boolean {
        return this.slots.has(terminal) || discarded.has(terminal);
    }

    /** The session named by the terminal's launch arguments: the element after the first `-s`
     * (`buildAttachOrCreateArgv`'s shape). Any session, not only this workspace's. */
    sessionIn(terminal: vscode.Terminal): string | undefined {
        const options = terminal.creationOptions;
        if (!options || !('shellArgs' in options) || !Array.isArray(options.shellArgs)) {
            return undefined;
        }
        const flagIndex = options.shellArgs.indexOf('-s');
        const name = flagIndex >= 0 ? options.shellArgs[flagIndex + 1] : undefined;
        return typeof name === 'string' ? name : undefined;
    }

    /** The slot of one of this workspace's sessions by name (canonical, or a legacy name adopted
     * in this window); `undefined` for any other session. */
    slotOf(session: string): number | undefined {
        return this.deps.sessions.slotOf(session) ?? this.deps.adoptedLegacy.get(session);
    }

    /** The slot the terminal's launch arguments name, if it is one of this workspace's. */
    slotNamedBy(terminal: vscode.Terminal): number | undefined {
        const session = this.sessionIn(terminal);
        return session === undefined ? undefined : this.slotOf(session);
    }

    /** The terminal's launch arguments settle what it shows: a slot, or a session that is none of
     * ours. A persistent session's name that fits no slot does not. It may be one of this folder's
     * all the same, by a name from before the upgrade: the session was renamed then, and the
     * arguments of a terminal never change. Its process tells (`processMatcher.ts`). */
    isNamed(terminal: vscode.Terminal): boolean {
        const session = this.sessionIn(terminal);
        return session !== undefined && (this.slotOf(session) !== undefined || !isOurSession(session));
    }

    /**
     * Claim the slots of terminals VS Code has already revived from its own persistence,
     * before reconcile decides anything. Without this, restore would re-attach a session
     * that is on screen already — two tmux clients on one session.
     *
     * Only terminals whose arguments name one of *this* workspace's sessions count, so a
     * plain shell or another workspace's terminal never reserves a slot. A second one on the same
     * session is a duplicate like any other ({@link place}).
     */
    absorbWindow(): void {
        for (const terminal of this.deps.listTerminals()) {
            const slot = this.slotNamedBy(terminal);
            if (slot === undefined || this.isSettled(terminal)) {
                continue;
            }
            if (this.place(terminal, slot)) {
                this.deps.log.trace(`tmux terminal: slot ${slot} already revived by VS Code — leaving it alone`);
            }
        }
    }

    /** Record `terminal` as backing `slot`, or discard it when another terminal already does.
     * True when it was recorded. */
    place(terminal: vscode.Terminal, slot: number): boolean {
        if (this.slots.has(terminal)) {
            return false; // already accounted for (absorbWindow saw it)
        }
        if (this.isOnScreen(slot)) {
            this.discard(terminal, slot);
            return false;
        }
        this.record(terminal, slot);
        return true;
    }

    /** A terminal closed: the slot it backed, now free again, or `undefined` when it backed none.
     * A discarded duplicate backs none; its slot belongs to the terminal that was kept. */
    closed(terminal: vscode.Terminal): number | undefined {
        const slot = this.slots.get(terminal);
        if (slot !== undefined) {
            this.slots.delete(terminal);
            this.vacate(slot);
            this.lastClose.set(slot, ++this.closes);
        }
        return slot;
    }

    /** A point to ask {@link closedSince} about. */
    mark(): number {
        return this.closes;
    }

    /** Whether `slot`'s tab closed after `mark`. Anything read from the remote before that is out
     * of date about it: it still shows a session the user has just closed. */
    closedSince(slot: number, mark: number): boolean {
        return (this.lastClose.get(slot) ?? 0) > mark;
    }

    isDiscarded(terminal: vscode.Terminal): boolean {
        return discarded.has(terminal);
    }

    /** The tab that shows `slot`, once it is on screen. */
    terminalOf(slot: number): vscode.Terminal | undefined {
        return [...this.slots].find(([, held]) => held === slot)?.[0];
    }

    /**
     * `terminal` turned out not to be on screen (`tabPresence.ts`): its slot is free for another tab,
     * and it speaks for no session any more. VS Code goes on listing it, and its arguments go on
     * naming the session. The dispose does nothing to one that is gone. It closes one that was only
     * slow, so that there is one tab in the end.
     */
    letGo(terminal: vscode.Terminal): void {
        const slot = this.slots.get(terminal);
        if (slot === undefined) {
            return;
        }
        this.slots.delete(terminal);
        this.vacate(slot);
        discarded.add(terminal);
        this.deps.log.info(`tmux terminals: the tab of slot ${slot} is no longer in this window`);
        try {
            terminal.dispose();
        } catch (err) {
            this.deps.log.trace(`tmux terminal: could not dispose the old tab of slot ${slot}: ${errorText(err)}`);
        }
    }

    /** Bring `slot`'s tab to the front the moment it is recorded. */
    showOnceOpen(slot: number): void {
        this.wantedInFront.add(slot);
    }

    /** Drop every such wish whose tab is not coming: `expected` says which slots still get one.
     * A tab opened much later for another reason must not jump to the front. */
    forgetWishes(expected: (slot: number) => boolean): void {
        for (const slot of this.wantedInFront) {
            if (!expected(slot)) {
                this.wantedInFront.delete(slot);
            }
        }
    }

    private record(terminal: vscode.Terminal, slot: number): void {
        this.slots.set(terminal, slot);
        this.open.add(slot);
        if (this.wantedInFront.delete(slot)) {
            terminal.show();
        }
        this.deps.onPlaced(slot);
    }

    /**
     * VS Code's revive and a reconcile can both restore the same slot, and neither can be made to
     * win the race (a remote terminal revives once the server connection is up, which is exactly
     * when reconcile runs). Whichever came first stays.
     */
    private discard(terminal: vscode.Terminal, slot: number): void {
        // Logged at info, not trace: this only fires for a terminal that arrived *without* going
        // through `provideTerminalProfile` (which only ever hands out a slot not open in this
        // window — so a user's new terminal or split can never collide here). If it ever fires for
        // something else, the user's log has to say so out loud rather than silently swallowing a
        // tab they asked for.
        this.deps.log.info(`tmux terminals: slot ${slot} is already on screen — discarding the duplicate tab`);
        discarded.add(terminal);
        try {
            terminal.dispose();
        } catch (err) {
            // Disposing inside the open event is the awkward moment for it; a failure leaves a
            // mirrored tab, which is survivable, so never let it escape into VS Code's event
            // dispatch.
            discarded.delete(terminal);
            this.deps.log.trace(`tmux terminal: could not discard duplicate on slot ${slot}: ${errorText(err)}`);
        }
    }
}
