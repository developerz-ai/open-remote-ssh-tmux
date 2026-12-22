import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Log from '../src/common/logger';
import { runningTerminalsDeps } from '../src/goToRunningTerminalCommand';
import SSHConfiguration from '../src/ssh/sshConfig';
import { FocusRequests } from '../src/tmux/focusRequest';
import * as runningTerminals from '../src/tmux/runningTerminals';
import type { TmuxCapability } from '../src/tmux/tmuxBootstrap';
import { configOverrides, executedCommands, missingPaths, remoteFiles, remoteFsControl, window as mockWindow, workspace as mockWorkspace } from './mocks/vscode';
import { WorkspaceFileWindows } from '../src/tmux/workspaceFileWindows';
import { memento } from './support/memento';
import { sshConfigSaying } from './support/sshConfig';
import { fakeLayer } from './tmux/layerHarness';

// What the pick is told about this window, and what its answers do. The pick itself is
// runningTerminalsPick.test.ts's business.

const AUTHORITY = 'ssh-remote+me@box';

/** What the window is connected to; the config has another address for it by now. */
const TARGET = { hostName: '10.0.0.7', user: 'me', port: 22 };

function harness(over: { layer?: ReturnType<typeof fakeLayer>; capability?: TmuxCapability } = {}) {
    const exec = vi.fn(async () => ({ stdout: '\n__rc=0\n', stderr: '' }));
    const logger = { info: vi.fn(), trace: vi.fn(), show: vi.fn() };
    const focusRequests = new FocusRequests(memento());
    const workspaceFileWindows = new WorkspaceFileWindows(memento());
    const deps = runningTerminalsDeps({
        context: { workspaceState: memento() },
        resolver: {
            getAuthority: () => AUTHORITY,
            getTarget: () => TARGET,
            getSSHConnection: () => ({ exec }) as never,
            getTmuxCapability: () => ('capability' in over ? over.capability : { available: true, version: '3.4', path: '/opt/tmux' }),
        },
        terminals: { layer: over.layer, goTo: async () => over.layer?.goTo() ?? 'unreachable', focusRequests, workspaceFileWindows },
        history: { getHistory: host => host === 'box' ? ['/srv/api'] : [] },
        logger: logger as unknown as Log,
    });
    return { deps, exec, logger, focusRequests, workspaceFileWindows };
}

const openFolder = (authority: string, path: string): void => {
    mockWorkspace.workspaceFolders = [{ uri: { scheme: 'vscode-remote', authority, path } }];
};

beforeEach(() => {
    configOverrides.clear();
    executedCommands.length = 0;
    vi.spyOn(SSHConfiguration, 'loadFromFS').mockResolvedValue(sshConfigSaying({ HostName: '10.0.0.5' }));
});

afterEach(() => {
    mockWorkspace.workspaceFolders = undefined;
    mockWorkspace.workspaceFile = undefined;
    mockWindow.terminals = [];
    missingPaths.clear();
    remoteFiles.clear();
    remoteFsControl.before = undefined;
    vi.restoreAllMocks();
});

describe('runningTerminalsDeps: with no folder open', () => {
    it('names the host and lists its terminals under this host\'s identities', async () => {
        const read = vi.spyOn(runningTerminals, 'listRunningTerminals').mockResolvedValue({ terminals: [] });
        const { deps } = harness();

        expect(deps.host).toBe('box');
        expect(deps.currentFolder).toBeUndefined();
        expect(await deps.list()).toEqual({ terminals: [] });
        expect(read).toHaveBeenCalledWith(expect.anything(), '/opt/tmux', { hostKeys: ['me@10.0.0.7:22', 'box'], knownFolders: ['/srv/api'] });
    });

    it('has no tabs of its own and nothing to go to', async () => {
        const { deps } = harness();

        expect(deps.openSessionNames()).toEqual(new Set());
        expect(await deps.goTo('code-0123456789-0')).toBe('unreachable');
    });

    it('may be replaced only when that loses nothing', () => {
        const { deps } = harness();
        expect(deps.canReuseWindow()).toBe(true);

        mockWindow.terminals = [{}];
        expect(deps.canReuseWindow()).toBe(false);
        mockWindow.terminals = [];
        mockWorkspace.workspaceFile = { scheme: 'untitled', authority: '', path: 'x' };
        expect(deps.canReuseWindow()).toBe(false);
        mockWorkspace.workspaceFile = undefined;
        openFolder(AUTHORITY, '/w');
        expect(deps.canReuseWindow()).toBe(false);
    });
});

