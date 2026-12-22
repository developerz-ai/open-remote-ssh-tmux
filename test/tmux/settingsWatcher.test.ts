import { describe, expect, it, vi } from 'vitest';
import { TmuxLayerController, type TmuxTerminalLayer } from '../../src/tmux/layerController';
import { decideSettingsChange, watchTmuxLayerInputs } from '../../src/tmux/settingsWatcher';
import type { TmuxSessionContext } from '../../src/tmux/terminalProvider';
import type { TmuxSettings } from '../../src/tmux/tmuxSettings';
import { fakeLayer } from './layerHarness';

// Changing a `remote.SSH.tmux.*` setting used to do nothing until a reload — and turning the
// feature off left this workspace's sessions running where nothing would ever show them
// again. The watcher's decision is pure: old settings, new settings, and whether the layer is
// wired now, in; one action out.

const BASE: TmuxSettings = {
    enabled: 'auto',
    historyLimit: 50000,
    handOff: 'auto',
    setDefaultProfile: true,
    reapOnConnect: true,
    orphanMaxAgeDays: 14,
    awayNotice: true,
};
const withChange = (over: Partial<TmuxSettings>): TmuxSettings => ({ ...BASE, ...over });

describe('decideSettingsChange', () => {
    it('nothing changed → none', () => {
        expect(decideSettingsChange(BASE, BASE, true)).toBe('none');
        expect(decideSettingsChange(BASE, BASE, false)).toBe('none');
    });

    describe('enabled', () => {
        it('turned off while wired → offer-cleanup (unwire, offer to close what still runs)', () => {
            expect(decideSettingsChange(BASE, withChange({ enabled: 'off' }), true)).toBe('offer-cleanup');
            expect(decideSettingsChange(withChange({ enabled: 'on' }), withChange({ enabled: 'off' }), true)).toBe('offer-cleanup');
        });

        it('turned off while not wired → none (nothing of ours is live here)', () => {
            expect(decideSettingsChange(BASE, withChange({ enabled: 'off' }), false)).toBe('none');
        });

        it('turned back on without a reload → rewire', () => {
            expect(decideSettingsChange(withChange({ enabled: 'off' }), BASE, false)).toBe('rewire');
            expect(decideSettingsChange(withChange({ enabled: 'off' }), withChange({ enabled: 'on' }), false)).toBe('rewire');
        });

        it('auto ↔ on while not wired → rewire (on must surface "tmux is required" now)', () => {
            expect(decideSettingsChange(BASE, withChange({ enabled: 'on' }), false)).toBe('rewire');
            expect(decideSettingsChange(withChange({ enabled: 'on' }), BASE, false)).toBe('rewire');
        });

        it('auto ↔ on while wired → none (tmux is there; the layer stays as it is)', () => {
            expect(decideSettingsChange(BASE, withChange({ enabled: 'on' }), true)).toBe('none');
            expect(decideSettingsChange(withChange({ enabled: 'on' }), BASE, true)).toBe('none');
        });

        it('off wins over any other change in the same edit', () => {
            expect(decideSettingsChange(BASE, withChange({ enabled: 'off', historyLimit: 1 }), true)).toBe('offer-cleanup');
        });

        it('a turn-on wins over any other change in the same edit', () => {
            expect(decideSettingsChange(withChange({ enabled: 'off' }), withChange({ historyLimit: 1 }), false)).toBe('rewire');
        });
    });

    describe('settings a live layer takes as they are (refresh)', () => {
        it.each([
            ['historyLimit', { historyLimit: 1000 }],
            ['handOff', { handOff: 'never' as const }],
            ['setDefaultProfile', { setDefaultProfile: false }],
        ])('%s while wired → refresh', (_, over) => {
            expect(decideSettingsChange(BASE, withChange(over), true)).toBe('refresh');
        });

        it.each([
            ['historyLimit', { historyLimit: 1000 }],
            ['handOff', { handOff: 'never' as const }],
        ])('%s while not wired → none (read when the layer wires)', (_, over) => {
            expect(decideSettingsChange(BASE, withChange(over), false)).toBe('none');
        });
    });

    describe('settings read at every (re)connect', () => {
        it.each([
            ['reapOnConnect', { reapOnConnect: false }],
            ['orphanMaxAgeDays', { orphanMaxAgeDays: 0 }],
            ['awayNotice', { awayNotice: false }],
        ])('%s → none, wired or not (the next housekeeping pass reads it)', (_, over) => {
            expect(decideSettingsChange(BASE, withChange(over), true)).toBe('none');
            expect(decideSettingsChange(BASE, withChange(over), false)).toBe('none');
        });
    });
});

