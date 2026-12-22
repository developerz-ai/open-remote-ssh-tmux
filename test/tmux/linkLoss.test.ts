import { afterEach, describe, expect, it, vi } from 'vitest';
import { LINK_LOSS_STATE_KEY, LinkLoss } from '../../src/tmux/linkLoss';
import { memento } from '../support/memento';

const MINUTE = 60_000;

/** One window: its clock, its open terminals, and time passing the way a machine lives it. */
function machine(state = memento()) {
    const clock = { now: 1_000 * MINUTE };
    const open = new Set(['code-0123456789-0']);
    const link = new LinkLoss({ state, openSessions: () => open, now: () => clock.now });
    return {
        link, state, open, clock,
        /** The machine is on for `minutes`. */
        awake: (minutes: number): void => {
            for (let i = 0; i < minutes * 2; i++) {
                clock.now += MINUTE / 2;
                link.tick();
            }
        },
        /** Its lid is closed for `minutes`: no timer runs. */
        asleep: (minutes: number): void => { clock.now += minutes * MINUTE; },
    };
}

describe('LinkLoss: since when this window has been without its host', () => {
    it('is when the connection ended, and is told once', () => {
        const { link, awake, clock } = machine();
        awake(10);
        const at = clock.now;
        link.lost();
        awake(7);

        expect(link.take()).toEqual({ at, open: ['code-0123456789-0'] });
        expect(link.take()).toBeUndefined();
    });

    it('is nothing while the connection never ended', () => {
        const { link, awake } = machine();
        awake(10);
        expect(link.take()).toBeUndefined();
    });

    // The connection is only found dead once the lid is open again.
    it('is when the machine went to sleep, if it slept', () => {
        const { link, awake, asleep, clock } = machine();
        awake(10);
        const at = clock.now;
        asleep(40);
        awake(1); // the keepalive needs a moment
        link.lost();

        expect(link.take()?.at).toBe(at);
    });

    it('also when no timer has run since it woke up', () => {
        const { link, awake, asleep, clock } = machine();
        awake(1);
        const at = clock.now;
        asleep(40);
        link.lost();

        expect(link.take()?.at).toBe(at);
    });

    it('is not a sleep the connection survived', () => {
        const { link, awake, asleep, clock } = machine();
        awake(1);
        asleep(3);
        awake(30);
        link.lost();

        expect(link.take()?.at).toBe(clock.now);
    });

    it('keeps the first of several failures', () => {
        const { link, awake, clock, open } = machine();
        const at = clock.now;
        link.lost();
        awake(3);
        open.clear();
        link.lost();

        expect(link.take()).toEqual({ at, open: ['code-0123456789-0'] });
    });

    // A host that restarted takes the editor's server with it: the window has to be reloaded.
    it('survives a reload of the window', () => {
        const before = machine();
        const at = before.clock.now;
        before.link.lost();

        expect(machine(before.state).link.take()).toEqual({ at, open: ['code-0123456789-0'] });
        expect(before.state.keys()).not.toContain(LINK_LOSS_STATE_KEY);
    });

    it.each([null, 'text', { at: 'x', open: [] }, { at: 1 }, { at: 1, open: [3] }])('drops a stored value it cannot use: %j', async stored => {
        const { link, state } = machine();
        await state.update(LINK_LOSS_STATE_KEY, stored);

        expect(link.take()).toBeUndefined();
        expect(state.keys()).not.toContain(LINK_LOSS_STATE_KEY);
    });

    it('a write that fails is no error', async () => {
        const state = { ...memento(), update: vi.fn(async () => { throw new Error('storage'); }) };
        const { link } = machine(state);

        expect(() => link.lost()).not.toThrow();
        expect(() => link.take()).not.toThrow();
        await new Promise(resolve => setTimeout(resolve, 0)); // no unhandled rejection
    });
});

describe('LinkLoss: its timer', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('ticks until it is disposed', () => {
        vi.useFakeTimers();
        const link = new LinkLoss({ state: memento(), openSessions: () => new Set() });
        const tick = vi.spyOn(link, 'tick');

        const running = link.start();
        vi.advanceTimersByTime(MINUTE);
        expect(tick).toHaveBeenCalledTimes(2);
        running.dispose();

        expect(vi.getTimerCount()).toBe(0);
    });
});
