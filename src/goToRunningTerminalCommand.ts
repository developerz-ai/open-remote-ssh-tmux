import * as vscode from 'vscode';
import { parseAuthority, REMOTE_SSH_AUTHORITY, type RemoteSSHResolver } from './authResolver';
import { openRemoteSSHLocationWindow } from './commands';
import { withDeadline } from './common/deadline';
import type Log from './common/logger';
import { connectedDestination } from './hostPresentation';
import type { RemoteLocationHistory } from './remoteLocationHistory';
import type { RunningTerminalsDeps } from './runningTerminalsPick';
import { resolveClientId } from './tmux/clientIdentity';
import type { PersistentTerminals } from './tmux/persistentTerminals';
import { listRunningTerminals } from './tmux/runningTerminals';
import { canonicalWorkspaceKey } from './tmux/tmuxSession';
import { tmuxExec } from './tmux/tmuxExec';
import { readTmuxSettings } from './tmux/tmuxSettings';
import { currentHostKeys, workspaceIdentities } from './tmux/workspaceIdentity';

/** How long the look at whether a folder still exists may take. */
const FOLDER_CHECK_DEADLINE_MS = 15000;

/** What "Go to Running Terminal..." works with in this window, as it is at this moment. */
export function runningTerminalsDeps(window: {
    readonly context: Pick<vscode.ExtensionContext, 'workspaceState'>;
    readonly resolver: Pick<RemoteSSHResolver, 'getAuthority' | 'getSSHConnection' | 'getTarget' | 'getTmuxCapability'>;
    readonly terminals: Pick<PersistentTerminals, 'layer' | 'goTo' | 'focusRequests' | 'workspaceFileWindows'>;
    readonly history: Pick<RemoteLocationHistory, 'getHistory'>;
    readonly logger: Log;
}): RunningTerminalsDeps {
    const { context, resolver, terminals, history, logger } = window;
    const authority = resolver.getAuthority() ?? '';
    const host = connectedDestination(authority)?.hostname ?? '';
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const capability = resolver.getTmuxCapability();
    return {
        host,
        // A host that did not answer the check may answer now: listing says so either way.
        available: readTmuxSettings().enabled !== 'off' && (capability?.available === true || capability?.reason === 'unreachable'),
        clientId: resolveClientId(vscode.env.machineId, context.workspaceState),
        currentFolder: folder?.authority.startsWith(`${REMOTE_SSH_AUTHORITY}+`) ? canonicalWorkspaceKey(folder.path) : undefined,
        list: async () => listRunningTerminals(tmuxExec(resolver), capability?.path, {
            // The layer keeps the names it was wired with, also when a reconnect finds the host
            // under another address.
            hostKeys: terminals.layer
                ? workspaceIdentities(terminals.layer.identity).map(({ hostKey }) => hostKey)
                : await currentHostKeys(authority, logger, resolver.getTarget()),
            knownFolders: history.getHistory(host),
        }),
        openSessionNames: () => terminals.layer?.openSessions() ?? new Set(),
        goTo: session => terminals.goTo(session),
        folderExists: path => folderExists(vscode.Uri.from({ scheme: 'vscode-remote', authority, path })),
        saveFocus: session => terminals.focusRequests.save(session),
        isWorkspaceFileWindow: clientId => terminals.workspaceFileWindows.has(clientId),
        // A window without a folder can still have plain terminals, which replacing it would
        // end without asking.
        canReuseWindow: () => !vscode.workspace.workspaceFolders?.length && !vscode.workspace.workspaceFile
            && vscode.window.terminals.length === 0,
        // This window's own authority, so the new window names the terminals the same way.
        openFolder: (path, reuseWindow) => openRemoteSSHLocationWindow(parseAuthority(authority).dest, path, reuseWindow),
        showLog: () => logger.show(),
        log: message => logger.info(message),
    };
}

/** `false` only when the host says there is no such folder; rejects when it cannot be told. */
async function folderExists(folder: vscode.Uri): Promise<boolean> {
    try {
        const { type } = await withDeadline(Promise.resolve(vscode.workspace.fs.stat(folder)), FOLDER_CHECK_DEADLINE_MS, 'the look for the folder');
        return (type & vscode.FileType.Directory) !== 0;
    } catch (err) {
        if ((err as { code?: unknown } | undefined)?.code === 'FileNotFound') {
            return false;
        }
        throw err;
    }
}