describe('watchTmuxLayerInputs (05 b/h: settings and folder changes without a reload)', () => {
    const SETTINGS: TmuxSettings = {
        enabled: 'auto', historyLimit: 50000, reapOnConnect: true, handOff: 'auto', setDefaultProfile: true, orphanMaxAgeDays: 14, awayNotice: true,
    };

    function harness(over: { identity?: TmuxSessionContext | undefined; connected?: boolean; wire?: () => Promise<TmuxTerminalLayer | undefined> } = {}) {
        let configListener: ((e: { affectsConfiguration(section: string): boolean }) => void) | undefined;
        let foldersListener: (() => void) | undefined;
        const configSub = { dispose: vi.fn() };
        const foldersSub = { dispose: vi.fn() };
        const layer = fakeLayer();
        const controller = new TmuxLayerController(over.wire ?? (async () => layer));
        let settings = SETTINGS;
        const reactions = {
            controller,
            readSettings: () => settings,
            connected: () => over.connected ?? true,
            currentIdentity: vi.fn(async () => ('identity' in over ? over.identity : layer.identity)),
            clearDefaultProfile: vi.fn(),
            offerCleanup: vi.fn<(identity: TmuxSessionContext, stillOff: () => boolean) => Promise<void>>(async () => undefined),
            log: { trace: vi.fn() },
        };
        const watcher = watchTmuxLayerInputs({
            onDidChangeConfiguration: listener => {
                configListener = listener;
                return configSub;
            },
            onDidChangeWorkspaceFolders: listener => {
                foldersListener = listener;
                return foldersSub;
            },
        }, reactions);
        const change = (next: Partial<TmuxSettings>, section = 'remote.SSH.tmux'): void => {
            settings = { ...settings, ...next };
            configListener!({ affectsConfiguration: (s: string) => section.startsWith(s) || s.startsWith(section) });
        };
        return { watcher, layer, controller, reactions, change, configSub, foldersSub, folders: () => foldersListener!() };
    }
    const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

    it('subscribes to both events and releases both on dispose', () => {
        const { watcher, configSub, foldersSub } = harness();

        watcher.dispose();

        expect(configSub.dispose).toHaveBeenCalledTimes(1);
        expect(foldersSub.dispose).toHaveBeenCalledTimes(1);
    });

    it('ignores configuration changes outside remote.SSH.tmux', async () => {
        const { controller, change, layer } = harness();
        await controller.resolved();

        change({ historyLimit: 1 }, 'editor.fontSize');

        expect(layer.reconfigure).not.toHaveBeenCalled();
    });

    it('turning persistent terminals off unwires, clears our default profile and offers cleanup', async () => {
        const { controller, change, layer, reactions } = harness();
        await controller.resolved();

        change({ enabled: 'off' });
        await settle();

        expect(layer.dispose).toHaveBeenCalledTimes(1);
        expect(reactions.clearDefaultProfile).toHaveBeenCalledTimes(1);
        expect(reactions.offerCleanup).toHaveBeenCalledWith(layer.identity, expect.any(Function));
    });

    it('tells the cleanup offer when they were turned back on while it was still up', async () => {
        const { controller, change, reactions } = harness();
        await controller.resolved();
        change({ enabled: 'off' });
        await settle();
        const stillOff = reactions.offerCleanup.mock.calls[0][1];
        expect(stillOff()).toBe(true);

        change({ enabled: 'auto' });

        expect(stillOff()).toBe(false);
    });

    // No tmux on the host any more, say: nothing is wired, but the setting is on.
    it('also when turning them back on wired nothing', async () => {
        const layers = [fakeLayer(), undefined];
        const { controller, change, reactions } = harness({ wire: async () => layers.shift() });
        await controller.resolved();
        change({ enabled: 'off' });
        await settle();
        const stillOff = reactions.offerCleanup.mock.calls[0][1];

        change({ enabled: 'auto' });
        await settle();

        expect(controller.wired).toBe(false);
        expect(stillOff()).toBe(false);
    });

    it('turning them off and on again without wiring anything: no clear and no offer', async () => {
        const { controller, change, reactions } = harness({ wire: async () => undefined });
        void controller.resolved(); // still wiring

        change({ enabled: 'off' });
        change({ enabled: 'auto' });
        await settle();

        expect(controller.wired).toBe(false);
        expect(reactions.clearDefaultProfile).not.toHaveBeenCalled();
        expect(reactions.offerCleanup).not.toHaveBeenCalled();
    });

    it('turning them off while wiring is in flight clears our default only once that wiring has landed', async () => {
        let land!: (value: TmuxTerminalLayer) => void;
        const { controller, change, reactions } = harness({ wire: () => new Promise<TmuxTerminalLayer>(resolve => {
            land = resolve;
        }) });
        void controller.resolved();
        await Promise.resolve();

        change({ enabled: 'off' });
        await settle();
        // The in-flight attempt may still be writing the default profile: clearing now would
        // see nothing to clear, and its write would land afterwards and stay.
        expect(reactions.clearDefaultProfile).not.toHaveBeenCalled();

        land(fakeLayer());
        await settle();

        expect(reactions.clearDefaultProfile).toHaveBeenCalledTimes(1);
        // No layer landed to name the sessions, so the offer is made for the current folder's.
        expect(reactions.currentIdentity).toHaveBeenCalled();
        expect(reactions.offerCleanup).toHaveBeenCalledTimes(1);
    });

    it('turned back on before the in-flight wiring landed: no clear and no offer (the new layer owns both)', async () => {
        const lands: Array<(value: TmuxTerminalLayer) => void> = [];
        const { controller, change, reactions } = harness({ wire: () => new Promise<TmuxTerminalLayer>(resolve => {
            lands.push(resolve);
        }) });
        void controller.resolved();
        await Promise.resolve();

        change({ enabled: 'off' });
        change({ enabled: 'auto' });
        await settle();
        lands.forEach(land => land(fakeLayer()));
        await settle();

        expect(reactions.clearDefaultProfile).not.toHaveBeenCalled();
        expect(reactions.offerCleanup).not.toHaveBeenCalled();
        expect(controller.wired).toBe(true);
    });

    it('a live setting changed while wiring is in flight is applied when the layer lands', async () => {
        const layer = fakeLayer();
        let land!: (value: TmuxTerminalLayer) => void;
        const { controller, change } = harness({ wire: () => new Promise<TmuxTerminalLayer>(resolve => {
            land = resolve;
        }) });
        const wiring = controller.resolved();
        await Promise.resolve();

        change({ handOff: 'never' });
        land(layer);
        await wiring;

        expect(layer.reconfigure).toHaveBeenCalledWith(expect.objectContaining({ handOff: 'never' }));
    });

    it('turning them back on without a reload wires again', async () => {
        const { controller, change } = harness();
        await controller.resolved();
        change({ enabled: 'off' });

        change({ enabled: 'auto' });
        await settle();

        expect(controller.wired).toBe(true);
    });

    it('does not wire on a turn-on before the window is connected (the resolve will)', async () => {
        const { controller, change } = harness({ connected: false });
        change({ enabled: 'off' });

        change({ enabled: 'auto' });

        expect(controller.wired).toBe(false);
    });

    it('a live setting is handed to the wired layer', async () => {
        const { controller, change, layer } = harness();
        await controller.resolved();

        change({ historyLimit: 1234 });

        expect(layer.reconfigure).toHaveBeenCalledWith(expect.objectContaining({ historyLimit: 1234 }));
    });

    it('a folder change that keeps the identity changes nothing', async () => {
        const { controller, layer, folders } = harness();
        await controller.resolved();

        folders();
        await settle();

        expect(layer.dispose).not.toHaveBeenCalled();
    });

    it('a folder change that moves the identity rewires the layer onto it', async () => {
        const { controller, layer, folders, reactions } = harness({ identity: { hostKey: 'dev@h:22', workspaceKey: '/other', cwd: '/other' } });
        await controller.resolved();

        folders();
        await settle();

        expect(reactions.currentIdentity).toHaveBeenCalled();
        expect(layer.dispose).toHaveBeenCalledTimes(1);
        expect(controller.wired).toBe(true);
    });

    it('a folder change before anything is wired is left to the connect that wires it', async () => {
        const { folders, reactions } = harness();

        folders();
        await settle();

        expect(reactions.currentIdentity).not.toHaveBeenCalled();
    });

    it('a folder change does nothing to a layer that went away while the identity was read', async () => {
        const { controller, folders, reactions } = harness({ identity: undefined });
        await controller.resolved();
        folders();
        controller.unwire();
        await settle();

        expect(reactions.currentIdentity).toHaveBeenCalledTimes(1);
        expect(reactions.clearDefaultProfile).not.toHaveBeenCalled();
    });

    it('a folder change that leaves no folder unwires (no stale identity)', async () => {
        const { controller, layer, folders, reactions } = harness({ identity: undefined });
        await controller.resolved();

        folders();
        await settle();

        expect(layer.dispose).toHaveBeenCalledTimes(1);
        expect(reactions.clearDefaultProfile).toHaveBeenCalledTimes(1);
        expect(controller.wired).toBe(false);
    });
});
