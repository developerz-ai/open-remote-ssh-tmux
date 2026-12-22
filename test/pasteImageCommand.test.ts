import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeadlineError } from '../src/common/deadline';
import { CLIPBOARD_PASTE_DEADLINE_MS, CLIPBOARD_SWEEP_DEADLINE_MS, clipboardExec, onceOnly } from '../src/pasteImageCommand';
import { fakeResolver } from './support/fakeConnection';

describe('clipboardExec: the image paste/sweep commands are deadline-bounded too', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('passes the raw result through untouched (no exit-code wrapping for the clipboard)', async () => {
        const connection = { exec: vi.fn(async () => ({ stdout: '/home/u\n', stderr: '' })) };
        const { resolver } = fakeResolver(connection);

        expect(await clipboardExec(resolver, CLIPBOARD_PASTE_DEADLINE_MS)('printf %s "$HOME"'))
            .toEqual({ stdout: '/home/u\n', stderr: '' });
        expect(connection.exec).toHaveBeenCalledExactlyOnceWith('printf %s "$HOME"', undefined, undefined);
    });

    it.each([
        ['paste', CLIPBOARD_PASTE_DEADLINE_MS, 60000],
        ['sweep', CLIPBOARD_SWEEP_DEADLINE_MS, 15000],
    ])('rejects with a DeadlineError once the %s deadline passes', async (_label, deadline, expected) => {
        expect(deadline).toBe(expected);
        vi.useFakeTimers();
        const connection = { exec: vi.fn(() => new Promise(() => { /* half-dead link */ })) };
        const { resolver } = fakeResolver(connection);

        const pending = clipboardExec(resolver, deadline)('true');
        const assertion = expect(pending).rejects.toBeInstanceOf(DeadlineError);
        await vi.advanceTimersByTimeAsync(deadline);
        await assertion;
    });
});

// The connect-time image sweep used to live inside `wireTmuxTerminalLayer`, which tied
// housekeeping for pasted screenshots to a gate that has nothing to do with it: pasting
// needs only a remote authority, but the sweep ran only when the tmux layer wired. With
// `remote.SSH.tmux.enabled: "off"`, a remote without tmux, or an empty remote window,
// images uploaded fine and nothing ever deleted them. It is now composed into the
// resolve-success callback alongside the wiring, and must run exactly once per window.
describe('onceOnly: connect-time housekeeping that must not repeat on reconnect', () => {
    it('runs on the first call and never again', () => {
        const action = vi.fn();
        const once = onceOnly(action);

        once();
        once();
        once();

        expect(action).toHaveBeenCalledTimes(1);
    });

    it('does not run until it is called', () => {
        const action = vi.fn();
        onceOnly(action);
        expect(action).not.toHaveBeenCalled();
    });

    it('stays spent even when the action throws', () => {
        const action = vi.fn(() => { throw new Error('sweep exploded'); });
        const once = onceOnly(action);

        // A throwing sweep must not arm itself to be retried on every later reconnect.
        expect(() => once()).toThrow('sweep exploded');
        expect(() => once()).not.toThrow();
        expect(action).toHaveBeenCalledTimes(1);
    });
});
