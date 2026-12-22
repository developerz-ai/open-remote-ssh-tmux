import type * as vscode from 'vscode';

const STATE_KEY = 'tmux.workspaceFileWindows.v1';
const MAX_KEPT = 100;

/**
 * Which windows of this machine have a `.code-workspace` open rather than a folder, by client id
 * (`clientIdentity.ts`). That id lives as long as the workspace, so an entry never goes stale. It
 * is what tells whether opening a folder leads to the window that shows its terminals. Kept in
 * globalState, which every window of this machine shares.
 */
export class WorkspaceFileWindows {
    constructor(private readonly state: Pick<vscode.Memento, 'get' | 'update'>) {
    }

    /** Not saved is no error: "Go to Running Terminal..." then opens a second window. */
    note(clientId: string): void {
        const others = this.known().filter(known => known !== clientId);
        Promise.resolve(this.state.update(STATE_KEY, [...others, clientId].slice(-MAX_KEPT))).catch(() => undefined);
    }

    has(clientId: string): boolean {
        return this.known().includes(clientId);
    }

    private known(): unknown[] {
        const stored = this.state.get<unknown>(STATE_KEY);
        return Array.isArray(stored) ? stored : [];
    }
}
