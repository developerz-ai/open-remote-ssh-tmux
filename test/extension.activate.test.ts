import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { activate, deactivate } from '../src/extension';
import { RemoteSSHResolver } from '../src/authResolver';
import { clearRegistered, commands as mockCommands, configOverrides, env, executedCommands, outputChannels, registered, shownMessages, updateCalls, window as mockWindow, workspace as mockWorkspace, workspaceEvents } from './mocks/vscode';

// `activate()` runs before VS Code asks the resolver for a connection, and VS Code waits for
// the promise it returns (`onResolveRemoteAuthority` activation). So two things here break
// the base SSH experience outright: a step that throws (every later command is then "not
// found") and a step that is awaited (the connect waits with it).

const COMMANDS = [
    'openremotessh.openEmptyWindow',
    'openremotessh.openEmptyWindowInCurrentWindow',
    'openremotessh.openConfigFile',
    'openremotessh.showLog',
    'openremotessh.tmux.killWorkspaceSessions',
    'openremotessh.pasteImage',
    'openremotessh.goToRunningTerminal',
    'openremotessh.copyDiagnostics',
];

function fakeContext(update: () => Promise<void> = async () => undefined) {
    const memento = { get: <T>(_key: string, fallback?: T): T | undefined => fallback, update: vi.fn(update), keys: () => [] };
    const subscriptions: vscode.Disposable[] = [];
    const context = {
        subscriptions,
        globalState: memento,
        workspaceState: memento,
        environmentVariableCollection: { persistent: true, replace: vi.fn(), delete: vi.fn() },
        extensionPath: '/ext',
    } as unknown as vscode.ExtensionContext;
    return { context, memento, subscriptions };
}

/** Dispose as VS Code does on deactivate: in the order pushed, one failure not stopping the rest. */
function deactivateLikeVSCode(subscriptions: vscode.Disposable[]): unknown[] {
    const errors: unknown[] = [];
    for (const subscription of subscriptions) {
        try {
            subscription.dispose();
        } catch (err) {
            errors.push(err);
        }
    }
    return errors;
}

beforeEach(() => {
    clearRegistered();
    outputChannels.length = 0;
    executedCommands.length = 0;
    configOverrides.clear();
    updateCalls.length = 0;
    shownMessages.error.length = 0;
    shownMessages.warning.length = 0;
    shownMessages.information.length = 0;
    const folder = { scheme: 'vscode-remote', authority: 'ssh-remote+box', path: '/w' };
    mockWorkspace.workspaceFolders = [{ uri: folder }];
    env.remoteAuthority = 'ssh-remote+box';
});

afterEach(() => {
    mockWorkspace.workspaceFolders = undefined;
    env.remoteAuthority = undefined;
    vi.restoreAllMocks();
});

describe('activate: never delays the connect', () => {
    it('does not wait for the folder/host history to be saved', async () => {
        const { context, memento } = fakeContext(() => new Promise(() => { /* storage never answers */ }));

        let activated = false;
        void Promise.resolve(activate(context)).then(() => { activated = true; });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(activated).toBe(true);
        expect(memento.update).toHaveBeenCalledTimes(2); // the folder and the host
        expect([...registered.commands.keys()]).toEqual(expect.arrayContaining(COMMANDS));
    });

    it('logs a history write that fails, and nothing else is lost', async () => {
        const { context } = fakeContext(() => Promise.reject(new Error('disk full')));

        await activate(context);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(outputChannels[0].lines.filter(line => line.includes('disk full'))).toHaveLength(2);
        expect([...registered.commands.keys()]).toEqual(expect.arrayContaining(COMMANDS));
    });
});

describe('activate: one step failing costs only that step', () => {
    it('registers the resolver and every command when the SSH Targets view cannot be created', async () => {
        vi.spyOn(mockWindow, 'createTreeView').mockImplementation(() => {
            throw new Error('no such view');
        });
        const { context } = fakeContext();

        await activate(context);

        expect(registered.resolvers.has('ssh-remote')).toBe(true);
        expect([...registered.commands.keys()]).toEqual(expect.arrayContaining(COMMANDS));
        expect(outputChannels[0].lines.join('\n')).toContain('no such view');
    });

    // Profile ids are shared by every extension in the host: another one that already took
    // "tmux" makes our register throw.
    it('registers everything else when another extension already owns the terminal profile id', async () => {
        const theirs = {};
        mockWindow.registerTerminalProfileProvider('tmux', theirs);
        const { context } = fakeContext();

        await activate(context);

        expect(registered.profileProviders.get('tmux')).toBe(theirs);
        expect(registered.treeViews.has('sshHosts')).toBe(true);
        expect([...registered.commands.keys()]).toEqual(expect.arrayContaining(COMMANDS));
        expect(outputChannels[0].lines.join('\n')).toContain('already registered');
    });
});

