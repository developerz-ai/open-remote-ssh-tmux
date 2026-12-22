import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Log from '../../src/common/logger';
import SSHConfiguration from '../../src/ssh/sshConfig';
import type { AwayLook } from '../../src/tmux/awayCheck';
import { DefaultProfileWriter } from '../../src/tmux/defaultProfile';
import { FallbackTerminalProvider } from '../../src/tmux/fallbackTerminalProvider';
import { TmuxLayerController } from '../../src/tmux/layerController';
import { TerminalProfileRegistration } from '../../src/tmux/profileRegistration';
import type { RawExec } from '../../src/tmux/remoteExec';
import { SLOT_MAPPING_STATE_KEY } from '../../src/tmux/slotMapping';
import { TmuxTerminalProvider } from '../../src/tmux/terminalProvider';
import type { TmuxCapability } from '../../src/tmux/tmuxBootstrap';
import { sessionName } from '../../src/tmux/tmuxSession';
import type { TmuxRemote } from '../../src/tmux/tmuxExec';
import { wireTmuxTerminalLayer, type WireDeps } from '../../src/tmux/wireLayer';
import { configOverrides, executedCommands, inspectOverrides, remoteFiles, terminalEvents, updateCalls, updateControl, window as mockWindow, windowStateEvent, workspace as mockWorkspace } from '../mocks/vscode';
import { memento } from '../support/memento';
import { sshConfigSaying } from '../support/sshConfig';
import { LIVE_SETTINGS } from './layerHarness';
import { terminalOn } from './providerHarness';

// The real wiring against the mock editor: what one attempt registers, what the layer it
// returns does, and that an attempt which fails or is superseded leaves nothing behind.

const AVAILABLE: TmuxCapability = { available: true, version: '3.4', path: '/usr/bin/tmux' };

function harness(capability: TmuxCapability | undefined = AVAILABLE) {
    const owners: unknown[] = [];
    const registration = new TerminalProfileRegistration('tmux', (_id, provider) => {
        owners.push(provider);
        return { dispose: vi.fn() };
    });
    const log = { trace: vi.fn(), info: vi.fn() };
    const remote = {
        getTmuxCapability: vi.fn((): TmuxCapability | undefined => capability),
        getSSHConnection: vi.fn((): ReturnType<TmuxRemote['getSSHConnection']> => undefined),
        getTarget: vi.fn((): ReturnType<WireDeps['remote']['getTarget']> => undefined),
    };
    const defaultProfile = new DefaultProfileWriter(log as unknown as Log, () => 'linux');
    const deps = {
        remote,
        workspaceState: memento(),
        profileRegistration: registration,
        defaultProfile,
        log: log as unknown as Log,
        watchClose: vi.fn<(command: string) => void>(),
        reportRequired: vi.fn(),
        checkLifetime: vi.fn(),
        lookWhileAway: vi.fn((): AwayLook | undefined => undefined),
        takeFocusRequest: vi.fn(async (): Promise<string | undefined> => undefined),
    } satisfies WireDeps;
    const controller = new TmuxLayerController(attempt => wireTmuxTerminalLayer(deps, attempt));
    return { owners, registration, log, defaultProfile, remote, deps, controller };
}

/** Terminal listeners the wiring holds right now. */
const listeners = (): number => terminalEvents.opened.size + terminalEvents.closed.size + windowStateEvent.size;

beforeEach(() => {
    configOverrides.clear();
    inspectOverrides.clear();
    remoteFiles.clear();
    updateCalls.length = 0;
    const dest = Buffer.from(JSON.stringify({ hostName: 'box', user: 'me' })).toString('hex');
    mockWorkspace.workspaceFolders = [{ uri: { scheme: 'vscode-remote', authority: `ssh-remote+${dest}`, path: '/w' } }];
    vi.spyOn(SSHConfiguration, 'loadFromFS').mockResolvedValue(sshConfigSaying({}));
});

afterEach(() => {
    vi.useRealTimers();
    mockWorkspace.workspaceFolders = undefined;
    updateControl.result = undefined;
    vi.restoreAllMocks();
});

