import { delay } from '../common/delay';
import { errorText } from '../common/errorText';
import type { ClosedSessions } from './closedSessions';
import type { LegacyAdoption } from './legacyAdoption';
import type { ProcessMatcher } from './processMatcher';
import type { PendingRestore, RestoreQueue } from './restoreQueue';
import { awaitRevive, type ReviveWaits } from './reviveWait';
import type { SlotMapping } from './slotMapping';
import { decideSlotAction, describeSlot, type SlotAction } from './slotState';
import type { SlotSurveyor } from './slotSurvey';
import type { WindowTabs } from './windowTabs';
import { CLAIM_SETTLE_SECONDS, UNANSWERED_RETRY_MS, type TmuxLog, type WorkspaceSessions } from './workspaceSessions';

// What happens on a connect: which of this workspace's sessions want a tab in this window, and
// who opens it. A pass plans (reads the remote, decides every slot with `slotState.ts`), queues
// the sessions that want a terminal (`restoreQueue.ts`), leaves the queue to VS Code's revive for
// as long as `reviveWait.ts` says, and opens the rest itself.

/** How long the looks at the window during a revive wait ask the remote nothing after it failed to
 * answer: there are four a second. */
const LOOK_PAUSE_MS = 2000;

export interface SessionReconcilerDeps {
    readonly sessions: WorkspaceSessions;
    readonly tabs: WindowTabs;
    readonly matcher: ProcessMatcher;
    readonly mapping: SlotMapping;
    readonly closed: ClosedSessions;
    readonly legacy: LegacyAdoption;
    readonly surveyor: SlotSurveyor;
    readonly queue: RestoreQueue;
    readonly waits: ReviveWaits;
    /** These slots are live on another machine: offer to take them over. */
    readonly offer: (slots: readonly number[]) => void;
    /** This session's tag names another owner: correct that if its client is `slot`'s tab here. */
    readonly ownTab: (slot: number, session: string) => void;
    /** Open a terminal on `slot` unless it has one. */
    readonly open: (slot: number, takeOver: boolean) => void;
    readonly log: TmuxLog;
}

export class SessionReconciler {
    private readonly deps: SessionReconcilerDeps;
    /** Slots another window is opening a terminal on right now ({@link adoptSettled}). */
    private readonly beingOpened = new Set<number>();
    /** Backing store for {@link planned}. */
    private planning: Promise<void> = Promise.resolve();
    private reading = false;
    /** The pass currently running (plan → revive wait → drain), if any. Passes never overlap —
     * see {@link reconcile}. Never rejects. */
    private inFlight: Promise<void> | undefined;
    /** The one pass queued behind {@link inFlight}; every request arriving meanwhile joins it
     * rather than queueing another. */
    private followUp: Promise<void> | undefined;
    /** Some answer the last pass needed never came. Without another pass, a window whose first list
     * missed its deadline showed no terminals until the link happened to drop and come back. */
    private unanswered = false;
    private retries = 0;
    private retry: ReturnType<typeof setTimeout> | undefined;
    private disposed = false;

    constructor(deps: SessionReconcilerDeps) {
        this.deps = deps;
    }

    /** Stop opening terminals. A pass still holding its queue open ends at its next tick and
     * opens nothing; sessions are left exactly as they are on the remote. */
    dispose(): void {
        this.disposed = true;
        clearTimeout(this.retry);
        this.retry = undefined;
    }

    /** Resolves once the restore *decision* is made — the queue is final and can be consumed.
     * Deliberately NOT the whole pass, which also waits out the revive window: a revive call
     * arriving in that window is precisely what the queue exists to serve, so blocking it until
     * the window closed would deadlock the two against each other. */
    get planned(): Promise<void> {
        return this.planning;
    }

    /** The remote is being read for a plan: a tab that closes now is left out of it. */
    get isPlanning(): boolean {
        return this.reading;
    }

    /** Something could not be decided because the remote did not answer: reconcile again later. */
    noteUnanswered(): void {
        this.unanswered = true;
        if (this.inFlight === undefined) {
            this.scheduleRetry(false);
        }
    }

    /**
     * Run one pass. `waitForRevive` is false for a reconnect: the link dropped and came back on
     * the same window with the same tabs, so VS Code has nothing to revive and never asks for a
     * profile. Holding the queue open there would only leave a trap — the user's next "New
     * Terminal" would silently become a re-attach instead of the new session they asked for.
     */
    reconcile(waitForRevive: boolean): Promise<void> {
        if (this.inFlight === undefined) {
            return this.startPass(waitForRevive);
        }
        // A pass is already running — typically a reconnect landing inside the ~12 s revive
        // window. Two passes at once is the 1.0.8/1.0.9 duplicate bug class: the second
        // plan() emptied the first's restore queue (so the revive found nothing and minted a
        // new session), and the first pass's cleanup cleared the reservations the second had
        // just made. So passes run strictly one after another, the current one's revive
        // window is left to finish, and a storm of reconnects coalesces into ONE follow-up.
        this.followUp ??= this.inFlight.then(() => {
            this.followUp = undefined;
            return this.startPass(waitForRevive);
        });
        return this.followUp;
    }

