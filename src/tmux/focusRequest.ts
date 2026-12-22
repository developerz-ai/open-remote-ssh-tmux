import type * as vscode from 'vscode';
import type { WorkspaceIdentity } from './sessionReaper';
import { sessionSlot } from './tmuxSession';

/** globalState key: the terminal the next window to open its folder is to bring to the front. */
export const FOCUS_REQUEST_STATE_KEY = 'tmux.focusRequest.v1';

/** Long enough for a window to open and connect. Short, because a window that already had the
 * folder open takes no request: it must not jump to that terminal when it is reloaded later. */
export const FOCUS_REQUEST_MAX_AGE_MS = 60 * 1000;

/**
 * "Go to Running Terminal..." on a terminal of another folder: the window it is picked in leaves
 * word, and the window that opens that folder picks it up. Kept in globalState, which every
 * window of this machine shares, so a request is only ever taken by a window whose folder the
 * terminal belongs to, and only once.
 */
export class FocusRequests {
    constructor(
        private readonly state: Pick<vscode.Memento, 'get' | 'update'>,
        private readonly now: () => number = Date.now,
    ) {
    }

    async save(session: string): Promise<void> {
        await this.state.update(FOCUS_REQUEST_STATE_KEY, { session, at: this.now() });
    }

    /** The session asked for, if it is one of `identities`' and the request is fresh. A request
     * taken, or too old for anyone, is dropped. */
    async take(identities: readonly WorkspaceIdentity[]): Promise<string | undefined> {
        const stored = this.state.get<unknown>(FOCUS_REQUEST_STATE_KEY);
        if (stored === undefined) {
            return undefined;
        }
        const { session, at } = (stored ?? {}) as { session?: unknown; at?: unknown };
        const age = typeof at === 'number' ? this.now() - at : NaN;
        if (typeof session !== 'string' || !(age >= 0 && age <= FOCUS_REQUEST_MAX_AGE_MS)) {
            await this.state.update(FOCUS_REQUEST_STATE_KEY, undefined);
            return undefined;
        }
        if (!identities.some(({ hostKey, workspaceKey }) => sessionSlot(session, hostKey, workspaceKey) !== undefined)) {
            return undefined; // another window's
        }
        await this.state.update(FOCUS_REQUEST_STATE_KEY, undefined);
        return session;
    }
}
