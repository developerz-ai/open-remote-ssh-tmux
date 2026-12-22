import { delay } from '../common/delay';
import type { TmuxLog } from './workspaceSessions';

// How long a window start holds its restored sessions back for VS Code to claim, and why. The
// sessions themselves are queued by the reconcile (`sessionReconciler.ts`); this module only
// decides when the wait is over.

/**
 * How long the restore queue stays open for VS Code to claim from.
 *
 * These terminals are not `isTransient`, so VS Code persists them and restores split/group
 * layout — the thing an extension cannot reproduce, since there is no API to *read* a
 * terminal's split group. The catch, learned the hard way in the field: VS Code does not
 * replay the stored `shellArgs` when it revives an extension-profile terminal. It calls
 * `provideTerminalProfile` again. A provider that answers
 * that with a freshly allocated slot mints a brand-new tmux session per revived terminal,
 * which is exactly what 1.0.8 shipped:
 *
 *   tmux terminals: 2 re-attached, ...     <- reconcile restored slots 0 and 3
 *   tmux terminal: new slot 1 (...)        <- VS Code's revive, 1.3s later
 *   tmux terminal: new slot 2 (...)        <- and again
 *
 * Four tabs, two of them empty new sessions, and the user closing three of them by hand.
 *
 * So restore does not create terminals up front. It builds a queue of sessions that want a
 * terminal and lets VS Code's revive *consume* it — each revive call gets the next session
 * to restore, so the layout comes from VS Code and the sessions come from here. Whatever is
 * still unclaimed once this window closes is opened directly, which covers a machine with
 * nothing to revive (hand-off) and a VS Code that revived fewer terminals than we have
 * sessions.
 *
 * This value is only the *floor* — the beat reconcile waits before reading the window at
 * all. Closing the queue on a fixed timer was itself the field bug of 1.0.9: see
 * {@link REVIVE_DEADLINE_MS}.
 */
export const REVIVE_GRACE_MS = 2500;

/**
 * Backstop for the wait that a claim ends.
 *
 * A *fixed* grace cannot be right, because the two things being ordered are not related:
 * this queue is final when our remote probes finish, while VS Code revives when the
 * workbench finishes restoring — which on a real remote is seconds later, and bounded by
 * nothing we can see. Field report (v1.0.9, two split terminals, one reload):
 *
 *   28.670  tmux terminals: 0 to re-attach, 2 to reclaim, ...   <- queue final
 *   31.172  tmux terminals: opened 2 session(s) VS Code did not restore
 *   33.450  tmux terminal: new slot 2 (...)   <- the revive, 2.3s past the grace
 *   34.038  tmux terminal: new slot 3 (...)
 *
 * Four tabs where two belonged: the drain opened the two survivors as plain tabs, then the
 * revive found an empty queue and minted two new sessions — with the restored split layout
 * wrapped around the *wrong* pair. Not zombies (every tab held a live session), but exactly
 * the duplicate the queue exists to prevent. Raising 2500 would only move the goalposts.
 *
 * So the wait ends on *evidence* instead: every queued slot either claimed through
 * `provideTerminalProfile` or observed in the window (a reload
 * inside the reconnection grace reconnects the pty without asking for a profile). This
 * deadline is only reached when a revive is genuinely not coming — VS Code persistence off,
 * or a cold start that revived nothing — and then the drain opens the queue itself. It is
 * therefore a *worst case for a rare path*, not a latency every reload pays, which is why
 * it can afford to be this long.
 */
export const REVIVE_DEADLINE_MS = 10000;

/**
 * Quiet period that ends the wait once a revive has actually started.
 *
 * The deadline above is the answer to "is a revive coming at all?", and it is the wrong
 * question to keep asking after the first one lands. VS Code revives its persisted terminals
 * in a burst — 0.6s apart in the 1.0.9 log — and it may well revive *fewer* than we have
 * sessions, because it only persisted the terminals from its own last window. Waiting for
 * every queued slot then means the odd one out pays the full backstop, which is the second
 * report from the same rig, on v1.1.0:
 *
 *   46.868  tmux terminals: 2 to re-attach, ...
 *   48.386  tmux terminal: slot 0 claimed from the restore queue   <- one revive, 1.5s in
 *   59.402  tmux terminals: no revive after 10000ms, opening 1 session(s) directly
 *
 * Correct — two sessions, two tabs, no duplicate — but the second terminal took eleven
 * seconds to appear. The first claim is itself the evidence the deadline was waiting for:
 * revive is running, so all that remains is to notice the burst has finished. Every claim
 * re-arms this window, so a slow burst is never cut off half-way (which would open duplicates
 * of terminals VS Code was still mid-revive on).
 */