    private startPass(waitForRevive: boolean): Promise<void> {
        if (this.disposed) {
            return Promise.resolve();
        }
        clearTimeout(this.retry);
        this.retry = undefined;
        this.unanswered = false;
        const { queue, tabs, waits } = this.deps;
        // A zero grace is a window that waits for nothing.
        const wait = waitForRevive && waits.graceMs > 0;
        // Publish the gate *before* the first `await` (assignment is synchronous, so
        // `wireLayer.ts` calling `initialize()` ahead of registering the provider arms the
        // gate before any `provideTerminalProfile`).
        this.reading = true;
        this.planning = this.plan().finally(() => { this.reading = false; });
        // Then hold the queue open for VS Code's revive and open whatever it did not claim.
        // `finally` so a failed pass never wedges the connect-time slot reservations on.
        const pass = this.planning
            // Without a wait, still one tick: a profile request that was waiting for this plan is
            // answered from the queue before the drain empties it.
            .then(() => wait ? this.leaveToRevive() : delay(0))
            .then(() => this.drain(wait))
            .then(() => this.adoptSettled())
            .finally(() => {
                queue.release();
                tabs.forgetWishes(slot => tabs.isOpen(slot));
                this.inFlight = undefined;
                this.scheduleRetry(waitForRevive);
            });
        // A failed pass must not wedge the follow-up queued behind it.
        this.inFlight = pass.catch(() => undefined);
        return pass;
    }

    /** After a pass that is missing answers, run another one later — unless one is queued already. */
    private scheduleRetry(waitForRevive: boolean): void {
        if (!this.unanswered) {
            this.retries = 0;
            return;
        }
        const wait = UNANSWERED_RETRY_MS[this.retries];
        if (this.disposed || this.followUp !== undefined || this.retry !== undefined || wait === undefined) {
            return;
        }
        this.retries++;
        this.retry = setTimeout(() => {
            this.retry = undefined;
            // Still a window start as far as VS Code is concerned, if the unanswered pass was one:
            // its revive may be just as late, and must find the queue open.
            this.reconcile(waitForRevive).catch(err => this.deps.log.trace(`tmux reconcile: retry failed: ${errorText(err)}`));
        }, wait);
    }

    private leaveToRevive(): Promise<void> {
        const { sessions, matcher, queue, tabs, waits, log } = this.deps;
        return awaitRevive(waits, {
            outstanding: () => queue.outstanding().length,
            revivable: () => queue.outstanding().some(entry => entry.revivable),
            look: () => {
                tabs.absorbWindow();
                return sessions.failedWithin(LOOK_PAUSE_MS) ? Promise.resolve() : matcher.scan(true);
            },
            isDisposed: () => this.disposed,
            log,
        });
    }

