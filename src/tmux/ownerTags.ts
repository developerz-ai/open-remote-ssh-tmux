import type * as vscode from 'vscode';
import { delay } from '../common/delay';
import type { WindowTabs } from './windowTabs';
import { UNANSWERED_RETRY_MS, type WorkspaceSessions } from './workspaceSessions';

export interface OwnerTagsDeps {
    readonly tabs: WindowTabs;
    readonly sessions: WorkspaceSessions;
    readonly isDisposed: () => boolean;
}

/**
 * Keeps the owner tag of a session with the tab that shows it. Attaching writes the tag, but VS
 * Code also hands a tab, process and all, from one window or machine to another, and then nothing
 * attaches. A tag that went on naming the machine before would let that one take the terminal
 * back without asking, and would keep this window from ending the session with its tab.
 *
 * Nothing waits for it: the command can take a second. It writes only while the tab's own process
 * is on the session (`buildSetOwnerCommand`), so a tab another machine has taken over from, still
 * on screen here, does not take the tag back.
 */
export class OwnerTags {
    private readonly writing = new WeakSet<vscode.Terminal>();

    constructor(private readonly deps: OwnerTagsDeps) {
    }

    /** `terminal` shows `session`, whose tag names somebody else, or may. Never rejects. */
    async follow(terminal: vscode.Terminal, session: string): Promise<void> {
        if (this.writing.has(terminal)) {
            return;
        }
        this.writing.add(terminal);
        const pid = await Promise.resolve(terminal.processId).catch(() => undefined);
        for (const pause of pid === undefined ? [] : [...UNANSWERED_RETRY_MS, undefined]) {
            if (this.isGone(terminal) || await this.deps.sessions.tagAsOurs(session, pid!) || pause === undefined) {
                break;
            }
            await delay(pause);
        }
        this.writing.delete(terminal);
    }

    private isGone(terminal: vscode.Terminal): boolean {
        return this.deps.isDisposed() || !this.deps.tabs.isSettled(terminal);
    }
}
