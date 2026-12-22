import { describe, expect, it, vi } from 'vitest';
import { TmuxLayerController, type TmuxTerminalLayer } from '../../src/tmux/layerController';
import { fakeLayer, LIVE_SETTINGS } from './layerHarness';

describe('TmuxLayerController: wire once, refresh on reconnect, rewire/unwire at runtime', () => {
    it('wires on the first resolve, then only refreshes on every later resolve', async () => {
        const layer = fakeLayer();
        const wire = vi.fn(async () => layer);
        const controller = new TmuxLayerController(wire);

        await controller.resolved(); // first connect → wire
        await controller.resolved(); // reconnect → refresh only
        await controller.resolved(); // reconnect → refresh only

        expect(wire).toHaveBeenCalledTimes(1);   // never re-registers
        expect(layer.refresh).toHaveBeenCalledTimes(2);
    });

    // tmux was removed or replaced on the host, or the SSH config names another host by now.
    it('rebuilds a layer that no longer fits what the reconnect found', async () => {
        const layers = [fakeLayer(), undefined, fakeLayer()];
        const [first, , last] = layers;
        const controller = new TmuxLayerController(async () => layers.shift());
        await controller.resolved();
        first!.stillFits.mockReturnValue(false);

        expect(await controller.resolved()).toBeUndefined(); // and nothing can be built on it
        expect(first!.dispose).toHaveBeenCalledTimes(1);
        expect(first!.refresh).not.toHaveBeenCalled();

        expect(await controller.resolved()).toBe(last);
    });

    it('a layer that landed after a reconnect is measured against that one', async () => {
        const stale = fakeLayer();
        stale.stillFits.mockReturnValue(false);
        const lands: Array<(value: TmuxTerminalLayer) => void> = [];
        const controller = new TmuxLayerController(() => new Promise<TmuxTerminalLayer>(resolve => { lands.push(resolve); }));
        const first = controller.resolved();
        await Promise.resolve();
        void controller.resolved(); // the reconnect found something else
        lands[0](stale);
        await vi.waitFor(() => expect(lands).toHaveLength(2));
        const fresh = fakeLayer();
        lands[1](fresh);

        expect(await first).toBe(fresh);
        expect(stale.dispose).toHaveBeenCalledTimes(1);
        expect(stale.refresh).not.toHaveBeenCalled();
    });

    it('retries wiring on a later resolve when the gates were not yet satisfied', async () => {
        const layer = fakeLayer();
        let call = 0;
        const wire = vi.fn(async () => (call++ === 0 ? undefined : layer));
        const controller = new TmuxLayerController(wire);

        await controller.resolved(); // gate failed → no layer retained
        await controller.resolved(); // now wired
        await controller.resolved(); // reconnect → refresh

        expect(wire).toHaveBeenCalledTimes(2);
        expect(layer.refresh).toHaveBeenCalledTimes(1);
    });

    it('a resolve arriving while wiring is in flight joins it instead of wiring twice', async () => {
        const wire = vi.fn(async () => fakeLayer());
        const controller = new TmuxLayerController(wire);

        await Promise.all([controller.resolved(), controller.resolved()]);

        expect(wire).toHaveBeenCalledTimes(1);
    });

    // The attempt in flight planned its restore over the connection that has just been
    // replaced: every probe of that plan failed, and nothing would ever plan again.
    it('a reconnect while wiring is in flight refreshes the layer once it lands', async () => {
        const layer = fakeLayer();
        let land!: (value: TmuxTerminalLayer) => void;
        const wire = vi.fn(() => new Promise<TmuxTerminalLayer>(resolve => {
            land = resolve;
        }));
        const controller = new TmuxLayerController(wire);
        const first = controller.resolved();
        await Promise.resolve();

        const second = controller.resolved(); // the link dropped and came back meanwhile
        expect(layer.refresh).not.toHaveBeenCalled();
        land(layer);

        expect(await first).toBe(layer);
        expect(await second).toBe(layer);
        expect(wire).toHaveBeenCalledTimes(1);
        expect(layer.refresh).toHaveBeenCalledTimes(1);
    });

    it('a reconnect joined by a superseded wiring does not refresh the layer that replaced it', async () => {
        const layer = fakeLayer();
        const lands: Array<(value: TmuxTerminalLayer) => void> = [];
        const controller = new TmuxLayerController(() => new Promise<TmuxTerminalLayer>(resolve => {
            lands.push(resolve);
        }));
        void controller.resolved();
        await Promise.resolve();
        void controller.resolved(); // reconnect
        const rewired = controller.rewire(); // starts on the new connection already
        await Promise.resolve();
        lands[1](layer);
        await rewired;

        expect(controller.current).toBe(layer);
        expect(layer.refresh).not.toHaveBeenCalled();
    });

    it('counts as wired while wiring is in flight', () => {
        const controller = new TmuxLayerController(() => new Promise(() => { /* identity still resolving */ }));
        void controller.resolved();

        expect(controller.wired).toBe(true);
    });

    it('unwire disposes the layer and hands back its identity', async () => {
        const layer = fakeLayer();
        const controller = new TmuxLayerController(async () => layer);
        await controller.resolved();

        expect(controller.unwire()).toBe(layer.identity);
        expect(layer.dispose).toHaveBeenCalledTimes(1);
        expect(controller.wired).toBe(false);
    });

    it('rewire disposes the old layer before building the new one', async () => {
        const first = fakeLayer();
        const second = fakeLayer();
        const layers = [first, second];
        const controller = new TmuxLayerController(async () => layers.shift());
        await controller.resolved();

        await controller.rewire();

        expect(first.dispose).toHaveBeenCalledTimes(1);
        expect(controller.current).toBe(second);
    });

    it('a wiring superseded by unwire is disposed when it lands, never kept', async () => {
        const layer = fakeLayer();
        let land!: (value: TmuxTerminalLayer) => void;
        const controller = new TmuxLayerController(() => new Promise<TmuxTerminalLayer>(resolve => {
            land = resolve;
        }));
        const wiring = controller.resolved();
        await Promise.resolve();

        controller.unwire();
        land(layer);

        expect(await wiring).toBeUndefined();
        expect(layer.dispose).toHaveBeenCalledTimes(1);
        expect(controller.current).toBeUndefined();
    });

    it('a wiring that throws leaves nothing wired and lets the next resolve retry', async () => {
        let call = 0;
        const layer = fakeLayer();
        const controller = new TmuxLayerController(async () => {
            if (call++ === 0) {
                throw new Error('boom');
            }
            return layer;
        });

        expect(await controller.resolved()).toBeUndefined();
        expect(await controller.resolved()).toBe(layer);
    });

    it('tells a wiring when it has been superseded, so it can stop before its side effects', async () => {
        const checks: Array<() => boolean> = [];
        const controller = new TmuxLayerController(attempt => {
            checks.push(() => attempt.stillCurrent());
            return new Promise(() => { /* still wiring */ });
        });
        void controller.resolved();
        await Promise.resolve();
        expect(checks[0]()).toBe(true);

        void controller.rewire();
        await Promise.resolve();

        expect(checks[0]()).toBe(false); // the first attempt is stale
        expect(checks[1]()).toBe(true);
    });

    it('unwire rolls an in-flight attempt back at once, not when the attempt next looks', async () => {
        const rollback = vi.fn();
        const controller = new TmuxLayerController(attempt => {
            attempt.onSuperseded(rollback);
            return new Promise(() => { /* still in the default-profile write */ });
        });
        void controller.resolved();
        await Promise.resolve();
        expect(rollback).not.toHaveBeenCalled();

        controller.unwire();
        controller.unwire();

        expect(rollback).toHaveBeenCalledTimes(1);
    });

    it('a rollback registered by an attempt that is already stale runs at once', async () => {
        let attemptOf!: Parameters<ConstructorParameters<typeof TmuxLayerController>[0]>[0];
        const controller = new TmuxLayerController(attempt => {
            attemptOf = attempt;
            return new Promise(() => { /* still wiring */ });
        });
        void controller.resolved();
        await Promise.resolve();
        controller.unwire();

        const rollback = vi.fn();
        attemptOf.onSuperseded(rollback);

        expect(rollback).toHaveBeenCalledTimes(1);
    });

    it('a landed layer is disposed by a later unwire, never rolled back by its attempt', async () => {
        const layer = fakeLayer();
        const rollback = vi.fn();
        const controller = new TmuxLayerController(async attempt => {
            attempt.onSuperseded(rollback);
            return layer;
        });
        await controller.resolved();

        controller.unwire();

        expect(rollback).not.toHaveBeenCalled();
        expect(layer.dispose).toHaveBeenCalledTimes(1);
    });

    it('a setting handed over while wiring is in flight reaches the layer when it lands', async () => {
        const layer = fakeLayer();
        let land!: (value: TmuxTerminalLayer) => void;
        const controller = new TmuxLayerController(() => new Promise<TmuxTerminalLayer>(resolve => {
            land = resolve;
        }));
        const wiring = controller.resolved();
        await Promise.resolve();

        controller.reconfigure({ ...LIVE_SETTINGS, handOff: 'never' });
        land(layer);
        await wiring;

        expect(layer.reconfigure).toHaveBeenCalledTimes(1);
        expect(layer.reconfigure).toHaveBeenCalledWith(expect.objectContaining({ handOff: 'never' }));
    });

    it('a setting handed over before an unwire is not applied to a later layer', async () => {
        const layer = fakeLayer();
        const controller = new TmuxLayerController(async () => layer);
        void controller.resolved();
        controller.reconfigure({ ...LIVE_SETTINGS, handOff: 'never' });
        controller.unwire();

        await controller.resolved();

        expect(layer.reconfigure).not.toHaveBeenCalled();
    });

    it('idle() waits for a superseded wiring to land (it may still be writing settings)', async () => {
        let land!: (value: TmuxTerminalLayer | undefined) => void;
        const controller = new TmuxLayerController(() => new Promise<TmuxTerminalLayer | undefined>(resolve => {
            land = resolve;
        }));
        void controller.resolved();
        await Promise.resolve();
        controller.unwire();
        let idle = false;
        void controller.idle().then(() => { idle = true; });

        await new Promise(resolve => setTimeout(resolve, 0));
        expect(idle).toBe(false);

        land(undefined);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(idle).toBe(true);
    });
});
