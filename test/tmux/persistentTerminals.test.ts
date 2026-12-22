import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import type { RemoteSSHResolver } from '../../src/authResolver';
import type Log from '../../src/common/logger';
import SSHConfiguration from '../../src/ssh/sshConfig';
import { CLIENT_NONCE_STATE_KEY, resolveClientId } from '../../src/tmux/clientIdentity';
import { FallbackTerminalProvider } from '../../src/tmux/fallbackTerminalProvider';
import { CLOSE_BACKGROUND_TERMINALS, LIFETIME_LEARN_MORE, LIFETIME_WARNING_MESSAGE } from '../../src/tmux/notifications';
import { PersistentTerminals } from '../../src/tmux/persistentTerminals';
import { WATCH_STOPPED_MARKER } from '../../src/tmux/remoteExec';
import { SessionReaper } from '../../src/tmux/sessionReaper';
import { AWAY_SHOW_ACTION } from '../../src/tmux/awayNotice';
import * as runningTerminals from '../../src/tmux/runningTerminals';
import { TmuxTerminalProvider } from '../../src/tmux/terminalProvider';
import type { TmuxCapability } from '../../src/tmux/tmuxBootstrap';
import { sessionName } from '../../src/tmux/tmuxSession';
import {
    clearRegistered, configOverrides, env as mockEnv, inspectOverrides, messageResponses, openedUrls, registered, remoteFiles, shownMessages,
    updateCalls, updateControl, workspace as mockWorkspace, workspaceEvents,
} from '../mocks/vscode';
import { memento } from '../support/memento';
import { sshConfigSaying } from '../support/sshConfig';

// The parts put together over a stand-in for the resolver: what a connect, a reconnect, a
// setting change, a dropped link and the kill command lead to in the window as a whole.

const AVAILABLE: TmuxCapability = { available: true, version: '3.4', path: '/usr/bin/tmux' };
const SESSIONS = { identities: [{ hostKey: 'me@box:22', workspaceKey: '/w' }, { hostKey: 'box', workspaceKey: '/w' }] };

type Exec = (command: string) => Promise<{ stdout: string; stderr: string }>;

function harness(over: { capability?: TmuxCapability; exec?: Exec } = {}) {
    const connection = { exec: vi.fn<Exec>(over.exec ?? (() => Promise.reject(new Error('SSH connection is closed')))) };
    const remote: { capability: TmuxCapability | undefined; connection: typeof connection | undefined } = {
        capability: 'capability' in over ? over.capability : AVAILABLE,
        connection,
    };
    const resolver = {
        getSSHConnection: () => remote.connection,
        getTmuxCapability: () => remote.capability,
        getTarget: () => undefined,
        getRemotePlatform: () => 'linux',
        getAuthority: () => 'ssh-remote+me@box',
    } as unknown as RemoteSSHResolver;
    const log = { trace: vi.fn(), info: vi.fn(), error: vi.fn() };
    // The window's id is random and is part of the commands sent: fixed here.
    const workspaceState = memento();
    void workspaceState.update(CLIENT_NONCE_STATE_KEY, '01234567');
    const context = { workspaceState, globalState: memento() } as unknown as vscode.ExtensionContext;
    const closeSessions = vi.fn(async () => undefined);
    const showTerminal = vi.fn<(session?: string) => Promise<void>>(async () => undefined);
    const terminals = new PersistentTerminals(context, resolver, log as unknown as Log, closeSessions, showTerminal);
    return { terminals, remote, exec: connection.exec, log, context, closeSessions, showTerminal };
}

const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
/** Change `remote.SSH.tmux.enabled` the way the Settings editor does. */
const setEnabled = (value: string): void => {
    configOverrides.set('remote.SSH.tmux.enabled', value);
    workspaceEvents.configuration.fire({ affectsConfiguration: section => section === 'remote.SSH.tmux' });
};

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => void unhandled.push(reason);

