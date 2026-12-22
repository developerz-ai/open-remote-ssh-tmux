import { errorText } from '../common/errorText';
import { isShellName, windowClosedAt, type RunningTerminal, type RunningTerminalsSnapshot } from './runningTerminals';
import type { WorkspaceIdentity } from './sessionReaper';
import { sessionSlot } from './tmuxSession';

// "While you were away": what is worth ONE notification when a window comes back to a folder
// whose terminals kept running without it. Pure verdict and wording; the notification itself is
// injected. When in doubt it says nothing: a wrong "finished" is worse than silence.
//
// The snapshot must be taken BEFORE this window re-attaches, which repaints the program (and so
// moves its last output), and before its new close watch, which withdraws the close marker
// everything here depends on.

/** What the verdict is made from. All epochs are the remote's clock, in seconds. */
export interface AwayNoticeInput {
    /** `undefined` when the host could not be asked, which is always silence. */
    readonly snapshot: RunningTerminalsSnapshot | undefined;
    /** This folder's identities (canonical, then legacy): only its terminals count. */
    readonly identities: readonly WorkspaceIdentity[];
    /** When this window's connection ended and how many terminals it had on screen then.
     * `undefined` when it did not see that happen. */
    readonly lost?: { readonly at: number; readonly terminals: number };
}

/** One terminal that changed while the user was away. */
export type AwayChange =
    | { readonly kind: 'finished'; readonly session: string; readonly program: string }
    | { readonly kind: 'quiet'; readonly session: string; readonly program: string; readonly quietSeconds: number };

/** The one notification a connect may show. */
export type AwayNotice =
    | { readonly kind: 'changed'; readonly changes: readonly AwayChange[] }
    | { readonly kind: 'restarted'; readonly ended: number };

/** Label of the notification's button. */
export const AWAY_SHOW_ACTION = 'Show';

/** Gone for less than this is a reload or a network blip, not an absence. */
export const MIN_AWAY_SECONDS = 5 * 60;
/** Output this long after the close is the program working on, not its farewell repaint. It is
 * what keeps vim, less and an idle dev server out without a list of program names. */
const MIN_WORKED_ON_SECONDS = 60;
/** Silence shorter than this may be a pause in the output. */
const MIN_QUIET_SECONDS = 2 * 60;
/** A host that was up again this long after the connection ended was what ended it: until then
 * the terminals were running, and nobody could have closed them in between. */
const MAX_RESTART_SECONDS = 10 * 60;
/** A dead connection is noticed this much late, by when a small host can be up again. */
const MAX_NOTICED_LATE_SECONDS = 2 * 60;

/** The verdict, or `undefined` for silence. */
export function decideAwayNotice(input: AwayNoticeInput): AwayNotice | undefined {
    const now = input.snapshot?.now;
    if (input.snapshot === undefined || now === undefined) {
        return undefined;
    }
    const { terminals, bootedAt } = input.snapshot;
    const changes = terminals
        .filter(terminal => input.identities.some(({ hostKey, workspaceKey }) => sessionSlot(terminal.session, hostKey, workspaceKey) !== undefined))
        .map(terminal => changeWhileAway(terminal, now))
        .filter(change => change !== undefined);
    if (changes.length > 0) {
        return { kind: 'changed', changes };
    }
    const ended = bootedAt === undefined ? 0 : endedByRestart(input.lost, bootedAt, terminals);
    return ended > 0 ? { kind: 'restarted', ended } : undefined;
}

/** How many terminals this window lost because the host went down. Being gone after a restart is
 * not enough: they may have been closed on another machine, or cleaned up, days before it. */
function endedByRestart(lost: AwayNoticeInput['lost'], bootedAt: number, terminals: readonly RunningTerminal[]): number {
    if (lost === undefined || bootedAt < lost.at - MAX_NOTICED_LATE_SECONDS || bootedAt > lost.at + MAX_RESTART_SECONDS) {
        return 0;
    }
    // In a container the boot time is its host's, which its terminals can have outlived.
    return terminals.some(terminal => terminal.createdAt < bootedAt) ? 0 : lost.terminals;
}

