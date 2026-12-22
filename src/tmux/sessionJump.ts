import type * as vscode from 'vscode';
import { errorText } from '../common/errorText';
import type { ClosedSessions } from './closedSessions';
import type { LegacyAdoption } from './legacyAdoption';
import type { ProcessMatcher } from './processMatcher';
import type { RestoreQueue } from './restoreQueue';
import type { SlotMapping } from './slotMapping';
import type { SlotSurveyor } from './slotSurvey';
import { bringToFront, type ActiveTab } from './tabPresence';
import type { TakeOverOffers } from './takeOverOffers';
import type { WindowTabs } from './windowTabs';
import type { TmuxLog, WorkspaceSessions } from './workspaceSessions';

/**
 * What going to one session did:
 *  - `shown` — its tab was open in this window and is now in front;
 *  - `opened` — its tab is on its way (attached just now, or about to be restored) and comes to
 *    the front the moment it exists;
 *  - `declined` — it is live on another machine and the user, asked, did not take it over;
 *  - `busy-elsewhere` — it is live on another machine and nothing was asked
 *    (`remote.SSH.tmux.handOff` is `never`, or another window is only just opening it);
 *  - `gone` — it no longer exists;
 *  - `other-folder` — it does not belong to this window's folder;
 *  - `unreachable` — the remote could not be asked, or persistent terminals were switched off.
 */
export type GoToResult = 'shown' | 'opened' | 'declined' | 'busy-elsewhere' | 'gone' | 'other-folder' | 'unreachable';

export interface SessionJumpDeps {
    readonly sessions: WorkspaceSessions;
    readonly tabs: WindowTabs;
    readonly matcher: ProcessMatcher;
    readonly mapping: SlotMapping;
    readonly closed: ClosedSessions;
    readonly legacy: LegacyAdoption;
    readonly surveyor: SlotSurveyor;
    readonly queue: RestoreQueue;
    readonly offers: TakeOverOffers;
    readonly activeTab: ActiveTab | undefined;
    /** Settles when the restore plan is made. */
    readonly planned: () => Promise<void>;
    /** Open a terminal on `slot` unless it has one. */
    readonly open: (slot: number, takeOver: boolean) => void;
    readonly isDisposed: () => boolean;
    readonly log: TmuxLog;
}

/**
 * Brings one session the user picked to the front. It attaches by the same rules as a reconcile —
 * never a second client on a session, never a live terminal of another machine without consent —
 * and a pick is asked about even when the same question was declined before: only the automatic
 * offer is meant to stay quiet. A tab that is still on its way is shown when it is recorded.
 *
 * A tab can be missing although VS Code lists it: it was dragged to another window
 * (`tabPresence.ts`). This is the one way back to such a terminal, so a tab that does not come to
 * the front is replaced by a new one. The old one is let go of only then: until there is something
 * to replace it, and if the look was wrong, it stays the session's tab.
 */
export class SessionJump {
    constructor(private readonly deps: SessionJumpDeps) {
    }

    /** Never rejects. */
    async goTo(session: string): Promise<GoToResult> {
        const { tabs, matcher, activeTab, planned, isDisposed, log } = this.deps;
        try {
            // Until the plan is made, a slot about to be restored looks like one nobody wants, and a
            // session under an older name like another folder's.
            await planned().catch(() => undefined);
            const slot = isDisposed() ? 'unreachable' : await this.slotOf(session);
            if (typeof slot === 'string') {
                return slot;
            }
            const listed = isDisposed() ? undefined : tabs.terminalOf(slot);
            if (listed !== undefined && await bringToFront(listed, activeTab)) {
                return 'shown';
            }
            const ready = isDisposed() ? 'unreachable' : this.comingUp(slot, listed);
            if (ready !== undefined) {
                return ready;
            }
            await matcher.scan(true); // it may be on screen in a tab revived without its arguments
            return await this.attach(slot, listed);
        } catch (err) {
            log.trace(`tmux terminals: could not go to ${session}: ${errorText(err)}`);
            return 'unreachable';
        }
    }

    /** The slot of `session`, or why it has none. One the plan has left under its older name was in
     * use on another machine, or the remote did not answer: it is looked at again now. */
    private async slotOf(session: string): Promise<number | GoToResult> {
        const { sessions, tabs, legacy } = this.deps;
        const slot = tabs.slotOf(session);
        if (slot !== undefined || !legacy.isOlderName(session)) {
            return slot ?? 'other-folder';
        }
        const listed = await sessions.list();
        await legacy.adopt(listed);
        if (listed === undefined || sessions.silent) {
            return 'unreachable';
        }
        return tabs.slotOf(session) ?? (listed.some(({ name }) => name === session) ? 'busy-elsewhere' : 'gone');
    }

    /** Show `slot`'s tab, now or as soon as it exists; `undefined` when none is coming. `missing`:
     * the terminal that is listed for it and is not there. */
    private comingUp(slot: number, missing: vscode.Terminal | undefined): 'shown' | 'opened' | undefined {
        const { tabs, queue } = this.deps;
        const terminal = tabs.terminalOf(slot);
        if (terminal !== undefined) {
            if (terminal === missing) {
                return undefined;
            }
            terminal.show();
            return 'shown';
        }
        if (tabs.isOpen(slot) || queue.has(slot)) {
            tabs.showOnceOpen(slot);
            return 'opened';
        }
        return undefined;
    }

    /** Read the remote and attach `slot` if the rules allow. `consentedTo`: the user just agreed to
     * take the session created then from the machine it is live on. The remote is read again after
     * that answer, and a new session on the slot is asked about anew. */
    private async attach(slot: number, missing: vscode.Terminal | undefined, consentedTo?: number): Promise<GoToResult> {
        const { tabs, mapping, closed, surveyor, offers, open, isDisposed } = this.deps;
        const survey = await surveyor.read(true);
        if (isDisposed()) {
            return 'unreachable';
        }
        const ready = this.comingUp(slot, missing); // a reconcile or a revive got there meanwhile
        if (ready !== undefined) {
            return ready;
        }
        if (survey === undefined) {
            return 'unreachable';
        }
        const session = survey.sessions.get(slot);
        if (session === undefined || closed.isEnding(slot)) {
            if (missing !== undefined && tabs.terminalOf(slot) === missing) {
                tabs.letGo(missing); // no close is going to free the slot
                mapping.delete(slot);
                await this.saveMapping();
            }
            return 'gone';
        }
        if (session.beingOpened) {
            return 'busy-elsewhere';
        }
        const { action } = surveyor.decide(session, survey);
        if (action === 'offer' && consentedTo !== session.created) {
            if (!await offers.ask([slot])) {
                return 'declined';
            }
            return this.attach(slot, missing, session.created);
        }
        if (action === 'skip') {
            return 'busy-elsewhere';
        }
        if (missing !== undefined) {
            tabs.letGo(missing);
        }
        mapping.set(slot);
        tabs.showOnceOpen(slot);
        open(slot, action !== 'restore' && action !== 'adopt');
        await this.saveMapping();
        // Its tab can be here already; one that could not be created left the slot free again.
        return tabs.isOpen(slot) ? 'opened' : 'unreachable';
    }

    private saveMapping(): Promise<void> {
        return this.deps.mapping.save().catch(err => this.deps.log.trace(`tmux terminal: mapping not saved: ${errorText(err)}`));
    }
}