beforeEach(() => {
    clearRegistered();
    configOverrides.clear();
    inspectOverrides.clear();
    remoteFiles.clear();
    updateCalls.length = 0;
    updateControl.result = undefined;
    openedUrls.length = 0;
    Object.values(shownMessages).forEach(list => { list.length = 0; });
    messageResponses.information = undefined;
    messageResponses.warning = undefined;
    mockWorkspace.workspaceFolders = [{ uri: { scheme: 'vscode-remote', authority: 'ssh-remote+me@box', path: '/w' } }];
    vi.spyOn(SSHConfiguration, 'loadFromFS').mockResolvedValue(sshConfigSaying({}));
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
    vi.useRealTimers();
    await settle();
    process.off('unhandledRejection', onUnhandled);
    mockWorkspace.workspaceFolders = undefined;
    mockWorkspace.workspaceFile = undefined;
    vi.restoreAllMocks();
    expect(unhandled).toEqual([]);
});

describe('PersistentTerminals: from activation to a wired window', () => {
    it('offers a plain shell under the profile until a connect wires the real one', async () => {
        const { terminals } = harness();

        terminals.start();
        expect(registered.profileProviders.get('tmux')).toBeInstanceOf(FallbackTerminalProvider);

        terminals.resolved();
        await vi.waitFor(() => expect(registered.profileProviders.get('tmux')).toBeInstanceOf(TmuxTerminalProvider));

        terminals.dispose();
        expect(registered.profileProviders.size).toBe(0);
    });

    it('starts without the profile when another extension owns its id', () => {
        registered.profileProviders.set('tmux', {});
        const { terminals, log } = harness();

        terminals.start();

        expect(log.error).toHaveBeenCalledTimes(1);
        setEnabled('off'); // still following settings
        expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('settings changed'));
        terminals.dispose();
    });

    it('says once per window that a required tmux is missing, however often it reconnects', async () => {
        configOverrides.set('remote.SSH.tmux.enabled', 'on');
        const { terminals } = harness({ capability: { available: false, reason: 'too-old' } });
        terminals.start();

        terminals.resolved();
        await settle();
        terminals.resolved();
        await settle();

        expect(shownMessages.error).toEqual([[expect.stringContaining('too old')]]);
        terminals.dispose();
    });
});

describe('PersistentTerminals: housekeeping at every connect', () => {
    it('protects this window\'s sessions and uses the configured age', async () => {
        const reap = vi.spyOn(SessionReaper.prototype, 'reap').mockResolvedValue({ killed: 0, orphansKept: 0, orphansTotal: 0 });
        vi.spyOn(TmuxTerminalProvider.prototype, 'mappedSessionNames').mockReturnValue(['code-0123456789-0']);
        const { terminals } = harness();
        terminals.start();

        terminals.resolved();

        await vi.waitFor(() => expect(reap).toHaveBeenCalledExactlyOnceWith({ protect: ['code-0123456789-0'] }));
        terminals.dispose();
    });

    it('runs with persistent terminals off too, and not when reapOnConnect is off', async () => {
        const reap = vi.spyOn(SessionReaper.prototype, 'reap').mockResolvedValue({ killed: 0, orphansKept: 0, orphansTotal: 0 });
        configOverrides.set('remote.SSH.tmux.enabled', 'off');
        const { terminals } = harness();
        terminals.start();

        terminals.resolved();
        await vi.waitFor(() => expect(reap).toHaveBeenCalledExactlyOnceWith({ protect: [] }));
        configOverrides.set('remote.SSH.tmux.reapOnConnect', false);
        terminals.resolved();
        await settle();

        expect(reap).toHaveBeenCalledTimes(1);
        terminals.dispose();
    });

    it('a pass that fails is only logged', async () => {
        vi.spyOn(SessionReaper.prototype, 'reap').mockRejectedValue(new Error('boom'));
        const { terminals, log } = harness();
        terminals.start();

        terminals.resolved();

        await vi.waitFor(() => expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('housekeeping failed: boom')));
        terminals.dispose();
    });
});

