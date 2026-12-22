import { vi } from 'vitest';
import type { TmuxCapability } from '../../src/tmux/tmuxBootstrap';
import type { TmuxRemote } from '../../src/tmux/tmuxExec';

/** A fake SSHConnection exposing just the `exec` this layer uses; `tag` lets a test
 * tell which connection actually answered. */
export function fakeConnection(tag: string) {
    return { exec: vi.fn(async () => ({ stdout: tag, stderr: '' })) };
}

/** A resolver stub whose live connection, and the tmux found on it, a test can swap between
 * exec calls (models a reconnect handing the resolver a fresh `SSHConnection`). */
export function fakeResolver(connection: unknown) {
    let current = connection as ReturnType<TmuxRemote['getSSHConnection']>;
    let capability: TmuxCapability | undefined;
    const resolver: TmuxRemote = { getSSHConnection: () => current, getTmuxCapability: () => capability };
    return {
        resolver,
        swap: (next: unknown, tmux = capability): void => {
            current = next as typeof current;
            capability = tmux;
        },
    };
}
