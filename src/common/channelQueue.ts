// Commands on a server that runs only a few at a time. sshd's `MaxSessions` caps how many
// commands one connection may have running (10 by default, 2 in common hardening guides, 1 at
// the strictest) and refuses the next one outright. A refused command never started, so asking
// again is safe. And sshd frees a place a moment after the client has heard the command end, so
// with a cap of 1 even commands run strictly one after the other are refused now and then.
//
// Nobody pays for this on a server without such a cap: a command opens its channel directly
// unless others are already waiting, and only a refused one ever waits.

/** What a caller may add to a command, next to ssh2's own options. */
export interface ChannelOptions {
    /** Withdraws the command while it waits for a channel: it is then never sent. A command
     * that has its channel is not affected; it may have run. */
    readonly signal?: AbortSignal;
    /** For a command that stays running for as long as the connection does: its stdin is ended
     * with this, for it to exit, should the server have no channel left for anything else. */
    readonly stopWith?: string;
}

/** The part of ssh2's `ClientChannel` the queue uses. */
export interface QueuedChannel {
    on(event: 'close', listener: () => void): unknown;
    end(data: string): unknown;
    resume(): unknown;
    readonly stderr: { resume(): unknown };
}

/** ssh2's own callback shape, called at most once. */
type Opened<C> = (err: Error | undefined, channel: C) => void;

interface Waiting<C> {
    readonly start: (opened: Opened<C>) => void;
    readonly opened: Opened<C>;
    readonly options: ChannelOptions;
    /** Take it out of the line and tell its caller why. */
    readonly fail: (err: Error) => void;
    /** Drop its timer and abort listener. */
    readonly settle: () => void;
}

/** First and longest pause before asking again. sshd logs every refusal, so a long wait must
 * not become a stream of them. */
const RETRY_MIN_MS = 25;
const RETRY_MAX_MS = 400;

/** How long the server may go on refusing while no command of ours is running before that is
 * taken for more than a place about to be freed. */
const PATIENCE_MS = 1000;

/** The longest anything waits, for callers that pass no signal: their own deadline is over by
 * then or soon will be, and what they asked for must not happen long after. Above the tmux
 * layer's deadline per command, which does pass one. */
export const MAX_WAIT_MS = 10_000;

/** Whether the server refused to open a channel, so the command never started. ssh2 has no
 * error class for it, only this text and the protocol's reason number; a connection that broke
 * meanwhile has the same text without the number. */
export function isChannelRefused(err: unknown): err is Error {
    return err instanceof Error && err.message.includes('Channel open failure')
        && typeof (err as { reason?: unknown }).reason === 'number';
}

/** The command channels of one connection. */
export class ChannelQueue<C extends QueuedChannel> {
    private readonly line: Waiting<C>[] = [];
    /** Our open channels, each with what ends it (`ChannelOptions.stopWith`). */
    private readonly running = new Map<C, string | undefined>();
    private asking = false;
    private retry: ReturnType<typeof setTimeout> | undefined;
    private pause = RETRY_MIN_MS;
    /** Since when the server has refused with no command of ours running. */
    private refusingSince: number | undefined;
    private closed: Error | undefined;

    /**
     * Open a channel with `start` (ssh2's `exec`, given the callback) and hand it to `opened`,
     * synchronously, as ssh2 does. If the server refuses, wait in line and ask again.
     */
    open(start: (opened: Opened<C>) => void, opened: Opened<C>, options: ChannelOptions = {}): void {
        const over = this.closed ?? (options.signal?.aborted ? withdrawn() : undefined);
        if (over) {
            opened(over, undefined as never);
        } else if (this.line.length > 0) {
            this.wait(start, opened, options);
        } else {
            start((err, channel) => {
                if (isChannelRefused(err) && !this.closed && !options.signal?.aborted) {
                    this.wait(start, opened, options);
                    this.askAgainLater(err);
                    return;
                }
                this.hand(channel, err, opened, options);
            });
        }
    }

    /** The connection is over: nothing that still waits is ever sent. */
    close(err: Error): void {
        this.closed ??= err;
        for (const waiting of [...this.line]) {
            waiting.fail(this.closed);
        }
    }

