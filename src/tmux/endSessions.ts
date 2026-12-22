import { buildKillSessions, parseKillSessions, type KillTarget, type KillVerdict } from './tmuxSession';

// Ending the session of a tab the user closed, without ending one whose tab only moved.
//
// VS Code reports "the user closed it" for three things: closing the tab, "Terminal: Detach
// Session", and dragging the tab to another window. They differ on the remote. After a close its
// pty host kills the terminal's process (our tmux client) 250 ms after its last output, and 5 s
// later at the most; after the other two the process lives on, to be attached to again
// (`TerminalProcess.shutdown` and `PersistentTerminalProcess.detach` in VS Code's pty host). So a
// session is ended only once nobody is attached to it, which tmux checks in the command that kills.
//
// The waiting is done by the remote, in one command: a window that reloads, closes or loses its
// link right after the tab closed must not lose the kill with it.

/** How long the command itself waits, so that an ordinary close is confirmed by its answer. */
const ANSWER_WITHIN_SECONDS = 2;

/** How long the remote goes on trying after that. Together well over the 5 s VS Code gives a
 * process: a client that is still there belongs to a tab that lives on somewhere else. */
const KEEP_TRYING_SECONDS = 6;

/** How long after a `spared` answer the remote is done trying. */
export const DONE_TRYING_MS = (KEEP_TRYING_SECONDS + 1) * 1000;

const TRIES_PER_SECOND = 4;

/** Tag of an answer line: `__end <index> <the last try's own answer>`. */
const END_TAG = '__end';

export interface EndTarget extends KillTarget {
    readonly created: number;
    /** End it only while this client owns it. */
    readonly owner: string;
}

/**
 * End each of `targets` as soon as nobody is attached to it, side by side in one round trip. Each
 * is tried by itself: one that is gone must not be tried again because another still waits, when
 * another machine may have created a new session under the same name.
 */
export function buildEndSessionsCommand(targets: readonly EndTarget[], tmuxPath?: string): string {
    const jobs = targets.map(({ name, created, owner }, index) => {
        const kill = buildKillSessions([{ name, created }], { spareAttached: true, onlyOwner: owner, tmuxPath });
        return [
            // One try. Fails only for a session that was spared: exit status 0, and an answer.
            `( try() { a=$(${kill}); case "$a" in *' 0 0 '?*) return 1;; esac; };`,
            // `sleep 0.25` is not POSIX. Where it is refused, one second counts for four tries.
            'until_gone() { t=0; until try; do t=$((t+1)); [ "$t" -lt "$1" ] || return 1;',
            'sleep 0.25 2>/dev/null || { sleep 1; t=$((t+3)); }; done; };',
            `until_gone ${ANSWER_WITHIN_SECONDS * TRIES_PER_SECOND} ||`,
            `{ ( trap '' HUP; until_gone ${KEEP_TRYING_SECONDS * TRIES_PER_SECOND} ) </dev/null >/dev/null 2>&1 & };`,
            `printf '${END_TAG} %s %s\\n' ${index} "$a" ) &`,
        ].join(' ');
    });
    return `${jobs.join(' ')} wait`;
}

const ANSWER_RE = new RegExp(`^${END_TAG} (\\d+) (.*)$`);

/** Read {@link buildEndSessionsCommand} output: one verdict per target, in the order given.
 * `spared` means the remote is still trying, for {@link DONE_TRYING_MS} at the most. */
export function parseEndSessions(stdout: string, count: number): KillVerdict[] {
    const verdicts = Array.from({ length: count }, (): KillVerdict => 'unconfirmed');
    for (const line of stdout.split('\n')) {
        const match = ANSWER_RE.exec(line);
        const index = match ? parseInt(match[1], 10) : count;
        if (match && index < count) {
            [verdicts[index]] = parseKillSessions(match[2], 1);
        }
    }
    return verdicts;
}
