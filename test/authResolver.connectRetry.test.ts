import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectDestination } from '../src/authResolver';

// Restoring several remote windows at once after the PC wakes: the very first resolve of a
// window died ~300 ms in with `AggregateError [ETIMEDOUT]` (Node's happy-eyeballs gave each
// address one short try) or with ENOTFOUND while DNS came up. VS Code retries only a
// *reconnect* (attempt > 1) — a failed attempt #1 put up a modal and left the window broken
// until a manual reload. `connectDestination` retries that first connect for a bounded time.
describe('connectDestination', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    // Node's `AggregateError [ETIMEDOUT]`, by shape — the ES2020 lib lacks the class.
    const timedOut = () => Object.assign(new Error(''), { name: 'AggregateError', errors: [], code: 'ETIMEDOUT' });

    function flaky(failures: number) {
        let calls = 0;
        return {
            connect: vi.fn(async () => {
                calls++;
                if (calls <= failures) {
                    throw timedOut();
                }
            }),
        };
    }

    it('retries a transient failure of the first resolve until it connects', async () => {
        const connection = flaky(2);
        const onRetry = vi.fn();
        const connected = connectDestination(connection, { resolveAttempt: 1, proxied: false, onRetry, isCurrent: () => true });
        await vi.advanceTimersByTimeAsync(3000);
        await expect(connected).resolves.toBeUndefined();
        expect(connection.connect).toHaveBeenCalledTimes(3);
        expect(onRetry).toHaveBeenCalledTimes(2);
    });

    it('leaves a reconnect to VS Code\'s own retry', async () => {
        const connection = flaky(1);
        await expect(connectDestination(connection, { resolveAttempt: 2, proxied: false, onRetry: vi.fn(), isCurrent: () => true })).rejects.toBeDefined();
        expect(connection.connect).toHaveBeenCalledTimes(1);
    });

    it('does not retry a proxied connect: its stream is spent', async () => {
        const connection = flaky(1);
        await expect(connectDestination(connection, { resolveAttempt: 1, proxied: true, onRetry: vi.fn(), isCurrent: () => true })).rejects.toBeDefined();
        expect(connection.connect).toHaveBeenCalledTimes(1);
    });

    it('gives up within the budget when the host stays unreachable', async () => {
        const connection = flaky(Infinity);
        const connected = connectDestination(connection, { resolveAttempt: 1, proxied: false, onRetry: vi.fn(), isCurrent: () => true });
        const assertion = expect(connected).rejects.toBeDefined();
        await vi.advanceTimersByTimeAsync(120_000);
        await assertion;
    });

    it('never re-dials a connection the resolver has released', async () => {
        const connection = flaky(Infinity);
        let current = true;
        const connected = connectDestination(connection, { resolveAttempt: 1, proxied: false, onRetry: vi.fn(), isCurrent: () => current });
        const assertion = expect(connected).rejects.toBeDefined();
        current = false; // teardownPreviousAttempt dropped it
        await vi.advanceTimersByTimeAsync(60_000);
        await assertion;
        expect(connection.connect).toHaveBeenCalledTimes(1);
    });
});