    private async plan(): Promise<void> {
        const { sessions, tabs, matcher, mapping, legacy, surveyor, queue, log } = this.deps;
        // A reconnect re-plans from scratch; entries left over from the previous pass would
        // hand out slots that have since been opened.
        queue.clear();
        this.beingOpened.clear();
        let mark = tabs.mark();
        // ONE list serves legacy adoption and every decision below; it is read again only when
        // adoption renamed something. Each list used to be its own round-trip, and against a
        // hung remote each cost a full deadline (bug D).
        let listed = await sessions.list();
        if (!this.disposed && await legacy.adopt(listed)) {
            mark = tabs.mark();
            listed = await sessions.list();
        }
        if (this.disposed) {
            return;
        }
        const plannedAt = Date.now();
        this.unanswered = listed === undefined;
        tabs.absorbWindow();
        // A terminal VS Code revived without its arguments, already attached by now: without
        // this its slot reads as held by our own stale client and is queued with `-D`, which
        // would evict it the moment a profile request is served that entry. No round-trip
        // unless such a terminal is in the window and the list above got an answer.
        await matcher.scan(true);
        // Could not list → act as if nothing is there: nothing is adopted, and every mapped
        // slot is still settled by the has-session probe below, which never prunes on doubt.
        const remote = listed === undefined ? [] : sessions.absorb(listed);
        const bySlot = new Map(remote.map(session => [session.slot, session]));
        const stale = await surveyor.staleSlots(remote.filter(session => !tabs.isOpen(session.slot)));
        if (this.disposed) {
            return;
        }
        remote.filter(session => session.attached && session.owner !== 'me')
            .forEach(session => this.deps.ownTab(session.slot, session.name));
        if (listed !== undefined) {
            this.deps.closed.killOwed(bySlot);
        }
        // Every slot with any evidence behind it: ours (mapped) or the remote's (a
        // session of this workspace we haven't mapped — the adoption candidates).
        const slots = [...new Set([...mapping.slots(), ...bySlot.keys()])].sort((a, b) => a - b);
        log.trace(`tmux reconcile: ${slots.length} slot(s) to resolve, ${remote.length} session(s) on remote`);

        let pruned = 0;
        const decisions: Array<{ slot: number; action: SlotAction }> = [];
        for (const slot of slots) {
            const session = bySlot.get(slot);
            if (this.deps.closed.isHeld(slot)) {
                // The list can still show it, detached and unmapped: an "orphan" that adoption would
                // re-open, bringing the closed tab back (empty, if `-A` lands after the kill).
                log.trace(`tmux reconcile: slot ${slot} belongs to a tab that is gone — skipped`);
                continue;
            }
            if (tabs.closedSince(slot, mark)) {
                log.trace(`tmux reconcile: slot ${slot} closed while the remote was read — left to that close`);
                continue;
            }
            const state = surveyor.input(slot, session, stale);
            // Log the observed inputs alongside the verdict — the line this replaced
            // ("slot N attached elsewhere") printed only a conclusion, which made a real
            // field bug indistinguishable from correct no-steal behaviour in user logs.
            log.trace(`tmux ${describeSlot(state)}`);
            const { action, forget } = decideSlotAction(state);
            if (forget && mapping.delete(slot)) {
                pruned++; // handed away to another machine: our entry is history, not a claim
            }
            if (session?.beingOpened && action !== 'skip') {
                log.trace(`tmux reconcile: slot ${slot} was created moments ago by another window — giving it time to attach`);
                this.beingOpened.add(slot);
                continue;
            }
            decisions.push({ slot, action });
        }

        const restores: PendingRestore[] = [];
        const confirmed = await this.confirmUnlisted(decisions.filter(({ slot, action }) => action === 'restore' && !bySlot.has(slot)));
        if (this.disposed) {
            return;
        }
        const counts = { restored: 0, reclaimed: 0, adopted: 0, handedOff: 0 };
        for (const { slot, action } of decisions) {
            if (tabs.isOpen(slot) || tabs.closedSince(slot, mark)) {
                continue; // came on screen (and possibly closed again) while the remote was asked
            }
            switch (action) {
                case 'restore':
                    if (!bySlot.has(slot) && confirmed.get(slot) !== true) {
                        pruned += confirmed.get(slot) === false ? 1 : 0;
                        break;
                    }
                    // Ours, so this client's VS Code may well have a persisted terminal for
                    // it — worth waiting on.
                    restores.push({ slot, takeOver: false, foreign: false, revivable: true });
                    counts.restored++;
                    break;
                case 'restore-takeover':
                    mapping.set(slot); // our own tag, even on a session the mapping had lost
                    restores.push({ slot, takeOver: true, foreign: false, revivable: true });
                    counts.reclaimed++;
                    break;
                case 'adopt':
                    mapping.set(slot);
                    // Another machine's session: nothing local ever persisted a terminal for
                    // it, so there is no revive to wait for (hand-off must stay immediate).
                    restores.push({ slot, takeOver: false, foreign: false, revivable: false });
                    counts.adopted++;
                    break;
                case 'handoff-takeover':
                    // Another machine's client, idle past the threshold: the window it belongs
                    // to is gone (closed lid, killed VS Code) but its pty lives on for VS Code's
                    // 3 h grace. Taking it over is the hand-off that window could not do itself.
                    mapping.set(slot);
                    // Revivable even when it was never ours (bug C): both machines share one
                    // vscode-server, which keeps the workspace's terminal layout. The window
                    // that went away left its terminal in it, pty still running, and VS Code
                    // relaunches that terminal here by asking this provider for a profile —
                    // 1.7 s after the take-over in EDH row 23. Opened directly first, the
                    // relaunch found the queue empty and minted a second session. Waiting
                    // costs only the backstop when no relaunch comes (a different server).
                    restores.push({ slot, takeOver: true, foreign: true, revivable: true });
                    counts.handedOff++;
                    break;
                case 'offer':
                case 'skip':
                    break;
            }
        }
        queue.fill(restores, plannedAt);

        // A storage failure must not abort the reconcile: the queue above still has to be
        // served, and the sessions are re-found by adoption on the next connect anyway.
        await mapping.save().catch(err => log.trace(`tmux reconcile: mapping not saved: ${errorText(err)}`));
        if (this.disposed) {
            return;
        }
        if (restores.length > 0 || pruned > 0) {
            // Invisible UX: nothing louder than one line, even on adoption/reclaim. Worded as
            // a *plan*, because that is what it now is — these sessions are queued, and who
            // actually opens their terminal (VS Code's revive, or the drain) is decided over
            // the next couple of seconds and logged separately. The old wording claimed
            // "N re-attached" before anything had been attached at all.
            log.info(
                `tmux terminals: ${counts.restored} to re-attach, ${counts.reclaimed} to reclaim, `
                + `${counts.adopted} to adopt, ${counts.handedOff} to take over from an idle machine, `
                + `${pruned} pruned`
            );
        }
        this.deps.offer(decisions.filter(({ action }) => action === 'offer').map(({ slot }) => slot));
    }

