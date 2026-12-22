import type * as vscode from 'vscode';
import type { WorkspaceIdentity } from './sessionReaper';
import { sessionSlot } from './tmuxSession';

/** globalState key: the terminal the next window to open its folder is to bring to the front. */
export const FOCUS_REQUEST_STATE_KEY = 'tmux.focusRequest.v1';

/** Long enough for a window to open and connect. Short, because one that is not taken must not
 * make a window jump to that terminal much later. */
export const FOCUS_REQUEST_MAX_AGE_MS = 60 * 1000;

/** How long after a window got the focus it looks for a request: VS Code hands what one window
 * stored to the others about 100 ms later, and they may have the focus by then. */
export const FOCUS_REQUEST_LAG_MS = 500;

/**
 * "Go to Running Terminal..." on a terminal of another folder: the window it is picked in leaves
 * word, and the window that opens that folder, or has it open and gets the focus, picks it up.
 * Kept in globalState, which every window of this machine shares, so a request is only ever taken
 * by a window whose folder the terminal belongs to, and only once. Stored as the time it was made
 * by session, the latest last.
 */
export class FocusRequests {
    constructor(
        private readonly state: Pick<vscode.Memento, 'get' | 'update'>,
        private readonly now: () => number = Date.now,
    ) {
    }

    async save(session: string): Promise<void> {
        const others = this.fresh().filter(([other]) => other !== session);
        await this.state.update(FOCUS_REQUEST_STATE_KEY, Object.fromEntries([...others, [session, this.now()]]));
    }

    /** The session of `identities` asked for last, if that was within the minute. What was asked of
     * this folder before it is dropped with it, and so is anything too old. */
    async take(identities: readonly WorkspaceIdentity[]): Promise<string | undefined> {
        const stored = this.state.get<unknown>(FOCUS_REQUEST_STATE_KEY);
        if (stored === undefined) {
            return undefined;
        }
        const fresh = this.fresh();
        const isMine = ([session]: [string, number]): boolean =>
            identities.some(({ hostKey, workspaceKey }) => sessionSlot(session, hostKey, workspaceKey) !== undefined);
        const others = fresh.filter(request => !isMine(request));
        if (others.length === 0 || others.length < Object.keys(stored ?? {}).length) {
            await this.state.update(FOCUS_REQUEST_STATE_KEY, others.length > 0 ? Object.fromEntries(others) : undefined);
        }
        return fresh.filter(isMine).at(-1)?.[0];
    }

    /** The stored requests still worth anything, whatever else may be there. */
    private fresh(): [string, number][] {
        const now = this.now();
        return Object.entries(this.state.get<object>(FOCUS_REQUEST_STATE_KEY) ?? {})
            .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] <= now && now - entry[1] <= FOCUS_REQUEST_MAX_AGE_MS);
    }
}
