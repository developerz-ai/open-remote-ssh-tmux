import { delay } from '../common/delay';
import { DONE_TRYING_MS } from './endSessions';
import type { ClosedTab, SlotMapping } from './slotMapping';
import { UNANSWERED_RETRY_MS, type RemoteSession, type TmuxLog, type WorkspaceSessions } from './workspaceSessions';

// The one place of the terminal layer that decides to end a session of this folder. A session can
// be hours of somebody's work, so there are two grounds and no third:
//
//  - the USER closed its tab ({@link ClosedSessions.killClosedByUser}). Closing a terminal means
//    closing it, exactly as in stock open-remote-ssh; anything less leaves a session running that
//    nothing will ever show again (an early version hid such sessions, reported as "1 lost");
//  - this window created it for a terminal that never came, and tmux itself says that nobody has
//    ever been attached to it ({@link ClosedSessions.killUnusedClaim}). "This window" is also the
//    one it was before a reload: while tmux hung, a claim waits on the host, and it runs when tmux
//    goes on, whoever sent it long gone. The session carries this window's owner tag, and nothing
//    here knows it: no tab, no mapping, no claim still out ({@link ClosedSessions.killOwed}).
//
// "We asked and got no answer" is not on the list. It once was, by accident: a claim that got no
// answer and a tab the user closed shared one state, and a reload over a link that refused its
// first second ended every running terminal. They are kept apart by name here.
//
// Either way the session is named by when it was created, too: a slot, and so a name, is used again,
// and a kill can arrive late.
//
// A session somebody is attached to is never ended. VS Code reports a tab that was detached, or
// dragged to another window, as closed by the user too (`endSessions.ts`); that one is left alone
// for as long as it is in use there.

/** A session being ended by this window, which holds its slot from the close until it is over:
 * whatever has that name meanwhile is the session it started with. */
interface Pursuit {
    readonly kind: 'closed-by-user' | 'unused-claim';
    /** `#{session_created}` of the session to end, once that is known. */
    created: number | undefined;
    /** Between two attempts, or out of them. */
    idle: boolean;
}

export interface ClosedSessionsDeps {
    readonly sessions: WorkspaceSessions;
    readonly mapping: SlotMapping;
    /** `slot` has a tab, or this window holds it for one: a claim that is still out does. */
    readonly isOpen: (slot: number) => boolean;
    /** Save the mapping. Never rejects. */
    readonly save: () => void;
    readonly isDisposed: () => boolean;
    readonly log: TmuxLog;
}

export class ClosedSessions {
    private readonly pursuits = new Map<number, Pursuit>();

    constructor(private readonly deps: ClosedSessionsDeps) {
    }

    /** `slot`'s session is being ended by this window. */
    isEnding(slot: number): boolean {
        return this.pursuits.has(slot);
    }

    /** `slot` is spoken for by a tab that is gone: not free for a new terminal (`new-session -A` on
     * a reused name would race the kill), and not to be restored by a connect. */
    isHeld(slot: number): boolean {
        return this.isEnding(slot) || this.deps.mapping.closedTab(slot) !== undefined;
    }

    /** The user closed `slot`'s tab: end its session, unless the tab turns out to have moved. The
     * command leaves at once: the window may be reloaded the next moment. */
    killClosedByUser(slot: number): void {
        const created = this.deps.sessions.createdAt(slot);
        this.note(slot, { state: 'closed', created });
        void this.pursue(slot, 'closed-by-user', created);
    }

    /** This window claimed `slot` and no terminal will come for it. The claim may not even have
     * landed, and what is there may be something else altogether: only tmux's word decides. */
    killUnusedClaim(slot: number, created?: number): void {
        void this.pursue(slot, 'unused-claim', created);
    }

    /** `slot` has a tab again, or its session is another machine's. Nothing is owed any more. */
    settled(slot: number): void {
        this.pursuits.delete(slot);
        this.note(slot, undefined);
    }

    /**
     * Go through what is owed, against the remote as a connect has just read it: kills that were
     * never confirmed are sent again, claims nobody is waiting for any more are ended, and notes
     * that no longer fit what is there are dropped.
     */
    killOwed(remote: ReadonlyMap<number, RemoteSession>): void {
        const { mapping, isOpen } = this.deps;
        for (const [slot, { kind, created, idle }] of [...this.pursuits]) {
            const session = remote.get(slot);
            const isAnother = session !== undefined && (kind === 'unused-claim'
                ? !isUnusedClaim(session)
                : created !== undefined && created !== session.created);
            if (isAnother) {
                this.settled(slot); // not what is to be ended: restore it like any other
            } else if (idle) {
                void this.pursue(slot, kind, created);
            }
        }
        for (const [slot, session] of remote) {
            if (isUnusedClaim(session) && !isOpen(slot) && !mapping.has(slot) && !this.isHeld(slot)) {
                this.killUnusedClaim(slot, session.created);
            }
        }
        for (const slot of this.deps.mapping.closedSlots()) {
            if (!this.pursuits.has(slot)) {
                this.reviewNote(slot, remote.get(slot));
            }
        }
    }

    dispose(): void {
        this.pursuits.clear();
    }

