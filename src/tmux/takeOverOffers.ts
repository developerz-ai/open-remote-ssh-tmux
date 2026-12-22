import { errorText } from '../common/errorText';
import type { ClosedSessions } from './closedSessions';
import type { SlotMapping } from './slotMapping';
import type { WindowTabs } from './windowTabs';
import type { TmuxLog, WorkspaceSessions } from './workspaceSessions';

/** Ask the user whether to take this workspace's terminals over from another machine that
 * is still using them. Resolves `true` only on an explicit yes. Injected so this layer
 * holds no UI text (`notifications.ts` owns the notification) and tests can answer it. */
export type OfferTakeOver = () => Promise<boolean>;

/** How long a question counts as being in front of the user. A notification leaves the screen by
 * itself after a while, still unanswered. */
const ON_SCREEN_MS = 10_000;

export interface TakeOverOffersDeps {
    readonly sessions: WorkspaceSessions;
    readonly tabs: WindowTabs;
    readonly mapping: SlotMapping;
    readonly closed: ClosedSessions;
    readonly offerTakeOver: OfferTakeOver;
    /** Open a terminal on `slot` unless it has one. */
    readonly open: (slot: number, takeOver: boolean) => void;
    readonly isDisposed: () => boolean;
    /** The remote did not answer, so what the user agreed to is still to be done. */
    readonly onUnanswered: () => void;
    readonly log: TmuxLog;
}

/** The question a session live on another machine is worth: whether to take it over. */
export class TakeOverOffers {
    /** Slots already offered to the user in this window (pending or declined). Not offered
     * again: a reconnect re-plans, and asking the same question on every network blip is
     * exactly the noise invisible UX rules out. A reload starts a fresh window and asks once. */
    private readonly offered = new Set<number>();
    /** The latest question, while it is unanswered. */
    private asking: { readonly slots: readonly number[]; readonly at: number; readonly answer: Promise<boolean> } | undefined;

    constructor(private readonly deps: TakeOverOffersDeps) {
    }

    /** Offer those of `slots` not offered before. Not awaited: the notification can sit
     * unanswered indefinitely, and the restore queue (and every new terminal waiting for the
     * plan) must not wait with it. */
    offerOnce(slots: readonly number[]): void {
        const fresh = slots.filter(slot => !this.offered.has(slot));
        if (fresh.length > 0) {
            this.offer(fresh).catch(err => this.deps.log.trace(`tmux terminals: take-over failed: ${errorText(err)}`));
        }
    }

    /** Ask now, whatever was answered before (the user just picked one of `slots`) — unless the
     * question about them is on screen already: then that answer counts. */
    async ask(slots: readonly number[]): Promise<boolean> {
        const current = this.asking;
        if (current !== undefined && Date.now() - current.at < ON_SCREEN_MS && slots.every(slot => current.slots.includes(slot))) {
            return current.answer;
        }
        slots.forEach(slot => this.offered.add(slot));
        const asking = { slots, at: Date.now(), answer: this.question() };
        this.asking = asking;
        const accepted = await asking.answer;
        if (this.asking === asking) {
            this.asking = undefined;
        }
        return accepted;
    }

    /** A question that cannot be shown counts as a no. */
    private async question(): Promise<boolean> {
        try {
            return await this.deps.offerTakeOver();
        } catch (err) {
            this.deps.log.trace(`tmux terminals: take-over offer failed: ${errorText(err)}`);
            return false;
        }
    }

    /**
     * Take `slots` over only on an explicit yes. The remote is re-read after the answer — the
     * notification may have been up for minutes, and in that time the other machine may have
     * detached (then a plain attach is enough) or closed the session (then there is nothing to
     * take, and `-A` would only create an empty session under its name). Nor is there when the slot
     * has moved on: the user took the session over another way and has closed its tab since, or
     * there is a new session on it, which nobody was asked about.
     */
    private async offer(slots: readonly number[]): Promise<void> {
        const { sessions, tabs, mapping, closed, open, isDisposed, onUnanswered, log } = this.deps;
        const askedAbout = new Map(slots.map(slot => [slot, sessions.createdAt(slot)]));
        if (!await this.ask(slots) || isDisposed()) {
            log.trace(`tmux terminals: take-over of slot(s) ${slots.join(', ')} not accepted — leaving them to the other machine`);
            return;
        }
        const remote = await sessions.read();
        if (isDisposed()) {
            return;
        }
        if (remote === undefined) {
            log.info('tmux terminals: could not reach the remote to take the terminals over');
            // The user said yes: ask again once the remote answers, instead of never.
            slots.forEach(slot => this.offered.delete(slot));
            onUnanswered();
            return;
        }
        const wanted = remote.filter(({ slot, created }) =>
            askedAbout.get(slot) === created && !tabs.isOpen(slot) && !closed.isEnding(slot));
        for (const session of wanted) {
            mapping.set(session.slot);
            open(session.slot, session.attached);
        }
        await mapping.save();
        log.info(`tmux terminals: took over ${wanted.length} session(s) from another machine at the user's request`);
    }
}