/** What happened to one terminal since its window closed, if nobody has been back to it since. */
function changeWhileAway(terminal: RunningTerminal, now: number): AwayChange | undefined {
    const { session, program, programAtClose, lastOutputAt } = terminal;
    const closedAt = windowClosedAt(terminal);
    if (typeof closedAt !== 'number' || now - closedAt < MIN_AWAY_SECONDS || programAtClose === undefined || isShellName(programAtClose)) {
        return undefined;
    }
    if (isShellName(program)) {
        return { kind: 'finished', session, program: programAtClose };
    }
    const quietSeconds = now - lastOutputAt;
    if (program === programAtClose && lastOutputAt - closedAt >= MIN_WORKED_ON_SECONDS && quietSeconds >= MIN_QUIET_SECONDS) {
        return { kind: 'quiet', session, program, quietSeconds };
    }
    return undefined;
}

/** The notification's text. "Finished" is all that can be said: whether a program succeeded is
 * not knowable once its shell has moved on. */
export function describeAwayNotice(notice: AwayNotice): string {
    if (notice.kind === 'restarted') {
        return `This host restarted, which ended ${notice.ended} ${notice.ended === 1 ? 'terminal' : 'terminals'} from this folder.`;
    }
    const { changes } = notice;
    if (changes.length === 1) {
        const [change] = changes;
        return change.kind === 'finished'
            ? `${change.program} finished while you were away.`
            : `${change.program} has been quiet for ${duration(change.quietSeconds)}.`;
    }
    const quiet = changes.filter(change => change.kind === 'quiet').map(change => change.program);
    const finished = changes.filter(change => change.kind === 'finished').map(change => change.program);
    const parts = [
        ...(quiet.length > 0 ? [`${programList(quiet)} ${quiet.length === 1 ? 'is' : 'are'} quiet`] : []),
        ...(finished.length > 0 ? [`${programList(finished)} finished`] : []),
    ];
    return `${changes.length} terminals changed while you were away: ${parts.join('; ')}.`;
}

/** Most programs named per group; a notification is one sentence, not a table. */
const MAX_NAMED_PROGRAMS = 3;

/** `npm`, `npm and cargo`, `claude (2) and npm`, `a, b, c and 2 more`. */
function programList(programs: readonly string[]): string {
    const counts = new Map<string, number>();
    for (const program of programs) {
        counts.set(program, (counts.get(program) ?? 0) + 1);
    }
    const labels = [...counts].map(([program, count]) => count === 1 ? program : `${program} (${count})`);
    const named = labels.length > MAX_NAMED_PROGRAMS
        ? [...labels.slice(0, MAX_NAMED_PROGRAMS), `${labels.length - MAX_NAMED_PROGRAMS} more`]
        : labels;
    return named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
}

function duration(seconds: number): string {
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) {
        return `${minutes} min`;
    }
    const hours = Math.floor(minutes / 60);
    return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} days`;
}

/** Decide, show at most one notification, and call `reveal` when the user presses `Show`.
 * Never throws and never rejects: a notice is not worth a failed connect. */
export async function notifyWhileAway(input: AwayNoticeInput, deps: {
    show(message: string, ...items: string[]): Thenable<string | undefined>;
    reveal(notice: AwayNotice): void;
    readonly log: { trace(message: string): void };
}): Promise<void> {
    try {
        const notice = decideAwayNotice(input);
        if (notice === undefined) {
            return;
        }
        const actions = notice.kind === 'changed' ? [AWAY_SHOW_ACTION] : [];
        if (await deps.show(describeAwayNotice(notice), ...actions) === AWAY_SHOW_ACTION) {
            deps.reveal(notice);
        }
    } catch (err) {
        deps.log.trace(`Away notice failed: ${errorText(err)}`);
    }
}
