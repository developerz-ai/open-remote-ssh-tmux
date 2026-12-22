import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeadlineError } from '../../src/common/deadline';
import { wrapWithExitCode, type RawExec } from '../../src/tmux/remoteExec';
import { TMUX_EXEC_DEADLINE_MS, tmuxExec } from '../../src/tmux/tmuxExec';
import { fakeResolver } from '../support/fakeConnection';

describe('tmuxExec: every tmux-layer remote call is bounded and reports its exit code', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('runs through the live connection with the exit-code marker, and parses it back', async () => {
        const connection = { exec: vi.fn(async () => ({ stdout: 'row\n\n__rc=0\n', stderr: '' })) };
        const { resolver } = fakeResolver(connection);

        expect(await tmuxExec(resolver)('tmux ls')).toEqual({ stdout: 'row\n', stderr: '', code: 0 });
        expect(connection.exec).toHaveBeenCalledExactlyOnceWith(wrapWithExitCode('tmux ls'), undefined, expect.anything());
    });

    // One window must never list or kill on another tmux server than its terminals are on.
    it('goes to the tmux server of the connection it runs on, reconnects included', async () => {
        const connection = { exec: vi.fn<RawExec>(async () => ({ stdout: '\n__rc=0\n', stderr: '' })) };
        const { resolver, swap } = fakeResolver(connection);
        const exec = tmuxExec(resolver);
        const sent = async (): Promise<string> => {
            await exec('tmux ls');
            return connection.exec.mock.lastCall![0];
        };

        expect(await sent()).not.toContain('TMUX_TMPDIR');
        swap(connection, { available: true, tmpdir: '/run/a' });
        expect(await sent()).toMatch(/TMUX_TMPDIR=.*\/run\/a/);
        swap(connection, { available: true });
        expect(await sent()).not.toContain('TMUX_TMPDIR');
    });

    it('rejects with a DeadlineError after 8 s when the connection never answers', async () => {
        vi.useFakeTimers();
        const connection = { exec: vi.fn(() => new Promise(() => { /* half-dead link */ })) };
        const { resolver } = fakeResolver(connection);

        const pending = tmuxExec(resolver)('tmux ls');
        const assertion = expect(pending).rejects.toBeInstanceOf(DeadlineError);
        await vi.advanceTimersByTimeAsync(TMUX_EXEC_DEADLINE_MS);
        await assertion;
        expect(TMUX_EXEC_DEADLINE_MS).toBe(8000);
    });
});

// A dropped link does not re-dial by itself: until VS Code resolves again, the connection the
// window still holds refuses every command at once.
describe('a tmux command issued between a dropped link and the next connect', () => {
    function droppedThenReconnected() {
        const dropped = { exec: vi.fn(() => Promise.reject(new Error('SSH connection is closed'))) };
        const { resolver, swap } = fakeResolver(dropped);
        return { exec: tmuxExec(resolver), dropped, reconnect: () => swap({ exec: async () => ({ stdout: 'row\n\n__rc=0\n', stderr: '' }) }) };
    }

    it('fails at once, as "could not ask", without waiting out the deadline', async () => {
        const { exec } = droppedThenReconnected();

        await expect(exec('tmux ls')).rejects.toThrow('SSH connection is closed');
    });

    it('works again by itself on the new connection', async () => {
        const { exec, dropped, reconnect } = droppedThenReconnected();
        await exec('tmux ls').catch(() => undefined);

        reconnect();

        expect((await exec('tmux ls')).code).toBe(0);
        expect(dropped.exec).toHaveBeenCalledTimes(1);
    });

    it('an exec that throws instead of rejecting is still only a rejection', async () => {
        const { resolver } = fakeResolver({ exec: () => { throw new Error('SSH connection is closed'); } });

        await expect(tmuxExec(resolver)('tmux ls')).rejects.toThrow('SSH connection is closed');
    });
});
