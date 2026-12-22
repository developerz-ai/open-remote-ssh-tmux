import { isUnusedClaim, type ClosedSessions } from './closedSessions';
import type { SlotMapping } from './slotMapping';
import type { RestoreQueue } from './restoreQueue';
import type { WindowTabs } from './windowTabs';
import type { TmuxLog, WorkspaceSessions } from './workspaceSessions';

/** How many slots one new terminal tries while other machines keep claiming them first. A
 * bound, not a tuning knob: two machines racing settle on the second try. */
const MAX_CLAIM_ATTEMPTS = 8;

/** How often one new terminal claims without learning what came of it, before it is a plain shell. */
const MAX_LOST_CLAIMS = 2;

export interface SlotClaimDeps {
    readonly sessions: WorkspaceSessions;
    readonly tabs: WindowTabs;
    readonly mapping: SlotMapping;
    readonly queue: RestoreQueue;
    readonly closed: ClosedSessions;
    readonly isDisposed: () => boolean;
    readonly log: TmuxLog;
}

/**
 * Takes the lowest free slot for a new terminal, by creating its session on the remote. That is
 * what keeps two machines apart (see `buildClaimSessionCommand`): tmux refuses a name that
 * exists. No list is read first — it could not say more than the refusal does, and it doubled the
 * wait for every new terminal. It is read after a refusal, to go straight past the slots in use.
 */
export class SlotClaim {
    constructor(private readonly deps: SlotClaimDeps) {
    }

    /**
     * The slot, occupied and with a session behind it, or `undefined` when none could be had
     * (then nothing is held, and no session is left behind).
     *
     * The slot is held in the SAME synchronous step that chooses it. Recording it after an await
     * let two profile requests at once (VS Code reviving several terminals) both find 0 free and
     * both take it: two terminals on one tmux session.
     */
    async take(historyLimit: number | undefined): Promise<number | undefined> {
        const { sessions, tabs, closed, isDisposed, log } = this.deps;
        // The remote just missed a deadline (typically in the reconcile the caller waited for,
        // bug D): asking again would only spend another before the same plain shell.
        if (sessions.hung) {
            return undefined;
        }
        const refused = new Set<number>();
        let lost = 0;
        for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
            const slot = this.lowestFree(refused);
            tabs.occupy(slot);
            const outcome = await sessions.claim(slot, historyLimit);
            if (outcome === 'claimed' && !isDisposed()) {
                closed.settled(slot);
                return slot;
            }
            const remote = sessions.hung || isDisposed() ? undefined : await sessions.read();
            const found = remote?.find(session => session.slot === slot);
            // Created after all, by this claim or by an earlier one nobody waits for any more.
            if (isUnusedClaim(found) && !isDisposed()) {
                closed.settled(slot);
                return slot;
            }
            tabs.vacate(slot);
            if (isDisposed()) {
                if (outcome === 'claimed') {
                    closed.killUnusedClaim(slot); // switched off meanwhile: no terminal is coming
                }
                return undefined;
            }
            // Not to be had by just using the slot, however free the list shows it: another machine
            // can claim it the next moment, and the terminal would join it there.
            const isLost = outcome === 'unknown' && found === undefined;
            if (isLost && (remote === undefined || ++lost === MAX_LOST_CLAIMS)) {
                closed.killUnusedClaim(slot); // if it was created after all
                return undefined;
            }
            if (remote === undefined) {
                return undefined;
            }
            if (!isLost) {
                log.trace(`tmux terminal: slot ${slot} claimed by another machine first — trying the next`);
                refused.add(slot);
            }
        }
        log.trace(`tmux terminal: ${refused.size} slots claimed elsewhere first — giving up for this terminal`);
        return undefined;
    }

    private lowestFree(refused: ReadonlySet<number>): number {
        let slot = 0;
        while (refused.has(slot) || !this.isFree(slot)) {
            slot++;
        }
        return slot;
    }

    /**
     * Whether a new terminal may take `slot`, as far as this window knows; the claim itself then
     * settles it with the other machines. Not free:
     *  - it has a tab here;
     *  - this window has a session on record for it, seen or not: a list that got no answer says
     *    nothing about it, and claiming it anyway once cost a running session;
     *  - it is reserved for the restore that is being planned;
     *  - its tab is gone but its session is not settled yet (`closedSessions.ts`);
     *  - the remote showed a session on it.
     */
    private isFree(slot: number): boolean {
        const { sessions, tabs, mapping, queue, closed } = this.deps;
        return !tabs.isOpen(slot)
            && !mapping.has(slot)
            && !queue.isReserved(slot)
            && !closed.isHeld(slot)
            && !sessions.isOccupied(slot);
    }
}
