import type * as vscode from 'vscode';
import { isUserClose } from './terminalOptions';
import { isOurSession } from './tmuxSession';
import type { WindowTabs } from './windowTabs';
import type { TmuxLog, WorkspaceSessions } from './workspaceSessions';

/**
 * Tabs of this window that show a persistent session of ANOTHER folder. This window never lists,
 * restores or cleans up such a session, so when the user closes the tab the close itself has to
 * end it, or it runs on unseen. There are two kinds:
 *
 *  - one left over from the folder this window had first before (removed from a multi-root window,
 *    whose tabs stay): its launch arguments name the session, and this window owns it;
 *  - a guest: a tab dragged here from another window. VS Code hands its process over without the
 *    launch arguments, so it is recognised by that process (`processMatcher.ts`), and the owner
 *    tag still names the window it came from. That tag is read when the guest arrives: a session
 *    that carries another one by the time the tab closes was taken over by another machine.
 */
export class ForeignTabs {
    private readonly guests = new WeakMap<vscode.Terminal, { readonly session: string; readonly owner: string }>();

    constructor(private readonly deps: { readonly tabs: WindowTabs; readonly sessions: WorkspaceSessions; readonly log: TmuxLog }) {
    }

    /** `terminal`'s process is a client of `session`, which is not one of this folder's. */
    async recognised(terminal: vscode.Terminal, session: string): Promise<void> {
        if (!isOurSession(session) || this.guests.has(terminal)) {
            return; // the user's own tmux is none of our business
        }
        const listed = await this.deps.sessions.list();
        const owner = listed?.find(candidate => candidate.name === session)?.owner;
        if (owner !== undefined) {
            this.guests.set(terminal, { session, owner });
        }
    }

    /** A terminal closed that shows none of this folder's sessions. */
    closed(terminal: vscode.Terminal): void {
        const { tabs, sessions, log } = this.deps;
        if (!isUserClose(terminal) || tabs.isDiscarded(terminal)) {
            return;
        }
        const guest = this.guests.get(terminal);
        const session = guest?.session ?? tabs.sessionIn(terminal);
        if (session !== undefined && isOurSession(session) && tabs.slotOf(session) === undefined) {
            log.trace(`tmux terminal: closed by the user — killing ${session} of another folder`);
            void sessions.kill(session, guest?.owner ?? sessions.clientId);
        }
    }
}