export const REVIVE_QUIET_MS = 2000;

/** How often the wait re-reads the window. Only the window needs polling — a claim ends the
 * wait by emptying the queue, and both are checked on the same tick. */
const REVIVE_POLL_MS = 250;

/** The three waits, production's values by default; injectable so tests need not sleep. */
export interface ReviveWaits {
    readonly graceMs: number;
    readonly deadlineMs: number;
    readonly quietMs: number;
}

export interface ReviveWaitDeps {
    /** Queued sessions that still have no terminal: what the wait watches. A slot claimed by a
     * profile request and one that turned up in the window both lower it. */
    readonly outstanding: () => number;
    /** Some queued session may have a persisted VS Code terminal behind it. */
    readonly revivable: () => boolean;
    /** Look for terminals that came back without asking for a profile. */
    readonly look: () => Promise<void>;
    readonly isDisposed: () => boolean;
    readonly log: TmuxLog;
}

/**
 * Hold the restore queue open until VS Code's revive has accounted for it, or until the
 * backstop says it is not coming. See {@link REVIVE_DEADLINE_MS} for why this cannot be a
 * plain timer — closing the queue on a clock is what put four tabs on screen in 1.0.9.
 *
 * A queued slot is accounted for two ways, and both are checked on the same tick: a relaunched
 * terminal asking for its profile takes it out of the queue, or it turns up in the window (a
 * reload inside the reconnection grace reconnects the pty and never asks). Neither is a timing
 * assumption.
 *
 * Two different clocks, for two different questions ({@link REVIVE_QUIET_MS}): until the
 * first slot is accounted for the question is "is a revive coming at all?", answered by
 * the long backstop; after it, "has the burst finished?", answered by a short quiet period
 * that every further claim re-arms. VS Code can revive fewer terminals than we have
 * sessions, so waiting for the whole queue would make the odd one out pay the backstop.
 */
export async function awaitRevive(waits: ReviveWaits, deps: ReviveWaitDeps): Promise<void> {
    // Both of these are sampled BEFORE the grace. VS Code's first revive routinely lands
    // *inside* it — it did in the field log, 1.5s into a 2.5s grace — and a baseline taken
    // afterwards would read that claim as the starting state rather than as progress,
    // leaving `lastClaim` unset and sending the wait to the long backstop: precisely the
    // eleven-second stall this quiet period exists to remove.
    let outstanding = deps.outstanding();
    // Adopted sessions belong to another machine's window, so no revive is coming for
    // them and there is nothing to wait on — a hand-off must not pay the deadline.
    const revivable = deps.revivable();
    // Even a zero grace yields a tick: the queue must be observable by a
    // `provideTerminalProfile` that has not run yet.
    await delay(waits.graceMs);
    if (!revivable) {
        return;
    }
    const started = Date.now();
    let lastClaim: number | undefined;
    while (!deps.isDisposed()) {
        await deps.look();
        const remaining = deps.outstanding();
        if (remaining === 0 || deps.isDisposed()) {
            return; // every queued slot is claimed or already on screen
        }
        if (remaining < outstanding) {
            outstanding = remaining;
            lastClaim = Date.now(); // a revive is running; re-arm the quiet window
        }
        if (lastClaim !== undefined) {
            if (Date.now() - lastClaim >= waits.quietMs) {
                deps.log.trace(
                    `tmux terminals: revive went quiet for ${waits.quietMs}ms with `
                    + `${remaining} session(s) unclaimed, opening them directly`
                );
                return;
            }
        } else if (Date.now() - started >= waits.deadlineMs) {
            deps.log.trace(
                `tmux terminals: no revive after ${waits.deadlineMs}ms, opening `
                + `${remaining} queued session(s) directly`
            );
            return;
        }
        await delay(REVIVE_POLL_MS);
    }
}
