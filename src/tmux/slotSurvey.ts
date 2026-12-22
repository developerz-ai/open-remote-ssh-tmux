import type { SlotMapping } from './slotMapping';
import { decideSlotAction, type HandOffPolicy, type SlotDecision, type SlotInput } from './slotState';
import type { WindowTabs } from './windowTabs';
import type { RemoteSession, WorkspaceSessions } from './workspaceSessions';

/** This workspace's sessions as read from the remote, and what is known about their clients. */
export interface Survey {
    readonly sessions: ReadonlyMap<number, RemoteSession>;
    /** Slots whose foreign clients are all abandoned (`isClientStale`). */
    readonly stale: ReadonlySet<number>;
}

/**
 * Puts the three sources of a slot decision together: the remote's view, this window's tabs and
 * mapping, and the hand-off policy. The rules themselves are `slotState.ts`; everything that
 * attaches a session asks through here, so all of it follows the same ones.
 */
export class SlotSurveyor {
    constructor(
        private readonly sessions: WorkspaceSessions,
        private readonly tabs: WindowTabs,
        private readonly mapping: SlotMapping,
        /** Not readonly: `remote.SSH.tmux.handOff` applies at runtime. */
        public handOff: HandOffPolicy,
    ) {
    }

    /** What the decision about `slot` is made from. */
    input(slot: number, session: RemoteSession | undefined, stale: ReadonlySet<number>): SlotInput {
        return {
            slot,
            mapped: this.mapping.has(slot),
            openHere: this.tabs.isOpen(slot),
            remote: session && { attached: session.attached, windows: session.windows, owner: session.owner, stale: stale.has(slot) },
            handOff: this.handOff,
        };
    }

    /**
     * Read the remote again; `undefined` when it does not answer (or missed a deadline so recently
     * that asking would only cost another). `withClients` also asks which
     * foreign clients are abandoned, one more round-trip when there are any. A slot whose tab
     * closed while this was out is left out: the answer predates the close.
     */
    async read(withClients: boolean): Promise<Survey | undefined> {
        const mark = this.tabs.mark();
        const listed = this.sessions.hung ? undefined : await this.sessions.read();
        if (listed === undefined) {
            return undefined;
        }
        const stale = withClients ? await this.staleSlots(listed.filter(session => !this.tabs.isOnScreen(session.slot))) : new Set<number>();
        const current = listed.filter(session => !this.tabs.closedSince(session.slot, mark));
        return { sessions: new Map(current.map(session => [session.slot, session])), stale };
    }

    /** Which of `sessions` are held by abandoned clients. Asked only under the one policy that
     * uses the answer: `ask` offers an idle session like a live one, `never` leaves both. */
    staleSlots(sessions: readonly RemoteSession[]): Promise<ReadonlySet<number>> {
        return this.handOff === 'auto' ? this.sessions.abandoned(sessions) : Promise.resolve(new Set());
    }

    /** What the rules say about attaching `session` now, for a caller that holds its slot. */
    decide(session: RemoteSession, survey: Survey): SlotDecision {
        return decideSlotAction({ ...this.input(session.slot, session, survey.stale), openHere: false });
    }
}