describe('activate: a command another extension has taken', () => {
    // Upstream's extension, installed beside this one, has the same command ids.
    it('costs that command only, and the rest is released on deactivate', async () => {
        const register = mockCommands.registerCommand.bind(mockCommands);
        vi.spyOn(mockCommands, 'registerCommand').mockImplementation((id, handler) => {
            if (id === 'openremotessh.showLog') {
                throw new Error(`command '${id}' already exists`);
            }
            return register(id, handler);
        });
        const { context, subscriptions } = fakeContext();

        await activate(context);

        expect([...registered.commands.keys()]).toEqual(expect.arrayContaining(COMMANDS.filter(id => id !== 'openremotessh.showLog')));
        expect(registered.commands.has('openremotessh.showLog')).toBe(false);
        expect(outputChannels[0].lines.join('\n')).toContain('openremotessh.showLog');
        expect(deactivateLikeVSCode(subscriptions)).toEqual([]);
        expect(registered.commands.size).toBe(0);
    });
});

describe('deactivate: everything is released', () => {
    // A closing window cannot reach the remote from here: VS Code kills the extension host
    // ~4 ms after "terminate" (EDH bug A). The remote learns of the close from the connection
    // dropping (the close watch), so deactivate has nothing to send.
    it('sends nothing on deactivate', () => {
        expect(deactivate()).toBeUndefined();
    });

    it('releases every registration', async () => {
        const { context, subscriptions } = fakeContext();
        await activate(context);

        expect(deactivateLikeVSCode(subscriptions)).toEqual([]);

        expect(registered.commands.size).toBe(0);
        expect(registered.profileProviders.size).toBe(0);
        expect(registered.resolvers.size).toBe(0);
        expect(registered.treeViews.size).toBe(0);
    });

    // A disposed output channel throws on every write. VS Code disposes in the order pushed,
    // so a log pushed first is dead while the resolver still reports on closing its tunnels —
    // and that throw stopped the resolver from closing the SSH connections after them.
    it('keeps the log alive until everything that writes to it is gone', async () => {
        const { context, subscriptions } = fakeContext();
        vi.spyOn(RemoteSSHResolver.prototype, 'dispose').mockImplementation(function (this: RemoteSSHResolver) {
            this.logger.trace('Tunnel closed');
        });
        await activate(context);

        expect(deactivateLikeVSCode(subscriptions)).toEqual([]);

        expect(outputChannels[0].lines.some(line => line.includes('Tunnel closed'))).toBe(true);
    });
});

describe('Paste Image into Terminal', () => {
    // The keybinding fires in every focused terminal, WSL and local windows included. Only a
    // window this extension connected has a remote it can upload to.
    it('is an ordinary paste in a window connected by something else', async () => {
        mockWorkspace.workspaceFolders = [{ uri: { scheme: 'vscode-remote', authority: 'wsl+Ubuntu', path: '/w' } }];
        env.remoteAuthority = 'wsl+Ubuntu';
        const { context } = fakeContext();
        await activate(context);

        await registered.commands.get('openremotessh.pasteImage')!();

        expect(executedCommands.map(({ command }) => command)).toEqual(['workbench.action.terminal.paste']);
        expect(outputChannels[0].lines.join('\n')).toContain('no remote authority for this window');
    });
});

describe('a setting changed while the first connect is still under way', () => {
    // The connection object exists from the start of the connect (installing the server alone
    // takes tens of seconds); nothing has been asked about tmux yet.
    it('does not claim the remote has no tmux', async () => {
        vi.spyOn(RemoteSSHResolver.prototype, 'getSSHConnection').mockReturnValue({} as ReturnType<RemoteSSHResolver['getSSHConnection']>);
        const { context } = fakeContext();
        await activate(context);

        configOverrides.set('remote.SSH.tmux.enabled', 'on');
        workspaceEvents.configuration.fire({ affectsConfiguration: () => true });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(shownMessages.error).toEqual([]);
        expect(updateCalls).toEqual([]);
    });
});

describe('Kill Persistent Terminal Sessions', () => {
    it.each(['windows', 'not-installed'] as const)('asks for no confirmation on a remote that can have none (%s)', async (reason) => {
        vi.spyOn(RemoteSSHResolver.prototype, 'getSSHConnection').mockReturnValue({} as ReturnType<RemoteSSHResolver['getSSHConnection']>);
        vi.spyOn(RemoteSSHResolver.prototype, 'getTmuxCapability').mockReturnValue({ available: false, reason });
        const { context } = fakeContext();
        await activate(context);

        await registered.commands.get('openremotessh.tmux.killWorkspaceSessions')!();

        expect(shownMessages.warning).toEqual([]);
        expect(shownMessages.information).toHaveLength(1);
    });
});