describe('wireTmuxTerminalLayer: a wired layer', () => {
    it('owns the profile id, makes it the default and starts the close watch', async () => {
        const { controller, owners, deps, log } = harness();

        const layer = await controller.resolved();

        expect(layer?.identity).toMatchObject({ hostKey: 'me@box:22', workspaceKey: '/w' });
        expect(owners.at(-1)).toBeInstanceOf(TmuxTerminalProvider);
        expect(listeners()).toBe(3);
        expect(updateCalls).toHaveLength(1);
        expect(deps.watchClose).toHaveBeenCalledTimes(1);
        expect(deps.checkLifetime).toHaveBeenCalledExactlyOnceWith('me@box:22');
        expect(log.trace).toHaveBeenCalledWith('Tmux terminal layer wired successfully');
        controller.unwire();
    });

    it('on a reconnect watches the new connection and reconciles, registering nothing again', async () => {
        const { controller, owners, deps } = harness();
        await controller.resolved();
        const initialize = vi.spyOn(TmuxTerminalProvider.prototype, 'initialize');

        await controller.resolved();

        expect(deps.watchClose).toHaveBeenCalledTimes(2);
        expect(initialize).toHaveBeenCalledExactlyOnceWith({ awaitRevive: false });
        expect(owners).toHaveLength(1);
        expect(updateCalls).toHaveLength(1);
        controller.unwire();
    });

    it('names its sessions after the host the window is connected to, and goes on doing so', async () => {
        const { controller, remote } = harness();
        remote.getTarget.mockReturnValue({ hostName: '10.0.0.5', user: 'me', port: 22 });
        const layer = await controller.resolved();
        expect(layer?.identity.hostKey).toBe('me@10.0.0.5:22');

        // Another address for it in the config by now: renaming would lose the tabs' sessions.
        remote.getTarget.mockReturnValue({ hostName: '10.8.0.5', user: 'me', port: 22 });

        expect(await controller.resolved()).toBe(layer);
        controller.unwire();
    });

    describe('when a reconnect finds another tmux', () => {
        /** `[terminals started before, terminals started after]` a reconnect that found `next`. */
        async function reconnectedTo(next: TmuxCapability | undefined) {
            const h = harness();
            const before = await h.controller.resolved();
            h.remote.getTmuxCapability.mockReturnValue(next);
            const after = await h.controller.resolved();
            const provider = h.owners.at(-1);
            h.controller.unwire();
            return { ...h, rebuilt: after !== before, provider };
        }

        it.each<[string, TmuxCapability]>([
            ['somewhere else', { ...AVAILABLE, path: '/opt/bin/tmux' }],
            ['of another version', { ...AVAILABLE, version: '3.5a' }],
        ])('%s: starts terminals with that one', async (_what, next) => {
            const { rebuilt, provider } = await reconnectedTo(next);

            expect(rebuilt).toBe(true);
            expect(provider).toBeInstanceOf(TmuxTerminalProvider);
            expect(provider).toMatchObject({ tmuxPath: next.path, tmuxVersion: next.version });
        });

        // The check can say "none" of a host whose tmux is merely being upgraded; the terminals of
        // this window run there.
        it.each<[string, TmuxCapability | undefined, boolean]>([
            ['that it did not find', { available: false, reason: 'not-installed' }, true],
            ['that is too old', { available: false, reason: 'too-old', version: '2.1' }, true],
            ['that it could not ask for', { available: false, reason: 'unreachable' }, false],
        ])('%s: keeps the layer', async (_what, next, logged) => {
            const { rebuilt, provider, log } = await reconnectedTo(next);

            expect(rebuilt).toBe(false);
            expect(provider).toBeInstanceOf(TmuxTerminalProvider);
            expect(log.info.mock.calls.flat().some(line => line.includes('stay as they are'))).toBe(logged);
        });
    });

    it('restores by the hand-off policy of this moment, not of when the wiring began', async () => {
        const { controller, owners } = harness();
        vi.mocked(SSHConfiguration.loadFromFS).mockImplementation(async () => {
            configOverrides.set('remote.SSH.tmux.handOff', 'never'); // changed while the config is read
            return sshConfigSaying({});
        });

        await controller.resolved();

        expect(owners.at(-1)).toMatchObject({ surveyor: { handOff: 'never' } });
        controller.unwire();
    });

    it('takes changed settings as they are', async () => {
        const { controller } = harness();
        await controller.resolved();
        const configure = vi.spyOn(TmuxTerminalProvider.prototype, 'configure');
        const initialize = vi.spyOn(TmuxTerminalProvider.prototype, 'initialize');

        controller.reconfigure({ ...LIVE_SETTINGS, historyLimit: 7, handOff: 'never' });

        expect(configure).toHaveBeenCalledWith({ historyLimit: 7, handOff: 'never' });
        expect(initialize).toHaveBeenCalledWith({ awaitRevive: false });
        controller.unwire();
    });

    it('a reconcile that fails is logged, whatever started it, and the layer stays', async () => {
        vi.spyOn(TmuxTerminalProvider.prototype, 'initialize').mockRejectedValue(new Error('no answer'));
        const { controller, log, owners } = harness();

        await controller.resolved();
        await controller.resolved();
        controller.reconfigure({ ...LIVE_SETTINGS });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(log.trace.mock.calls.flat().filter(line => line.includes('no answer'))).toEqual([
            'Failed to initialize tmux provider: no answer',
            'Tmux provider refresh failed: no answer',
            'Tmux provider reconfigure failed: no answer',
        ]);
        expect(owners.at(-1)).toBeInstanceOf(TmuxTerminalProvider);
        controller.unwire();
    });

    it('protects the sessions it is about to restore from housekeeping', async () => {
        const { controller } = harness();
        const layer = await controller.resolved();
        vi.spyOn(TmuxTerminalProvider.prototype, 'mappedSessionNames').mockReturnValue(['code-0123456789-0']);

        expect(await layer!.protectedSessions()).toEqual(['code-0123456789-0']);
        controller.unwire();
    });

    it('hands the id back to the plain shell and drops its listeners when disposed', async () => {
        const { controller, owners } = harness();
        await controller.resolved();

        controller.unwire();

        expect(owners.at(-1)).toBeInstanceOf(FallbackTerminalProvider);
        expect(listeners()).toBe(0);
    });
});