describe('PersistentTerminals: switched off while connected', () => {
    async function wiredHarness() {
        vi.spyOn(SessionReaper.prototype, 'reap').mockResolvedValue({ killed: 0, orphansKept: 0, orphansTotal: 0 });
        const h = harness();
        h.terminals.start();
        h.terminals.resolved();
        await vi.waitFor(() => expect(h.log.trace).toHaveBeenCalledWith('Tmux terminal layer wired successfully'));
        return h;
    }

    it('offers to close what still runs, through the kill command\'s own path', async () => {
        const { terminals, closeSessions } = await wiredHarness();
        vi.spyOn(SessionReaper.prototype, 'countWorkspaceSessions').mockResolvedValue(2);
        messageResponses.information = CLOSE_BACKGROUND_TERMINALS;
        inspectOverrides.set('terminal.integrated.defaultProfile.linux', { workspaceValue: 'Persistent Shell' });

        setEnabled('off');

        await vi.waitFor(() => expect(closeSessions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(SESSIONS)));
        expect(registered.profileProviders.get('tmux')).toBeInstanceOf(FallbackTerminalProvider);
        expect(updateCalls.at(-1)?.value).toBeUndefined(); // our default profile went too
        terminals.dispose();
    });

    it('and on again: wired again', async () => {
        const { terminals } = await wiredHarness();
        vi.spyOn(SessionReaper.prototype, 'countWorkspaceSessions').mockResolvedValue(0);
        setEnabled('off');
        await settle();

        setEnabled('auto');

        await vi.waitFor(() => expect(registered.profileProviders.get('tmux')).toBeInstanceOf(TmuxTerminalProvider));
        terminals.dispose();
    });
});

describe('PersistentTerminals: sessionsToClose (the kill command)', () => {
    it('covers every identity of this workspace, wired or not', async () => {
        const { terminals } = harness();
        expect(await terminals.sessionsToClose()).toMatchObject(SESSIONS);

        terminals.start();
        terminals.resolved();
        await vi.waitFor(() => expect(registered.profileProviders.get('tmux')).toBeInstanceOf(TmuxTerminalProvider));
        expect(await terminals.sessionsToClose()).toMatchObject(SESSIONS);
        terminals.dispose();
    });

    it.each(['windows', 'not-installed'] as const)('is nothing where there can be none (%s)', async (reason) => {
        expect(await harness({ capability: { available: false, reason } }).terminals.sessionsToClose()).toBeUndefined();
    });

    it('is nothing without a folder of ours', async () => {
        mockWorkspace.workspaceFolders = undefined;
        expect(await harness().terminals.sessionsToClose()).toBeUndefined();
    });
});

describe('PersistentTerminals: a host that ends processes at logout', () => {
    it('warns once and opens the troubleshooting entry', async () => {
        messageResponses.warning = LIFETIME_LEARN_MORE;
        const { terminals } = harness({ exec: async () => ({ stdout: 'KillUserProcesses=yes\nLinger=no\n\n__rc=0\n', stderr: '' }) });
        terminals.start();

        terminals.resolved();

        await vi.waitFor(() => expect(openedUrls).toHaveLength(1));
        expect(shownMessages.warning).toEqual([[LIFETIME_WARNING_MESSAGE, LIFETIME_LEARN_MORE]]);
        terminals.dispose();
    });
});

