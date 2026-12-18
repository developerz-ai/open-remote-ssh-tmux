/**
 * Network failures that say "not yet", not "no": the link, DNS or sshd is still coming up.
 * Seen on a real restore of several remote windows at once after the PC woke: Node's
 * happy-eyeballs connect gave each address a few hundred ms and failed with
 * `AggregateError [ETIMEDOUT]`, and DNS answered ENOTFOUND for the first ~20 s.
 */
const TRANSIENT_CODES = new Set([
    'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN',
    'EAI_AGAIN', 'ENOTFOUND', 'EPIPE',
]);

/** ssh2's wording for a socket that closed before the SSH handshake finished. */
const LOST_BEFORE_HANDSHAKE = 'Connection lost before handshake';

/**
 * Whether a failed SSH connect is worth trying again shortly. Conservative: only network
 * codes and ssh2's pre-handshake timeouts qualify — an authentication failure, a rejected
 * host key or anything unrecognised is final.
 */
export function isTransientConnectError(err: unknown): boolean {
    if (!(err instanceof Error)) {
        return false;
    }
    const { code, level, errors } = err as Error & { code?: unknown; level?: unknown; errors?: unknown };
    if (typeof code === 'string') {
        return TRANSIENT_CODES.has(code);
    }
    // An `AggregateError` (one failure per address tried) — by shape: the ES2020 lib lacks it.
    if (Array.isArray(errors)) {
        return errors.length > 0 && errors.every(isTransientConnectError);
    }
    return level === 'client-timeout' || err.message === LOST_BEFORE_HANDSHAKE;
}

export interface RetryOptions {
    /** Stop retrying once another wait would end past this many ms after the first try. */
    readonly budgetMs: number;
    /** Told about each failure that will be retried, and how long until the next try. */
    readonly onRetry?: (err: unknown, delayMs: number) => void;
    /** Whether the caller still owns what `attempt` dials. Checked before every retry, after
     * the wait: once the owner has released it (closed and dropped), retrying would re-open a
     * resource nobody will ever release, so the last error is rethrown instead. */
    readonly isCurrent?: () => boolean;
}

const FIRST_DELAY_MS = 1000;
const MAX_DELAY_MS = 5000;

/**
 * Run `attempt`, retrying {@link isTransientConnectError} failures with a capped exponential
 * backoff (1 s, 2 s, 4 s, then 5 s) for at most `budgetMs`. A permanent failure, or the last
 * transient one once the budget is spent, is rethrown unchanged.
 */
export async function retryTransient<T>(attempt: () => Promise<T>, options: RetryOptions): Promise<T> {
    const started = Date.now();
    let delayMs = FIRST_DELAY_MS;
    for (;;) {
        try {
            return await attempt();
        } catch (err) {
            if (!isTransientConnectError(err) || Date.now() - started + delayMs > options.budgetMs) {
                throw err;
            }
            if (options.isCurrent?.() === false) {
                throw err;
            }
            options.onRetry?.(err, delayMs);
            await new Promise(resolve => setTimeout(resolve, delayMs));
            if (options.isCurrent?.() === false) {
                throw err;
            }
            delayMs = Math.min(delayMs * 2, MAX_DELAY_MS);
        }
    }
}
