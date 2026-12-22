import type * as vscode from 'vscode';
import type { EndTarget } from './endSessions';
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
    /** Asked for the moment the guest is recognised: it can be closed again before the answer. */
    private readonly guests = new WeakMap<vscode.Terminal, Promise<EndTarget | undefined>>();

    constructor(private readonly deps: { readonly tabs: WindowTabs; readonly sessions: WorkspaceSessions; readonly log: TmuxLog }) {
    }

    /** `terminal`'s process is a client of `session`, which is not one of this folder's. */
    async recognised(terminal: vscode.Terminal, session: string): Promise<void> {
        if (!isOurSession(session) || this.guests.has(terminal)) {
            return; // the user's own tmux is none of our business
        }
        const guest = this.identify(terminal, session);
        this.guests.set(terminal, guest);
        if (await guest === undefined) {
            this.guests.delete(terminal);
        }
    }

    /** A terminal closed that shows none of this folder's sessions. */
    async closed(terminal: vscode.Terminal): Promise<void> {
        const { tabs, sessions, log } = this.deps;
        if (!isUserClose(terminal) || tabs.isDiscarded(terminal)) {
            return;
        }
        const named = tabs.sessionIn(terminal);
        const isLeftOver = named !== undefined && isOurSession(named) && tabs.slotOf(named) === undefined;
        const target = await (this.guests.get(terminal) ?? (isLeftOver ? this.lookUp(named) : undefined));
        if (target !== undefined && (!isLeftOver || target.owner === sessions.clientId)) {
            log.trace(`tmux terminal: closed by the user — killing ${target.name} of another folder`);
            await sessions.kill(target);
        }
    }

    /** Whose `session` is, unless another machine took it over before that could be read: a take-over
     * evicts the client, so one that is still there afterwards vouches for the owner. */
    private async identify(terminal: vscode.Terminal, session: string): Promise<EndTarget | undefined> {
        const target = await this.lookUp(session);
        const [pid, clients] = await Promise.all([terminal.processId, this.deps.sessions.clientSessions()]);
        return pid !== undefined && clients?.get(pid) === session ? target : undefined;
    }

    private async lookUp(session: string): Promise<EndTarget | undefined> {
        const found = (await this.deps.sessions.list())?.find(({ name }) => name === session);
        return found?.owner === undefined ? undefined : { name: session, created: found.createdEpoch, owner: found.owner };
    }
}