describe('wireTmuxTerminalLayer: what changed while the user was away', () => {
    /** Records the order things happen in. The host answers a look when `answer` is called. */
    function watched() {
        const h = harness();
        const order: string[] = [];
        let answer!: () => void;
        const look = { report: vi.fn(() => new Promise<void>(() => { /* the host is slow */ })), answered: Promise.resolve() as Promise<unknown> };
        h.deps.lookWhileAway.mockImplementation(() => {
            order.push('look');
            look.answered = new Promise<void>(resolve => { answer = resolve; });
            return look;
        });
        look.report.mockImplementation(() => {
            order.push('report');
            return new Promise<void>(() => { /* likewise */ });
        });
        h.deps.watchClose.mockImplementation(() => { order.push('watch'); });
        vi.spyOn(TmuxTerminalProvider.prototype, 'initialize').mockImplementation(async () => {
            order.push('restore');
        });
        return { ...h, order, look, answer: () => { order.push('answer'); answer(); } };
    }

    // The new watch withdraws the marks of the last close, which is what the look is after, so it
    // comes last. The restore need not wait for it: it reads the marks of OTHER windows, to see
    // what it may take over, and whether this window's own are still set makes no difference to it.
    it('is asked before the restore starts; only the close watch waits for the answer', async () => {
        const { controller, order, look, answer } = watched();

        expect(await controller.resolved()).toBeDefined();

        expect(order).toEqual(['look', 'report', 'restore']);
        expect(look.report).toHaveBeenCalledWith([{ hostKey: 'me@box:22', workspaceKey: '/w' }, { hostKey: 'box', workspaceKey: '/w' }]);
        answer();
        await vi.waitFor(() => expect(order).toEqual(['look', 'report', 'restore', 'answer', 'watch']));
        controller.unwire();
    });

    it('has the new connection watched without waiting for the default-profile write', async () => {
        updateControl.result = () => new Promise<void>(() => { /* never settles */ });
        const { controller, order, answer } = watched();
        void controller.resolved();
        await vi.waitFor(() => expect(updateCalls).toHaveLength(1));

        answer();

        await vi.waitFor(() => expect(order).toEqual(['look', 'report', 'restore', 'answer', 'watch']));
        controller.unwire();
    });

    it('is asked again on every reconnect, in the same order', async () => {
        const { controller, order, answer } = watched();
        await controller.resolved();
        answer();
        await vi.waitFor(() => expect(order).toContain('watch'));
        order.length = 0;

        await controller.resolved();
        expect(order).toEqual(['look', 'report', 'restore']);
        answer();

        await vi.waitFor(() => expect(order).toEqual(['look', 'report', 'restore', 'answer', 'watch']));
        controller.unwire();
    });

    it('is not asked in a window without a folder', async () => {
        mockWorkspace.workspaceFolders = undefined;
        const { controller, deps } = watched();

        await controller.resolved();

        expect(deps.lookWhileAway).not.toHaveBeenCalled();
    });
});

