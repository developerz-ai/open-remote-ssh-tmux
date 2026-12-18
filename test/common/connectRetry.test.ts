import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isTransientConnectError, retryTransient } from '../../src/common/connectRetry';

/** An error shaped like the ones Node's `net` and ssh2 raise. */
function netError(message: string, extra: { code?: string; level?: string } = {}): Error {
    return Object.assign(new Error(message), extra);
}

/** Node's `AggregateError` (one failure per address tried), by shape — the ES2020 lib lacks it. */
function aggregate(errors: Error[], code?: string): Error {
    return Object.assign(new Error(''), { name: 'AggregateError', errors }, code ? { code } : {});
}

describe('isTransientConnectError', () => {
    // Every one of these was in a real VSCodium log of a multi-host restore: the first
    // resolve died on it and the window stayed broken until a manual reload.
    it.each([
        ['happy-eyeballs timeout', aggregate([], 'ETIMEDOUT')],
        ['all addresses unreachable', aggregate([netError('', { code: 'ENETUNREACH' }), netError('', { code: 'ETIMEDOUT' })])],
        ['DNS not up yet', netError('getaddrinfo ENOTFOUND example.com', { code: 'ENOTFOUND' })],
        ['DNS temporary failure', netError('getaddrinfo EAI_AGAIN example.com', { code: 'EAI_AGAIN' })],
        ['sshd not up yet', netError('connect ECONNREFUSED 1.2.3.4:22', { code: 'ECONNREFUSED' })],
        ['reset mid-handshake', netError('read ECONNRESET', { code: 'ECONNRESET' })],
        ['host unreachable', netError('connect EHOSTUNREACH', { code: 'EHOSTUNREACH' })],
        ['handshake timeout', netError('Timed out while waiting for handshake', { level: 'client-timeout' })],
        ['lost before handshake', netError('Connection lost before handshake', { level: 'client-socket' })],
    ])('%s is transient', (_label, err) => {
        expect(isTransientConnectError(err)).toBe(true);
    });

    it.each([
        ['auth failure', netError('All configured authentication methods failed', { level: 'client-authentication' })],
        ['host key rejected', netError('Host denied (verification failed)', { level: 'client-socket' })],
        ['an AggregateError with one permanent cause', aggregate([netError('', { code: 'ETIMEDOUT' }), netError('bad', {})])],
        ['an empty AggregateError without a code', aggregate([])],
        ['a plain error', new Error('Invalid SSH connection configuration')],
        ['a string', 'boom'],
        ['undefined', undefined],
    ])('%s is not transient', (_label, err) => {
        expect(isTransientConnectError(err)).toBe(false);
    });
});

describe('retryTransient', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const transient = () => netError('getaddrinfo ENOTFOUND h', { code: 'ENOTFOUND' });

    it('returns the first success without retrying', async () => {
        const attempt = vi.fn().mockResolvedValue('ok');
        await expect(retryTransient(attempt, { budgetMs: 60_000 })).resolves.toBe('ok');
        expect(attempt).toHaveBeenCalledTimes(1);
    });

    it('retries a transient failure until it succeeds, backing off between tries', async () => {
        const attempt = vi.fn()
            .mockRejectedValueOnce(transient())
            .mockRejectedValueOnce(transient())
            .mockResolvedValue('ok');
        const onRetry = vi.fn();
        const result = retryTransient(attempt, { budgetMs: 60_000, onRetry });
        await vi.advanceTimersByTimeAsync(1000);
        expect(attempt).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(2000);
        await expect(result).resolves.toBe('ok');
        expect(attempt).toHaveBeenCalledTimes(3);
        expect(onRetry.mock.calls.map(call => call[1])).toEqual([1000, 2000]);
    });

    it('rethrows a permanent failure at once', async () => {
        const err = netError('auth', { level: 'client-authentication' });
        const attempt = vi.fn().mockRejectedValue(err);
        await expect(retryTransient(attempt, { budgetMs: 60_000 })).rejects.toBe(err);
        expect(attempt).toHaveBeenCalledTimes(1);
    });

    it('gives up with the last error once the budget is spent', async () => {
        const last = transient();
        const attempt = vi.fn().mockRejectedValue(last);
        const result = retryTransient(attempt, { budgetMs: 10_000 });
        const assertion = expect(result).rejects.toBe(last);
        await vi.advanceTimersByTimeAsync(60_000);
        await assertion;
        // 0, +1s, +2s, +4s: the next wait (5s, capped) would end past the 10s budget.
        expect(attempt).toHaveBeenCalledTimes(4);
    });

    it('never waits longer than the cap between tries', async () => {
        const attempt = vi.fn().mockRejectedValue(transient());
        const onRetry = vi.fn();
        const result = retryTransient(attempt, { budgetMs: 60_000, onRetry });
        const assertion = expect(result).rejects.toBeDefined();
        await vi.advanceTimersByTimeAsync(120_000);
        await assertion;
        expect(Math.max(...onRetry.mock.calls.map(call => call[1] as number))).toBe(5000);
    });

    // RAII: the resolver tears an attempt down (a newer resolve, dispose) by closing its
    // connection and dropping it. A retry still sleeping must not dial that connection again:
    // `close()` resets it, so the retry would re-open an authenticated link nobody owns.
    it('stops retrying once the owner no longer wants the result', async () => {
        const last = transient();
        const attempt = vi.fn().mockRejectedValue(last);
        let owned = true;
        const result = retryTransient(attempt, { budgetMs: 60_000, isCurrent: () => owned });
        const assertion = expect(result).rejects.toBe(last);
        await vi.advanceTimersByTimeAsync(500);
        owned = false; // released mid-wait
        await vi.advanceTimersByTimeAsync(60_000);
        await assertion;
        expect(attempt).toHaveBeenCalledTimes(1);
    });
});
