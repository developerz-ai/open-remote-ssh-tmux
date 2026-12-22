import { withDeadline } from '../common/deadline';
import { errorText } from '../common/errorText';
import { MIN_AWAY_SECONDS, notifyWhileAway, type AwayNotice } from './awayNotice';
import type { Loss } from './linkLoss';
import { listRunningTerminals } from './runningTerminals';
import type { WorkspaceIdentity } from './sessionReaper';
import { tmuxExec, type TmuxRemote } from './tmuxExec';

/** How long the look at the host may take. Past it the notice is dropped: by then the terminals
 * are coming back, and what they showed while the user was away can no longer be told. */
export const AWAY_LOOK_DEADLINE_MS = 1500;

export interface AwayCheckDeps {
    readonly remote: TmuxRemote;
    /** The loss of the link that this connect ends (`LinkLoss.take`). */
    takeLoss(): Loss | undefined;
    /** `remote.SSH.tmux.awayNotice`, read at every connect. */
    enabled(): boolean;
    show(message: string, ...items: string[]): Thenable<string | undefined>;
    /** The user pressed "Show". */
    reveal(notice: AwayNotice): void;
    readonly log: { trace(message: string): void };
    now?(): number;
}

/** One look at the host, already under way. */
export interface AwayLook {
    /** Say what changed in the terminals of `identities`, if anything did, once the answer is in.
     * Never rejects. */
    report(identities: readonly WorkspaceIdentity[]): Promise<void>;
    /** Settles when the host has answered, or will not in time. Until then nothing may withdraw the
     * close marks: they are what it is asked for. Never rejects. */
    readonly answered: Promise<unknown>;
}

/**
 * The "while you were away" check at every connect. It never holds anything up: the look is one
 * command on a channel of its own, sent BEFORE the restore asks its first question, and nobody
 * waits for it. The restore changes nothing on the remote until that first question has been
 * answered, a whole round trip later, so the look normally gets there first. Where it does not,
 * attaching has moved the output times, and the verdict on such a sample is silence
 * (`awayNotice.ts`): late means no notice, never a wrong one. Only the close watch, which
 * withdraws the close marks, waits for the look ({@link AwayLook.answered}).
 */
export class AwayCheck {
    private looked = false;

    constructor(private readonly deps: AwayCheckDeps) {
    }

    /**
     * Start looking. `undefined`, with nothing sent, when the notice is switched off or nobody was
     * away: a window that only had its link back after a moment has had its user all along,
     * whatever the host says about it (see `windowClosedAt`).
     */
    look(): AwayLook | undefined {
        const { remote, takeLoss, show, reveal, log, enabled, now = Date.now } = this.deps;
        const loss = takeLoss();
        const starting = !this.looked;
        this.looked = true;
        if (!enabled() || (!starting && !(loss && now() - loss.at >= MIN_AWAY_SECONDS * 1000))) {
            return undefined;
        }
        const asked = listRunningTerminals(tmuxExec(remote), remote.getTmuxCapability()?.path)
            .then(snapshot => ({ snapshot, at: now() }));
        const answer = withDeadline(asked, AWAY_LOOK_DEADLINE_MS, 'the look at what changed')
            .catch((err: unknown) => {
                log.trace(`Away notice skipped: ${errorText(err)}`);
                return undefined;
            });
        return {
            answered: answer,
            report: async identities => {
                try {
                    const answered = await answer;
                    if (answered?.snapshot === undefined) {
                        return;
                    }
                    const { snapshot, at } = answered;
                    // How long ago is the same on both clocks; what time it was is not.
                    const lost = loss && snapshot.now !== undefined
                        ? { at: snapshot.now - Math.round((at - loss.at) / 1000), terminals: loss.open.length }
                        : undefined;
                    await notifyWhileAway({ identities, snapshot, lost }, { show, reveal, log });
                } catch (err) {
                    log.trace(`Away notice failed: ${errorText(err)}`);
                }
            },
        };
    }
}