describe('wireTmuxTerminalLayer: going to a terminal', () => {
    const session = sessionName('me@box:22', '/w', 0);

    afterEach(() => {
        mockWindow.activeTerminal = undefined;
        executedCommands.length = 0;
    });

    /** A wired window with one persistent terminal, as VS Code reports it. */
    async function windowWithTerminal() {
        const { controller } = harness();
        const layer = await controller.resolved();
        const terminal = terminalOn(session);
        terminalEvents.opened.fire(terminal);
        return { controller, layer: layer!, terminal };
    }

    it('shows its tab, which VS Code then has as the active one', async () => {
        const { controller, layer, terminal } = await windowWithTerminal();
        vi.mocked(terminal.show).mockImplementation(() => { mockWindow.activeTerminal = terminal; });

        expect(await layer.goTo(session)).toBe('shown');
        controller.unwire();
    });

    it('asks VS Code itself about a tab that is the active one already', async () => {
        const { controller, layer, terminal } = await windowWithTerminal();
        mockWindow.activeTerminal = terminal;

        expect(await layer.goTo(session)).toBe('shown');
        expect(executedCommands.map(({ command }) => command)).toEqual(['workbench.action.terminal.focus']);
        controller.unwire();
    });

    // Dragged to another window, a tab stays listed here, and showing it does nothing.
    it('does not call it shown when the tab never becomes the active one', async () => {
        const { controller, layer } = await windowWithTerminal();

        expect(await layer.goTo(session)).toBe('unreachable'); // and there is no host to attach it from
        controller.unwire();
    });

    it('does not look for a tab that was closed', async () => {
        const { controller, layer, terminal } = await windowWithTerminal();
        terminalEvents.closed.fire(Object.assign(terminal, { exitStatus: { code: 0, reason: 2 } }));

        expect(await layer.goTo(session)).not.toBe('shown');
        expect(terminal.show).not.toHaveBeenCalled();
        controller.unwire();
    });

    it('brings the one another window asked for to the front, once the restore is under way', async () => {
        const { controller, deps } = harness();
        deps.takeFocusRequest.mockResolvedValue('code-0123456789-3');
        const goTo = vi.spyOn(TmuxTerminalProvider.prototype, 'goTo').mockResolvedValue('gone');

        await controller.resolved();

        expect(goTo).toHaveBeenCalledExactlyOnceWith('code-0123456789-3');
        controller.unwire();
    });

    // Picked in another window while this one is open: VS Code only brings the window to the front.
    it('looks for a request again when the window gets the focus, once it can have arrived', async () => {
        const { controller, deps } = harness();
        await controller.resolved();
        const goTo = vi.spyOn(TmuxTerminalProvider.prototype, 'goTo').mockResolvedValue('shown');
        deps.takeFocusRequest.mockResolvedValue('code-0123456789-3').mockClear();
        vi.useFakeTimers();

        windowStateEvent.fire({ focused: false });
        windowStateEvent.fire({ focused: true });
        await vi.advanceTimersByTimeAsync(100);
        expect(deps.takeFocusRequest).not.toHaveBeenCalled(); // stored in the other window, not here yet
        await vi.advanceTimersByTimeAsync(400);

        expect(goTo).toHaveBeenCalledExactlyOnceWith('code-0123456789-3');

        windowStateEvent.fire({ focused: true });
        controller.unwire();
        await vi.advanceTimersByTimeAsync(1000);
        expect(goTo).toHaveBeenCalledTimes(1); // nothing left to show it
    });

    it('goes nowhere without a request, and only logs one it could not read', async () => {
        const { controller, deps, log } = harness();
        deps.takeFocusRequest.mockRejectedValue(new Error('storage'));
        const goTo = vi.spyOn(TmuxTerminalProvider.prototype, 'goTo');

        expect(await controller.resolved()).toBeDefined();

        expect(goTo).not.toHaveBeenCalled();
        expect(log.trace).toHaveBeenCalledWith('Could not bring the requested terminal to the front: storage');
        controller.unwire();
    });

    it('answers from the provider', async () => {
        const { controller } = harness();
        const layer = await controller.resolved();
        vi.spyOn(TmuxTerminalProvider.prototype, 'goTo').mockResolvedValue('opened');
        vi.spyOn(TmuxTerminalProvider.prototype, 'openSessionNames').mockReturnValue(new Set(['a']));
        vi.spyOn(TmuxTerminalProvider.prototype, 'mappedSessionNames').mockReturnValue(['a', 'b']);

        expect(await layer!.goTo('a')).toBe('opened');
        expect(layer!.openSessions()).toEqual(new Set(['a']));
        expect(layer!.mappedSessions()).toEqual(['a', 'b']);
        controller.unwire();
    });
});

