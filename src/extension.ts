import * as vscode from 'vscode';
import Log from './common/logger';
import { errorText } from './common/errorText';
import { RemoteSSHResolver, REMOTE_SSH_AUTHORITY } from './authResolver';
import { addNewHost, closeWorkspaceSessions, KILL_WORKSPACE_SESSIONS_COMMAND_ID, killWorkspaceSessions, openSSHConfigFile, promptOpenRemoteSSHWindow } from './commands';
import { HostTreeDataProvider } from './hostTreeView';
import { getRemoteWorkspaceLocationData, RemoteLocationHistory } from './remoteLocationHistory';
import { RecentHosts } from './recentHosts';
import { connectedDestination } from './hostPresentation';
import { loadConnectPickSources, pickConnectDestination } from './connectQuickPick';
import { reuseCurrentWindow } from './windowTarget';
import { createImageSweep, pasteImageIntoTerminal } from './pasteImageCommand';
import { copyDiagnostics } from './diagnosticsCommand';
import { runningTerminalsDeps } from './goToRunningTerminalCommand';
import { goToRunningTerminal, goToTerminal, type RunningTerminalsDeps } from './runningTerminalsPick';
import { PersistentTerminals } from './tmux/persistentTerminals';
import { prepareEnvCollection } from './common/envCollection';

/**
 * VS Code waits for this before it asks the resolver for a connection
 * (`onResolveRemoteAuthority`), and a throw here leaves a window that connects but whose every
 * later command is "not found". So nothing in it is awaited, and once the resolver is
 * registered each step is isolated ({@link setUp}): a step that fails costs only itself.
 */
export function activate(context: vscode.ExtensionContext): void {
    const logger = new Log('Remote - SSH');

    const remoteSSHResolver = new RemoteSSHResolver(context, logger);
    context.subscriptions.push(vscode.workspace.registerRemoteAuthorityResolver(REMOTE_SSH_AUTHORITY, remoteSSHResolver));
    context.subscriptions.push(remoteSSHResolver);

    // Settle the terminal environment contribution NOW, at activation, while the window has
    // no terminals for it to invalidate. Any later mutation marks open terminals stale, and
    // VS Code only relaunches them silently when it judges that safe — a tmux terminal with
    // a live process in it never is, so the user gets "…wants to relaunch the terminal to
    // contribute to its environment" instead, on terminals where relaunching is precisely
    // the wrong thing. The resolver's own write is diffed (`common/envCollection.ts`), so
    // after this the collection only changes when a variable's value genuinely does.
    setUp(logger, 'the terminal environment', () => prepareEnvCollection(context.environmentVariableCollection));

    const persistentTerminals: PersistentTerminals = new PersistentTerminals(context, remoteSSHResolver, logger, closeWorkspaceSessions, session =>
        session === undefined ? goToRunningTerminal(pickDeps()) : goToTerminal(session, pickDeps()));
    const pickDeps = (): RunningTerminalsDeps => runningTerminalsDeps({
        context, resolver: remoteSSHResolver, terminals: persistentTerminals, history: locationHistory, logger,
    });
    context.subscriptions.push(persistentTerminals);
    setUp(logger, 'persistent terminals', () => persistentTerminals.start());

    // `onResolveSuccessfullyCompleted` holds a single callback, so the two are composed here
    // rather than registered separately.
    const sweepImages = createImageSweep(remoteSSHResolver, logger);
    remoteSSHResolver.onResolveSuccessfullyCompleted(() => {
        sweepImages();
        persistentTerminals.resolved();
    });

    const locationHistory = new RemoteLocationHistory(context);
    const recentHosts = new RecentHosts(context.globalState);
    // Remembering where this window connects to is the least important thing here, so it is
    // neither awaited (the connect would wait for a storage write) nor able to fail anything.
    setUp(logger, 'the connection history', () => {
        const locationData = getRemoteWorkspaceLocationData();
        if (locationData) {
            locationHistory.addLocation(locationData[0], locationData[1])
                .catch((err: unknown) => logger.trace(`Could not remember this remote folder: ${errorText(err)}`));
        }
        // The host, folder or not, so "Connect to Host..." lists it first.
        const connectedHost = connectedDestination(vscode.env.remoteAuthority);
        if (connectedHost) {
            recentHosts.add(connectedHost.toString())
                .catch((err: unknown) => logger.trace(`Could not remember this host: ${errorText(err)}`));
        }
    });

    setUp(logger, 'the SSH Targets view', () => {
        const hostTreeDataProvider = new HostTreeDataProvider(locationHistory);
        context.subscriptions.push(hostTreeDataProvider);
        context.subscriptions.push(vscode.window.createTreeView('sshHosts', { treeDataProvider: hostTreeDataProvider }));
    });

    // "Connect to Host..." lands per `remote.SSH.openInWindow` (reuses an empty local window by
    // default); "Connect Current Window to Host..." always reuses this one.
    const askDestination = (): Promise<string | undefined> => pickConnectDestination(
        () => loadConnectPickSources(recentHosts, locationHistory),
        { add: addNewHost, configure: openSSHConfigFile },
    );
    // Each a step of its own: ids are shared by every extension, and the original of this one, if
    // installed beside it, has taken some of these.
    const registerCommand = (id: string, run: () => unknown): void => setUp(logger, `the command ${id}`, () => {
        context.subscriptions.push(vscode.commands.registerCommand(id, run));
    });
    registerCommand('openremotessh.openEmptyWindow', () => promptOpenRemoteSSHWindow(reuseCurrentWindow(), askDestination));
    registerCommand('openremotessh.openEmptyWindowInCurrentWindow', () => promptOpenRemoteSSHWindow(true, askDestination));
    registerCommand('openremotessh.openConfigFile', () => openSSHConfigFile());
    registerCommand('openremotessh.showLog', () => logger.show());
    registerCommand(KILL_WORKSPACE_SESSIONS_COMMAND_ID, () => killWorkspaceSessions(() => persistentTerminals.sessionsToClose()));
    registerCommand('openremotessh.pasteImage', () => pasteImageIntoTerminal(remoteSSHResolver, logger));
    registerCommand('openremotessh.goToRunningTerminal', () => goToRunningTerminal(pickDeps()));
    registerCommand('openremotessh.copyDiagnostics', () => copyDiagnostics({
        context, resolver: remoteSSHResolver, terminals: persistentTerminals, logger,
    }));

    // Last, so it is disposed last (VS Code goes in this order): writing to a disposed output
    // channel throws, and the resolver still logs while it closes its tunnels — the throw
    // stopped it before it reached the SSH connections.
    context.subscriptions.push(logger);
}

/** Run one activation step; a failure is logged and costs only that step (see {@link activate}). */
function setUp(logger: Log, what: string, step: () => void): void {
    try {
        step();
    } catch (err) {
        logger.error(`Could not set up ${what}`, err);
    }
}

/** Nothing to do: a closing window's terminals are the close watch's business
 * (`createCloseWatch`, `tmux/remoteExec.ts`). A remote call from here would not land —
 * VS Code kills the extension host ~4 ms after asking it to terminate, and disposes
 * `context.subscriptions` (the SSH connection among them) without waiting for this. */
export function deactivate(): void {
    // intentionally empty
}