    /**
     * Ask by name about mapped slots the list does not show, before anything is made of that: the
     * list is one snapshot, and only `has-session`'s own "can't find" licenses dropping a mapping
     * (which it does here). All in ONE round-trip, and usually there is none to ask about, so a
     * reload costs a single one. Resolves slot → exists; a slot that could not be asked about is
     * missing from it. That one keeps its mapping (a later pass settles it) but is not to be
     * opened: `-A` on a session we could not confirm would quietly create an empty new one.
     */
    private async confirmUnlisted(unlisted: ReadonlyArray<{ slot: number }>): Promise<Map<number, boolean>> {
        const { sessions, mapping, log } = this.deps;
        const verdicts = await sessions.verdicts(unlisted.map(({ slot }) => mapping.get(slot)!));
        const exists = new Map<number, boolean>();
        unlisted.forEach(({ slot }, index) => {
            const verdict = verdicts[index];
            if (verdict === 'present') {
                exists.set(slot, true);
            } else if (verdict === 'absent') {
                exists.set(slot, false);
                mapping.delete(slot);
            } else {
                log.trace(`tmux reconcile: slot ${slot} kept unconfirmed (${verdict})`);
                this.unanswered = true;
            }
        });
        return exists;
    }

    /**
     * Open terminals for whatever VS Code's revive did not claim once the window closes.
     * This is the path for a machine with nothing to revive (a hand-off: PC closed, laptop
     * takes over), for a VS Code that persisted fewer terminals than there are sessions, and
     * for a reconnect — none of which produce revive calls.
     */
    private async drain(waited: boolean): Promise<void> {
        const { queue, matcher, mapping, log, open } = this.deps;
        if (waited && queue.outstanding().length > 0) {
            await matcher.scan(true);
        }
        const attach = this.disposed ? [] : await queue.takeAll(waited);
        if (this.disposed) {
            return;
        }
        attach.forEach(({ slot, takeOver }) => open(slot, takeOver));
        if (attach.length > 0) {
            log.trace(`tmux terminals: opened ${attach.length} session(s) VS Code did not restore`);
        }
        mapping.save().catch(err => log.trace(`tmux terminal: drain persist failed: ${errorText(err)}`));
    }

    /**
     * Adopt the sessions that were being opened by another window when the plan read them
     * (`RemoteSession.beingOpened`) and are still there with nobody attached: the window that
     * created them went away before its terminal arrived. A slot number says nothing about which
     * session that is: one that is being opened now is a newer one, and gets the same time.
     */
    private async adoptSettled(): Promise<void> {
        const { sessions, tabs, mapping, closed, log, open } = this.deps;
        while (this.beingOpened.size > 0 && !this.disposed) {
            await delay(CLAIM_SETTLE_SECONDS * 1000);
            const remote = this.disposed ? undefined : await sessions.read();
            if (remote === undefined || this.disposed) {
                this.unanswered = true; // another pass looks again
                return;
            }
            closed.killOwed(new Map(remote.map(session => [session.slot, session])));
            const waiting = remote.filter(({ slot }) => this.beingOpened.has(slot) && !tabs.isOpen(slot) && !closed.isHeld(slot));
            this.beingOpened.clear();
            for (const { slot, attached, beingOpened } of waiting) {
                if (beingOpened) {
                    this.beingOpened.add(slot);
                } else if (!attached) {
                    mapping.set(slot);
                    open(slot, false);
                }
            }
            await mapping.save().catch(err => log.trace(`tmux reconcile: mapping not saved: ${errorText(err)}`));
        }
    }
}