describe('wireTmuxTerminalLayer: which tmux server this window works with', () => {
    // A TMUX_TMPDIR in a login profile picks another tmux server. The terminals, the commands
    // that list and clean up, and the close watch must all be on the one the probe found.
    const SESSION = sessionName('me@box:22', '/w', 0);

    function connected(reply: { stdout: string; stderr: string }) {
        vi.useFakeTimers();
        const exec = vi.fn<RawExec>(async () => reply);
        const h = harness();
        h.remote.getSSHConnection.mockReturnValue({ exec });
        /** A (re)connect that finds `capability`; resolves with the commands it led to. */
        const connect = async (capability: TmuxCapability): Promise<string[]> => {
            h.remote.getTmuxCapability.mockReturnValue(capability);
            exec.mockClear();
            await h.controller.resolved();
            await vi.advanceTimersByTimeAsync(60_000); // past every wait of the restore
            return exec.mock.calls.map(([command]) => command);
        };
        return { ...h, connect };
    }

    it('is the one the connection has now, also when a reconnect finds another', async () => {
        const { connect, deps, owners, controller } = connected({ stdout: '\n__rc=0\n', stderr: '' });

        for (const tmpdir of [undefined, '/run/a', undefined, '/run/b']) {
            const commands = await connect({ ...AVAILABLE, tmpdir });
            const provider = owners[0] as unknown as { tmuxTmpdir(): string | undefined };

            expect(provider.tmuxTmpdir()).toBe(tmpdir);
            expect(commands.length).toBeGreaterThan(0);
            for (const command of [...commands, deps.watchClose.mock.lastCall![0]]) {
                if (tmpdir === undefined) {
                    // The socket recovery reads the variable; only an export would pick a server.
                    expect(command).not.toContain('export TMUX_TMPDIR');
                } else {
                    expect(command).toContain(tmpdir);
                }
            }
        }
        controller.unwire();
    });

    // The probe of a reconnect missed its deadline. The resolver then still says where tmux was.
    it('is the one known before when the probe got no answer', async () => {
        const { connect, controller } = connected({ stdout: '\n__rc=0\n', stderr: '' });
        await connect({ ...AVAILABLE, tmpdir: '/run/a' });

        const commands = await connect({ available: false, reason: 'unreachable', path: '/usr/bin/tmux', tmpdir: '/run/a' });

        expect(commands.length).toBeGreaterThan(0);
        commands.forEach(command => expect(command).toContain('/run/a'));
        controller.unwire();
    });

    it('no terminal is forgotten because a missed probe left no usable tmux to ask', async () => {
        const { connect, deps, controller } = connected({ stdout: '\n__rc=127\n', stderr: 'sh: 1: tmux: not found' });
        await deps.workspaceState.update(SLOT_MAPPING_STATE_KEY, { '0': SESSION });

        await connect(AVAILABLE);
        await connect({ available: false, reason: 'unreachable' });

        expect(deps.workspaceState.get(SLOT_MAPPING_STATE_KEY)).toEqual({ '0': SESSION });
        expect(controller.current!.mappedSessions()).toEqual([SESSION]);
        controller.unwire();
    });
});