describe('runningTerminalsDeps: with a folder open', () => {
    it('asks the terminal layer about its own', async () => {
        openFolder(AUTHORITY, '/w/');
        const layer = fakeLayer();
        layer.openSessions.mockReturnValue(new Set(['code-0123456789-0']));
        const { deps } = harness({ layer });

        expect(deps.currentFolder).toBe('/w');
        expect(deps.openSessionNames()).toEqual(new Set(['code-0123456789-0']));
        expect(await deps.goTo('code-0123456789-0')).toBe('shown');
    });

    // The address may have changed under an open window: it goes on under the name it has.
    it('looks for terminals under the names the layer gives them', async () => {
        openFolder(AUTHORITY, '/w');
        const read = vi.spyOn(runningTerminals, 'listRunningTerminals').mockResolvedValue({ terminals: [] });
        const { deps } = harness({ layer: fakeLayer({ hostKey: 'me@10.0.0.5:22', workspaceKey: '/w', cwd: '/w', legacy: [{ hostKey: 'box', workspaceKey: '/w' }] }) });

        await deps.list();

        expect(read).toHaveBeenCalledWith(expect.anything(), '/opt/tmux', expect.objectContaining({ hostKeys: ['me@10.0.0.5:22', 'box'] }));
    });
});

describe('runningTerminalsDeps: whether this host has any', () => {
    it.each<[string, TmuxCapability | undefined, string, boolean]>([
        ['tmux found', { available: true }, 'auto', true],
        ['switched off', { available: true }, 'off', false],
        ['no tmux', { available: false, reason: 'not-installed' }, 'auto', false],
        ['Windows', { available: false, reason: 'windows' }, 'on', false],
        ['did not answer the check: ask again', { available: false, reason: 'unreachable' }, 'auto', true],
        ['not connected yet', undefined, 'auto', false],
    ])('%s', (_label, capability, enabled, expected) => {
        configOverrides.set('remote.SSH.tmux.enabled', enabled);
        expect(harness({ capability }).deps.available).toBe(expected);
    });
});

describe('runningTerminalsDeps: opening another folder', () => {
    it('says a folder is gone only when the host said so', async () => {
        const { deps } = harness();
        expect(await deps.folderExists('/srv/api')).toBe(true);
        remoteFiles.set('/srv/now-a-file', '');
        expect(await deps.folderExists('/srv/now-a-file')).toBe(false);
        missingPaths.add('/srv/gone');
        expect(await deps.folderExists('/srv/gone')).toBe(false);

        remoteFsControl.before = () => Promise.reject(new Error('no permission'));
        await expect(deps.folderExists('/srv/api')).rejects.toThrow('no permission');
    });

    it('opens it through this window\'s own authority and leaves word for it', async () => {
        const { deps, focusRequests } = harness();
        const save = vi.spyOn(focusRequests, 'save');

        await deps.saveFocus('code-0123456789-0');
        deps.openFolder('/srv/api', true);

        expect(save).toHaveBeenCalledWith('code-0123456789-0');
        expect(executedCommands).toEqual([{
            command: 'vscode.openFolder',
            args: [{ scheme: 'vscode-remote', authority: AUTHORITY, path: '/srv/api' }, { forceNewWindow: false, forceReuseWindow: true }],
        }]);
    });

    it('knows the windows with a workspace file', () => {
        const { deps, workspaceFileWindows } = harness();
        workspaceFileWindows.note('aaaaaaaa-11111111');
        expect(['aaaaaaaa-11111111', 'aaaaaaaa-22222222'].map(id => deps.isWorkspaceFileWindow(id))).toEqual([true, false]);
    });

    it('logs and shows the log through the extension\'s own', () => {
        const { deps, logger } = harness();
        deps.log('x');
        deps.showLog();
        expect(logger.info).toHaveBeenCalledWith('x');
        expect(logger.show).toHaveBeenCalledTimes(1);
    });
});