    private wait(start: Waiting<C>['start'], opened: Opened<C>, options: ChannelOptions): void {
        const withdraw = (): void => waiting.fail(withdrawn());
        const timer = setTimeout(() => waiting.fail(new Error(`The server had no channel free within ${MAX_WAIT_MS}ms`)), MAX_WAIT_MS);
        const waiting: Waiting<C> = {
            start, opened, options,
            settle: () => {
                clearTimeout(timer);
                options.signal?.removeEventListener('abort', withdraw);
            },
            fail: err => {
                if (this.leave(waiting)) {
                    opened(err, undefined as never);
                }
            },
        };
        options.signal?.addEventListener('abort', withdraw);
        this.line.push(waiting);
    }

    /** Whether it was still in the line. */
    private leave(waiting: Waiting<C>): boolean {
        const at = this.line.indexOf(waiting);
        if (at < 0) {
            return false;
        }
        this.line.splice(at, 1);
        waiting.settle();
        if (this.line.length === 0) {
            clearTimeout(this.retry);
            this.retry = undefined;
            this.pause = RETRY_MIN_MS;
            this.refusingSince = undefined;
        }
        return true;
    }

    /** Ask for the first in line; one at a time, so they start in the order they came. */
    private askNext(): void {
        const first = this.line[0];
        if (!first || this.asking) {
            return;
        }
        clearTimeout(this.retry);
        this.retry = undefined;
        this.asking = true;
        const answered: Opened<C> = (err, channel) => {
            this.asking = false;
            if (isChannelRefused(err)) {
                this.askAgainLater(err);
                return;
            }
            // Granted after it was withdrawn: ssh2 has sent the command by now, so the channel
            // counts, but its caller has had an answer. Somebody has to read it all the same, or
            // ssh2 never reports its end.
            const waited = this.leave(first);
            this.hand(channel, err, waited ? first.opened : discard, first.options);
            this.askNext();
        };
        try {
            first.start(answered);
        } catch (err) {
            answered(err as Error, undefined as never);
        }
    }

    private askAgainLater(refusal: Error): void {
        if (this.line.length === 0 || this.retry !== undefined || this.asking) {
            return;
        }
        this.makeRoom(refusal);
        if (this.line.length === 0 || this.retry !== undefined || this.asking) {
            return; // making room has settled it
        }
        this.retry = setTimeout(() => this.askNext(), this.pause);
        this.pause = Math.min(this.pause * 2, RETRY_MAX_MS);
    }

    /**
     * No command of ours is running and the server still refuses. Then it is one that stays
     * running that is in the way: end it, everything else matters more. With none of those
     * either it is not a limit at all, and waiting would only hide the server's answer.
     */
    private makeRoom(refusal: Error): void {
        if ([...this.running.values()].some(stopWith => stopWith === undefined)) {
            this.refusingSince = undefined;
            return;
        }
        this.refusingSince ??= Date.now();
        if (Date.now() - this.refusingSince < PATIENCE_MS) {
            return;
        }
        if (this.running.size === 0) {
            this.line[0]?.fail(refusal);
            return;
        }
        for (const [channel, stopWith] of [...this.running]) {
            this.running.set(channel, undefined); // told once, and an ordinary command from now on
            channel.end(stopWith!);
        }
    }

    /** Give the caller its answer, and note the channel if there is one. */
    private hand(channel: C, err: Error | undefined, opened: Opened<C>, options: ChannelOptions): void {
        if (!err) {
            this.refusingSince = undefined;
            this.running.set(channel, options.stopWith);
            channel.on('close', () => {
                this.running.delete(channel);
                this.refusingSince = undefined;
                this.pause = RETRY_MIN_MS;
                this.askNext();
            });
        }
        opened(err, channel);
    }
}

function discard(err: Error | undefined, channel: QueuedChannel): void {
    if (!err) {
        channel.resume();
        channel.stderr.resume();
    }
}

function withdrawn(): Error {
    return new Error('The command was withdrawn before the server had a channel for it');
}