describe('wireTmuxTerminalLayer: a gate that is not met wires nothing', () => {
    const OURS = { workspaceValue: 'Persistent Shell' };

    it.each([
        ['switched off', 'off', AVAILABLE],
        ['no tmux under auto', 'auto', { available: false, reason: 'not-installed' }],
        ['no tmux under on', 'on', { available: false, reason: 'windows' }],
    ] as const)('%s: and our stale default profile goes', async (_label, enabled, capability) => {
        configOverrides.set('remote.SSH.tmux.enabled', enabled);
        inspectOverrides.set('terminal.integrated.defaultProfile.linux', OURS);
        const { controller, owners, defaultProfile, deps } = harness(capability);

        expect(await controller.resolved()).toBeUndefined();
        await defaultProfile.retryMissed();

        expect(owners).toHaveLength(0);
        expect(updateCalls.map(({ value }) => value)).toEqual([undefined]);
        expect(deps.reportRequired.mock.calls).toEqual(enabled === 'on' ? [['windows']] : []);
    });

    it('no folder open: likewise', async () => {
        mockWorkspace.workspaceFolders = undefined;
        inspectOverrides.set('terminal.integrated.defaultProfile.linux', OURS);
        const { controller, owners, defaultProfile } = harness();

        expect(await controller.resolved()).toBeUndefined();
        await defaultProfile.retryMissed();

        expect(owners).toHaveLength(0);
        expect(updateCalls).toHaveLength(1);
    });

    it('a remote that did not answer keeps the default profile, and the next connect wires', async () => {
        inspectOverrides.set('terminal.integrated.defaultProfile.linux', OURS);
        const { controller, deps, owners, defaultProfile } = harness({ available: false, reason: 'unreachable' });
        expect(await controller.resolved()).toBeUndefined();
        await defaultProfile.retryMissed();
        expect(updateCalls).toHaveLength(0);

        deps.remote.getTmuxCapability.mockReturnValue(AVAILABLE);

        expect(await controller.resolved()).toBeDefined();
        expect(owners.at(-1)).toBeInstanceOf(TmuxTerminalProvider);
        controller.unwire();
    });
});

describe('wireTmuxTerminalLayer: an attempt that does not land leaves nothing behind', () => {
    // "Off" must take the tmux provider and its terminal listeners down AT ONCE — not when the
    // default-profile write settles (seconds on a first connect, up to 15 s) — or "Persistent
    // Shell" keeps starting tmux sessions after the user disabled it.
    it('switched off during the default-profile write', async () => {
        let finishWrite!: () => void;
        updateControl.result = () => new Promise<void>(resolve => { finishWrite = resolve; });
        const { controller, owners, deps } = harness();
        const wiring = controller.resolved();
        await vi.waitFor(() => expect(updateCalls).toHaveLength(1)); // the write is in flight
        expect(owners.at(-1)).toBeInstanceOf(TmuxTerminalProvider);
        expect(listeners()).toBe(3);

        controller.unwire();

        expect(owners.at(-1)).toBeInstanceOf(FallbackTerminalProvider);
        expect(listeners()).toBe(0);
        finishWrite();
        expect(await wiring).toBeUndefined();
        expect(owners.at(-1)).toBeInstanceOf(FallbackTerminalProvider);
        expect(deps.checkLifetime).not.toHaveBeenCalled();
    });

    it('switched off while the SSH config was read: registers nothing at all', async () => {
        const { controller, owners } = harness();
        const wiring = controller.resolved();
        await Promise.resolve();

        controller.unwire();

        expect(await wiring).toBeUndefined();
        expect(owners).toHaveLength(0);
        expect(listeners()).toBe(0);
        expect(updateCalls).toHaveLength(0);
    });

    it('a throw is logged where the user can find it, and the next connect tries again', async () => {
        const { controller, registration, log } = harness();
        vi.spyOn(registration, 'use').mockImplementationOnce(() => {
            throw new Error('Terminal profile provider "tmux" already registered');
        });

        expect(await controller.resolved()).toBeUndefined();
        expect(listeners()).toBe(0);
        expect(log.info).toHaveBeenCalledWith(expect.stringContaining('already registered'));

        expect(await controller.resolved()).toBeDefined();
        expect(listeners()).toBe(3);
        controller.unwire();
    });
});