    /** A note from an earlier window, or about a tab that moved. */
    private reviewNote(slot: number, session: RemoteSession | undefined): void {
        const { mapping, log } = this.deps;
        const { state, created } = mapping.closedTab(slot)!;
        const isTheSame = session?.owner === 'me' && created === session.created;
        if (isTheSame && state === 'closed') {
            log.trace(`tmux terminal: slot ${slot} was closed by the user — killing it again`);
            void this.pursue(slot, 'closed-by-user', created);
        } else if (session?.owner === 'me' && session.attached && (isTheSame || created === undefined)) {
            log.trace(`tmux terminal: slot ${slot} is in use in a tab that is not this window's — left alone`);
        } else {
            // Gone, another machine's, a newer session, or one that nobody shows any more: a tab
            // that moved and was given up there comes back here rather than being lost.
            this.note(slot, undefined);
        }
    }

    /**
     * How a session is followed after its tab closed. `slot` is held all the while.
     *
     *   at once    the command leaves; tabs closed within 50 ms share a second one (`kill`)
     *   to 2 s     the remote tries four times a second, and answers (`endSessions.ts`). VS Code
     *              ends the tab's process 250 ms to 5 s after the close
     *              - `gone`: over
     *              - `spared`: somebody was still attached. The remote goes on trying to 8 s
     *   at ~9 s    a look at the list, and it is over: gone, another machine's, in use in a tab that
     *              moved, or left there since. Nothing is killed so long after the close
     *   no answer  that attempt is over. The next follow after 5, 15, 45 and 60 s
     *   then       nothing more by itself. The note stays, and the next list a connect or its
     *              retry gets answered starts over ({@link killOwed}), in this window or a later one
     *
     * An unused claim gets one try per attempt, and needs no note: its session says it all.
     */
    private async pursue(slot: number, kind: Pursuit['kind'], created: number | undefined): Promise<void> {
        const pursuit: Pursuit = { kind, created, idle: false };
        this.pursuits.set(slot, pursuit);
        for (const pause of [...UNANSWERED_RETRY_MS, undefined]) {
            const outcome = await (kind === 'closed-by-user' ? this.killOnceUnused(slot, pursuit) : this.killIfNeverAttached(slot, pursuit));
            if (!this.isCurrent(slot, pursuit)) {
                return; // its tab is back, it was closed once more, or the layer is off
            }
            if (outcome !== 'unconfirmed') {
                this.pursuits.delete(slot);
                this.note(slot, outcome === 'moved' ? { state: 'moved', created: pursuit.created } : undefined);
                return;
            }
            pursuit.idle = true;
            if (pause === undefined || this.deps.isDisposed()) {
                return;
            }
            await delay(pause);
            if (!this.isCurrent(slot, pursuit)) {
                return;
            }
            pursuit.idle = false;
        }
    }

    /** One attempt to end the session of a tab the user closed (the first three steps of
     * {@link pursue}). */
    private async killOnceUnused(slot: number, pursuit: Pursuit): Promise<'settled' | 'moved' | 'unconfirmed'> {
        const { sessions, log } = this.deps;
        if (pursuit.created === undefined) {
            const remote = await sessions.read();
            const session = remote?.find(candidate => candidate.slot === slot);
            if (remote === undefined || !this.isCurrent(slot, pursuit)) {
                return 'unconfirmed'; // or its tab came back meanwhile: nothing to note, nothing to kill
            }
            if (session?.owner !== 'me') {
                return 'settled';
            }
            // No other session of ours can have the name: this window holds the slot.
            pursuit.created = session.created;
            this.note(slot, { state: 'closed', created: session.created });
        }
        const verdict = await sessions.kill({ name: sessions.nameOf(slot), created: pursuit.created, owner: sessions.clientId });
        if (verdict !== 'spared') {
            return verdict === 'gone' ? 'settled' : 'unconfirmed';
        }
        await delay(DONE_TRYING_MS);
        const remote = this.isCurrent(slot, pursuit) ? await sessions.read() : undefined;
        const session = remote?.find(candidate => candidate.slot === slot);
        if (session?.owner === 'other') {
            log.trace(`tmux terminal: ${session.name} is in use on another machine now — not killing it`);
        } else if (remote === undefined || (session?.attached && session.created === pursuit.created)) {
            log.trace(`tmux terminal: slot ${slot} is still in use — its tab was detached or moved, session kept`);
            return 'moved';
        }
        // Nobody on it now: its client stayed longer than VS Code gives the process of a tab that was
        // closed, and left for another reason. That is no close, so the next connect shows it again.
        return 'settled';
    }

    /** `spared` settles it too: that is not what this window created, or somebody has used it. */
    private async killIfNeverAttached(slot: number, { created }: Pursuit): Promise<'settled' | 'unconfirmed'> {
        this.deps.log.trace(`tmux terminal: slot ${slot} was claimed for a terminal that did not come — killing it if nobody used it`);
        return await this.deps.sessions.killUnused(slot, created) === 'unconfirmed' ? 'unconfirmed' : 'settled';
    }

    private isCurrent(slot: number, pursuit: Pursuit): boolean {
        return this.pursuits.get(slot) === pursuit;
    }

    private note(slot: number, tab: ClosedTab | undefined): void {
        if (this.deps.mapping.noteClosed(slot, tab)) {
            this.deps.save();
        }
    }
}

/** The session is one this window created and nobody has used, on tmux's word. */
export function isUnusedClaim(session: RemoteSession | undefined): boolean {
    return session?.owner === 'me' && session.neverAttached;
}
