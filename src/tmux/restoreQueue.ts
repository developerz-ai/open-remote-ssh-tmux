import type { SlotMapping } from './slotMapping';
import type { Survey, SlotSurveyor } from './slotSurvey';
import type { WindowTabs } from './windowTabs';
import type { TmuxLog } from './workspaceSessions';

/**
 * How old the plan behind a queued session may be when a profile request is answered from it.
 * The queue can be ten seconds old by then, and in that time another machine may have attached
 * the session, or its idle user come back. Past this age the remote is read again first, once
 * for a whole burst of requests.
 */
const PLAN_FRESH_MS = 2000;

/** A session waiting for a terminal. */
export interface PendingRestore {
    readonly slot: number;
    /** Attach with tmux `-D`: a client is on it that the plan licensed evicting. */
    readonly takeOver: boolean;
    /** That client was another machine's. */
    readonly foreign: boolean;
    /** VS Code may have a persisted terminal behind it, so it is worth waiting for a revive. A
     * session adopted from another machine has none, and waiting would just delay a hand-off for
     * the whole deadline. */
    readonly revivable: boolean;
}

/** How to attach a queued session: `takeOver` evicts the client on it. */
export interface Attach {
    readonly slot: number;
    readonly takeOver: boolean;
}

export interface RestoreQueueDeps {
    readonly tabs: WindowTabs;
    readonly mapping: SlotMapping;
    readonly surveyor: SlotSurveyor;
    /** A queued session turned out to be live on another machine. */
    readonly onHeldElsewhere: (slot: number) => void;
    /** A decision had to be put off because the remote did not answer. */
    readonly onUnanswered: () => void;
    readonly log: TmuxLog;
}

/**
 * Sessions that want a terminal, in slot order, waiting to be claimed — by VS Code's revive
 * asking for a profile, or failing that by the reconcile's drain. See `REVIVE_GRACE_MS` for why
 * restore hands these out instead of creating the terminals itself.
 */
export class RestoreQueue {
    private entries: PendingRestore[] = [];
    /** Slots held for connect-time restore/adoption. Seeded synchronously from the persisted
     * mapping — *before* the first pass's first `await` — so a profile request that races (or
     * precedes) it cannot hand a survivor's slot to a brand-new terminal: that produced a
     * second, mirrored tab on slot 0. Released once the pass has resolved every survivor, so a
     * later close-then-reopen can still reuse a slot. */
    private readonly reserved: Set<number>;
    /** When the plan behind the entries read the remote. */
    private plannedAt = 0;
    /** A re-read shared by the requests of one burst; `doneAt` is unset while it is out. */
    private reread: { readonly survey: Promise<Survey | undefined>; doneAt?: number } | undefined;

    constructor(private readonly deps: RestoreQueueDeps) {
        this.reserved = new Set(deps.mapping.slots());
    }

    isReserved(slot: number): boolean {
        return this.reserved.has(slot);
    }

    has(slot: number): boolean {
        return this.entries.some(entry => entry.slot === slot);
    }

    /** Entries that still have no terminal. */
    outstanding(): PendingRestore[] {
        return this.entries.filter(entry => !this.deps.tabs.isOpen(entry.slot));
    }

    /** Forget every entry: a new plan starts (or nothing may be opened any more). */
    clear(): void {
        this.entries = [];
    }

    /** Replace the entries with a new plan's, made from a remote read at `plannedAt`. Only their
     * slots stay reserved, so a brand-new terminal is not pushed to a higher slot by a mapping
     * entry that was just pruned. */
    fill(entries: readonly PendingRestore[], plannedAt: number): void {
        this.entries = [...entries];
        this.plannedAt = plannedAt;
        this.reserved.clear();
        entries.forEach(entry => this.reserved.add(entry.slot));
    }

    release(): void {
        this.reserved.clear();
    }

    /** `slot` has a tab: whatever was planned for it is done. Its entry must not outlive the tab
     * — left in the queue, it re-opened the session of a tab the user had closed meanwhile. */
    served(slot: number): void {
        this.entries = this.entries.filter(entry => entry.slot !== slot);
        this.reserved.delete(slot);
    }

