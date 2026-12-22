import { describe, expect, it, vi } from 'vitest';
import { lazyExec } from '../src/connectionExec';
import type { RawExec } from '../src/tmux/remoteExec';
import { fakeConnection, fakeResolver } from './support/fakeConnection';

describe('lazyExec: post-reconnect exec targets the live connection', () => {
    it('resolves the resolver\'s current connection at call time, not at wire time', async () => {
        const first = fakeConnection('first');
        const second = fakeConnection('second');
        const { resolver, swap } = fakeResolver(first);
        const exec = lazyExec(resolver);

        expect((await exec('tmux ls')).stdout).toBe('first');
        swap(second); // a reconnect swaps in a fresh SSHConnection
        expect((await exec('tmux ls')).stdout).toBe('second');

        expect(first.exec).toHaveBeenCalledTimes(1);
        expect(second.exec).toHaveBeenCalledTimes(1);
    });

    it('passes on what the caller adds, so a command that waits for a channel can be withdrawn', async () => {
        const connection = { exec: vi.fn<RawExec>(async () => ({ stdout: '', stderr: '' })) };
        const { signal } = new AbortController();
        await lazyExec(fakeResolver(connection).resolver)('tmux ls', undefined, { signal });
        expect(connection.exec).toHaveBeenCalledExactlyOnceWith('tmux ls', undefined, { signal });
    });

    it('rejects when no connection is live (provider/reaper degrade via never-throw paths)', async () => {
        const { resolver } = fakeResolver(undefined);
        await expect(lazyExec(resolver)('tmux ls')).rejects.toThrow();
    });
});