describe('PersistentTerminals: what changed while the user was away', () => {
    const NOW = 10_000;
    const nameOf = (slot: number): string => sessionName('me@box:22', '/w', slot);
    /** `npm` was running when this window closed ten minutes ago; it is back at the prompt. */
    const finished = (slot: number): runningTerminals.RunningTerminal => ({
        session: nameOf(slot), slot, program: 'bash', programAtClose: 'npm', createdAt: 1, lastOutputAt: NOW - 300,
        lastInputAt: NOW - 900, attached: false, owner: 'me', closedBy: { client: 'me', at: NOW - 600 },
    });

    async function shown(...terminalsOnHost: runningTerminals.RunningTerminal[]) {
        vi.spyOn(runningTerminals, 'listRunningTerminals').mockResolvedValue({ now: NOW, terminals: terminalsOnHost });
        messageResponses.information = AWAY_SHOW_ACTION;
        const h = harness({ exec: async () => ({ stdout: '\n__rc=0\n', stderr: '' }) });
        h.terminals.start();
        h.terminals.resolved();
        await vi.waitFor(() => expect(h.terminals.layer).toBeDefined());
        await vi.waitFor(() => expect(shownMessages.information.length).toBeGreaterThan(0));
        await settle();
        return h;
    }

    it('says so once and "Show" goes to the terminal', async () => {
        const { terminals, showTerminal } = await shown(finished(1));

        expect(shownMessages.information).toEqual([['npm finished while you were away.', 'Show']]);
        expect(showTerminal).toHaveBeenCalledExactlyOnceWith(nameOf(1));
        terminals.dispose();
    });

    // A folder's first connect: the default-profile write holds the layer back for seconds.
    it('going to a terminal waits for a layer that is still landing', async () => {
        let land!: () => void;
        updateControl.result = () => new Promise<void>(resolve => { land = resolve; });
        const goTo = vi.spyOn(TmuxTerminalProvider.prototype, 'goTo').mockResolvedValue('shown');
        const { terminals } = harness();
        terminals.start();
        terminals.resolved();
        await vi.waitFor(() => expect(updateCalls).toHaveLength(1));

        const going = terminals.goTo(nameOf(0));
        await settle();
        expect(goTo).not.toHaveBeenCalled();
        land();

        expect(await going).toBe('shown');
        terminals.dispose();
        expect(await terminals.goTo(nameOf(0))).toBe('unreachable');
    });

    it('"Show" opens the list when it is about several', async () => {
        const { terminals, showTerminal } = await shown(finished(1), finished(2));

        expect(showTerminal).toHaveBeenCalledExactlyOnceWith(undefined);
        terminals.dispose();
    });

    describe('over the life of a window', () => {
        /** A window on a host that answers everything and lets a connection go when told to. */
        async function window(awayNotice = true) {
            vi.useFakeTimers();
            configOverrides.set('remote.SSH.tmux.awayNotice', awayNotice);
            configOverrides.set('remote.SSH.tmux.reapOnConnect', false);
            let end: ((stdout?: string) => void) | undefined;
            const h = harness({
                exec: command => command.includes(WATCH_STOPPED_MARKER)
                    ? new Promise(resolve => { end = (stdout = '') => resolve({ stdout, stderr: '' }); })
                    : Promise.resolve({ stdout: '\n__rc=0\n', stderr: '' }),
            });
            h.terminals.start();
            /** (Re)connect; resolves with the commands that took. */
            const connect = async (): Promise<string[]> => {
                h.remote.connection = { exec: h.exec }; // a new one, as every reconnect brings
                h.exec.mockClear();
                h.terminals.resolved();
                await vi.advanceTimersByTimeAsync(60_000); // past every wait of the restore
                expect(h.terminals.layer).toBeDefined();
                return h.exec.mock.calls.map(([command]) => command);
            };
            await connect();
            return { ...h, connect, drop: (said?: string) => { end!(said); }, pass: (minutes: number) => vi.advanceTimersByTimeAsync(minutes * 60_000) };
        }
        const looked = (commands: string[]): boolean => commands[0].includes('__pane');

        // The price of the notice: one command, on a channel of its own, sent first and waited for
        // by nobody.
        it('costs one more command per connect after an absence, sent before all the others', async () => {
            async function commandsPerConnect(awayNotice: boolean): Promise<string[][]> {
                const { terminals, connect, drop, exec, pass } = await window(awayNotice);
                const first = exec.mock.calls.map(([command]) => command);
                drop();
                await pass(6);
                const second = await connect();
                terminals.dispose();
                return [first, second];
            }

            const without = await commandsPerConnect(false);
            const withNotice = await commandsPerConnect(true);

            expect(without.map(commands => commands.length)).toEqual([3, 2]);
            withNotice.forEach((commands, connect) => {
                expect(looked(commands)).toBe(true);
                // The same ones; only the close watch comes later, once the look has its answer.
                expect(commands.slice(1).sort()).toEqual([...without[connect]].sort());
            });
        });

        // The host marks the terminals of a live window as left behind when it gives up on the
        // connection from before a change of network.
        it('does not look after a blip, whenever the old connection ends', async () => {
            const { terminals, connect, drop, pass } = await window();

            drop();
            expect(looked(await connect())).toBe(false);
            await pass(120);
            drop();
            expect(looked(await connect())).toBe(false);

            await pass(120);
            expect(looked(await connect())).toBe(false); // nor when it saw no connection end
            terminals.dispose();
        });

        it('an old connection that ends beside the new one is no loss', async () => {
            const { terminals, remote, exec, connect, drop, pass } = await window();
            remote.connection = { exec };

            drop();
            await pass(30);

            expect(looked(await connect())).toBe(false);
            terminals.dispose();
        });

        // A server that runs one command at a time: the watch gives way to the terminals.
        it('a watch told to stop is no loss either', async () => {
            const { terminals, log, connect, drop, pass } = await window();

            drop(`${WATCH_STOPPED_MARKER}\n`);
            await pass(30);

            expect(looked(await connect())).toBe(false);
            expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('nothing watches for this window closing'));
            terminals.dispose();
        });
    });

    it('is not even asked about with the setting off', async () => {
        configOverrides.set('remote.SSH.tmux.awayNotice', false);
        const read = vi.spyOn(runningTerminals, 'listRunningTerminals');
        const { terminals } = harness();
        terminals.start();

        terminals.resolved();
        await vi.waitFor(() => expect(terminals.layer).toBeDefined());

        expect(read).not.toHaveBeenCalled();
        terminals.dispose();
    });
});