    /**
     * The next queued session for a profile request, its slot already occupied; `undefined` when
     * none is left. Restoring a session is a better answer than minting one whenever both are on
     * the table, and it is the ONLY correct answer when the caller is VS Code reviving a
     * persisted terminal — which is indistinguishable from a user pressing "New Terminal",
     * because the API hands the provider no context either way. Serving the queue first makes
     * both cases right: the revive gets its session back (with the layout VS Code is restoring
     * around it), and a user who really did want a new terminal during those first seconds gets
     * one of their own sessions back, which is what they would have asked for next anyway.
     */
    async take(): Promise<Attach | undefined> {
        const { tabs } = this.deps;
        for (;;) {
            const [entry] = this.outstanding();
            if (entry === undefined) {
                return undefined;
            }
            tabs.occupy(entry.slot);
            const foreignQueued = this.entries.some(queued => queued.foreign);
            this.served(entry.slot);
            if (Date.now() - this.plannedAt < PLAN_FRESH_MS) {
                return entry;
            }
            const attach = this.stillWanted(entry, await this.current(foreignQueued));
            if (tabs.isOnScreen(entry.slot)) {
                continue; // its pty reconnected by itself while the remote was asked
            }
            if (attach !== undefined) {
                return attach;
            }
            tabs.vacate(entry.slot);
        }
    }

    /**
     * Empty the queue: what is still to be opened, and how. `recheck` reads the remote again
     * first, for a plan that is seconds old by now; the queue stays served while that is out, so
     * a late revive still claims.
     */
    async takeAll(recheck: boolean): Promise<Attach[]> {
        const { tabs, surveyor } = this.deps;
        const survey = recheck && this.outstanding().length > 0
            ? await surveyor.read(this.entries.some(entry => entry.foreign))
            : undefined;
        tabs.absorbWindow();
        const remaining = this.outstanding();
        this.entries = [];
        return recheck ? remaining.flatMap(entry => this.stillWanted(entry, survey) ?? []) : remaining;
    }

    /** The remote as it is now, at most {@link PLAN_FRESH_MS} old. */
    private current(withClients: boolean): Promise<Survey | undefined> {
        const shared = this.reread;
        if (shared !== undefined && (shared.doneAt === undefined || Date.now() - shared.doneAt < PLAN_FRESH_MS)) {
            return shared.survey;
        }
        const reread: NonNullable<typeof this.reread> = { survey: this.deps.surveyor.read(withClients) };
        this.reread = reread;
        void reread.survey.then(() => { reread.doneAt = Date.now(); });
        return reread.survey;
    }

    /**
     * Whether a queued session should still get its terminal, decided afresh on the re-read
     * remote (`undefined`: it did not answer), and how to attach it. A session that has ended
     * since (the user typed `exit` into a tab VS Code revived unseen) must not be re-created
     * empty by `-A`. One that was detached at plan time but has a client now was attached by
     * someone else in the meantime — most likely VS Code itself — so another client would only
     * mirror it. And `-D` goes ahead only on a client the policy still lets us evict: one whose
     * user came back, or that attached since, is offered like any other live one.
     */
    private stillWanted(entry: PendingRestore, survey: Survey | undefined): Attach | undefined {
        const { mapping, surveyor, onHeldElsewhere, onUnanswered, log } = this.deps;
        const { slot } = entry;
        if (survey === undefined) {
            if (!entry.foreign) {
                // Our own: the plan stands. The one attach with no answered command right before it,
                // which would have restored a lost socket (`socketRecovery.ts`): accepted, as holding
                // it back would delay the tabs of every bad link.
                return entry;
            }
            mapping.delete(slot); // no evidence that its client is still abandoned, so no `-D`
            onUnanswered();
            log.trace(`tmux terminals: slot ${slot} not taken over — the remote did not answer`);
            return undefined;
        }
        const session = survey.sessions.get(slot);
        if (session === undefined) {
            mapping.delete(slot);
            log.trace(`tmux terminals: slot ${slot} ended while queued — not re-creating it`);
            return undefined;
        }
        if (session.beingOpened) {
            log.trace(`tmux terminals: slot ${slot} was reused by another window while queued — leaving it`);
            return undefined;
        }
        const { action, forget } = surveyor.decide(session, survey);
        if (action === 'restore' || action === 'adopt') {
            return { slot, takeOver: false };
        }
        if (action === 'restore-takeover' || action === 'handoff-takeover') {
            if (entry.takeOver) {
                return { slot, takeOver: true };
            }
            log.trace(`tmux terminals: slot ${slot} gained a client while queued — not attaching another`);
            return undefined;
        }
        if (forget) {
            mapping.delete(slot);
        }
        log.trace(`tmux terminals: slot ${slot} changed hands while queued — not taking it over`);
        if (action === 'offer') {
            onHeldElsewhere(slot);
        }
        return undefined;
    }
}