// Between a dropped link and the next resolve the window still holds the old connection, which
// refuses every command at once (`harness`'s default). Nothing may be lost for good to that.
describe('PersistentTerminals: the link drops while the layer is being wired', () => {
    it('lands anyway, and the reconnect restores the terminals and starts the close watch', async () => {
        const initialize = vi.spyOn(TmuxTerminalProvider.prototype, 'initialize');
        const { terminals, remote, log } = harness();
        terminals.start();
        terminals.resolved();
        await vi.waitFor(() => expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('close watch failed: SSH connection is closed')));
        expect(registered.profileProviders.get('tmux')).toBeInstanceOf(TmuxTerminalProvider);
        initialize.mockClear();

        const exec = vi.fn<Exec>(async () => ({ stdout: '\n__rc=0\n', stderr: '' }));
        remote.connection = { exec };
        terminals.resolved();
        await settle();

        expect(initialize).toHaveBeenCalledExactlyOnceWith({ awaitRevive: false });
        expect(exec.mock.calls.length).toBeGreaterThan(0);
        terminals.dispose();
    });

    it('the kill command then reports a failure rather than "nothing to kill"', async () => {
        const target = await harness().terminals.sessionsToClose();

        expect(await target?.reaper.killWorkspaceSessions(target.identities)).toBeUndefined();
    });
});

// After a connect that failed there is no connection at all until one succeeds.
describe('PersistentTerminals: with no connection', () => {
    function disconnected() {
        const h = harness();
        h.remote.connection = undefined;
        return h;
    }

    it('the kill command fails and says so: the sessions are out of reach, not gone', async () => {
        const { terminals } = disconnected();

        const target = await terminals.sessionsToClose();

        expect(target).toMatchObject(SESSIONS);
        expect(await target!.reaper.killWorkspaceSessions(target!.identities)).toBeUndefined();
    });

    it('nothing else throws, and the next connect that succeeds sets everything up', async () => {
        const { terminals, remote, log, exec } = disconnected();
        terminals.start();
        setEnabled('off');
        setEnabled('auto'); // rewires against no connection
        await vi.waitFor(() => expect(terminals.layer).toBeDefined());
        expect(exec).not.toHaveBeenCalled();

        exec.mockResolvedValue({ stdout: '\n__rc=0\n', stderr: '' });
        remote.connection = { exec };
        terminals.resolved();
        await settle();

        expect(exec).toHaveBeenCalled();
        expect(log.error).not.toHaveBeenCalled();
        terminals.dispose();
    });
});

describe('PersistentTerminals: a window with a workspace file', () => {
    it('is noted for the other windows of this machine; one with a folder is not', () => {
        const folder = harness();
        folder.terminals.resolved();
        expect(folder.terminals.workspaceFileWindows.has(resolveClientId(mockEnv.machineId, folder.context.workspaceState))).toBe(false);

        mockWorkspace.workspaceFile = { scheme: 'vscode-remote', authority: 'ssh-remote+me@box', path: '/w/x.code-workspace' };
        const file = harness();
        file.terminals.resolved();
        expect(file.terminals.workspaceFileWindows.has(resolveClientId(mockEnv.machineId, file.context.workspaceState))).toBe(true);
        folder.terminals.dispose();
        file.terminals.dispose();
    });
});
