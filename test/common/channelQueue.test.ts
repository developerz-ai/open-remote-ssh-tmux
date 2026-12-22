import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelQueue, isChannelRefused, MAX_WAIT_MS, type ChannelOptions } from '../../src/common/channelQueue';

// sshd's `MaxSessions` caps how many commands one connection may have running, and hardening
// guides set it to 2. One over the cap is refused outright: it never started, so it can simply
// be asked again. What must not happen is a command that arrives after its caller gave up.

const refusal = (): Error => Object.assign(new Error('(SSH) Channel open failure: open failed'), { reason: 2 });

class Channel {
    private readonly closing: Array<() => void> = [];
    readonly ended: string[] = [];
    constructor(readonly name: string, private readonly onClose: () => void) { }
    on(_event: 'close', listener: () => void): void {
        this.closing.push(listener);
    }
    /** Which of its two outputs somebody reads: ssh2 reports the close of a channel only then. */
    readonly read = new Set<string>();
    readonly stderr = { resume: (): void => void this.read.add('stderr') };
    resume(): void {
        this.read.add('stdout');
    }
    end(data: string): void {
        this.ended.push(data);
        this.close();
    }
    close(): void {
        this.onClose();
        this.closing.forEach(listener => listener());
    }
}

/** sshd with a cap: `ask` answers after a round-trip of `rtt`, and the place of a channel that
 * closed is free only `lag` later than its client hears of it. */
function server(max: number, { rtt = 0, lag = 5 } = {}) {
    const queue = new ChannelQueue<Channel>();
    const seen = { asked: [] as string[], refused: 0, started: [] as string[] };
    const channels = new Map<string, Channel>();
    let taken = 0;
    const ask = (name: string) => (opened: (err: Error | undefined, channel: Channel) => void): void => {
        seen.asked.push(name);
        const answer = (): void => {
            if (taken >= max) {
                seen.refused++;
                opened(refusal(), undefined as never);
                return;
            }
            taken++;
            seen.started.push(name);
            const channel = new Channel(name, () => void setTimeout(() => taken--, lag));
            channels.set(name, channel);
            opened(undefined, channel);
        };
        if (rtt === 0) {
            answer();
        } else {
            setTimeout(answer, rtt);
        }
    };
    /** Run a command that takes `ms`; `failed` gets the error of one that never ran. */
    const run = (name: string, ms = 50, options?: ChannelOptions) => {
        const failed = vi.fn<(err: Error) => void>();
        queue.open(ask(name), (err, channel) => {
            if (err) {
                failed(err);
            } else if (Number.isFinite(ms)) {
                setTimeout(() => channel.close(), ms);
            }
        }, options);
        return failed;
    };
    return { queue, seen, run, channels };
}

const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('ChannelQueue on a server without a limit', () => {
    it('asks for every channel at once, in the caller\'s own tick, and only once', () => {
        const { seen, run } = server(10);
        ['a', 'b', 'c', 'd'].forEach(name => run(name));
        expect(seen).toEqual({ asked: ['a', 'b', 'c', 'd'], refused: 0, started: ['a', 'b', 'c', 'd'] });
        expect(vi.getTimerCount()).toBe(4); // the four commands' own, none of ours
    });

    // ssh2 may emit data in the same tick as the callback: a listener added later misses it.
    it('hands the channel over in the tick it was opened in', () => {
        const opened = vi.fn();
        const channel = new Channel('a', () => undefined);
        new ChannelQueue<Channel>().open(answer => answer(undefined, channel), opened);
        expect(opened).toHaveBeenCalledWith(undefined, channel);
    });
});

describe('ChannelQueue on a server with a limit', () => {
    it.each([1, 2, 3])('gets every command done, once each and in order, with %i at a time', async max => {
        const { seen, run } = server(max);
        const names = ['a', 'b', 'c', 'd', 'e', 'f'];
        const failed = names.map(name => run(name));
        await pass(2000);
        expect(seen.started).toEqual(names);
        failed.forEach(fail => expect(fail).not.toHaveBeenCalled());
        expect(vi.getTimerCount()).toBe(0);
    });

    it('also when the server is far away', async () => {
        const { seen, run } = server(2, { rtt: 300 });
        ['a', 'b', 'c', 'd', 'e'].forEach(name => run(name));
        await pass(5000);
        expect([...seen.started].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    });

    it('goes on as soon as a channel closes, however long it has been waiting', async () => {
        const { seen, run } = server(1);
        run('long', 3000);
        run('next');
        await pass(2999);
        expect(seen.started).toEqual(['long']);
        await pass(40);
        expect(seen.started).toEqual(['long', 'next']);
    });

    // sshd writes a line to its log for every refusal.
    it('does not hammer the server while it waits', async () => {
        const { seen, run } = server(1);
        run('long', 8000);
        run('next');
        await pass(8000);
        expect(seen.refused).toBeLessThan(30);
    });

    it('is back to asking at once when nobody waits any more', async () => {
        const { seen, run } = server(2);
        ['a', 'b', 'c'].forEach(name => run(name));
        await pass(1000);
        seen.asked.length = 0;
        run('d');
        run('e');
        expect(seen.asked).toEqual(['d', 'e']);
    });
});

describe('ChannelQueue: a command that was given up is never sent', () => {
    it('withdrawn while it waits', async () => {
        const { seen, run, channels } = server(1);
        const over = new AbortController();
        run('long', Infinity);
        const failed = run('kill', 50, { signal: over.signal });
        run('next');
        await pass(500);
        over.abort();
        expect(failed).toHaveBeenCalledTimes(1);
        channels.get('long')!.close();
        await pass(60_000);
        expect(seen.started).toEqual(['long', 'next']);
        expect(failed).toHaveBeenCalledTimes(1);
    });

    it('withdrawn before it was even asked for', () => {
        const { seen, run } = server(10);
        const failed = run('kill', 50, { signal: AbortSignal.abort() });
        expect(failed).toHaveBeenCalledTimes(1);
        expect(seen.asked).toEqual([]);
    });

    it('withdrawn while the server is refusing it for the first time', async () => {
        const { seen, run, channels } = server(1, { rtt: 100 });
        run('long', Infinity);
        await pass(100);
        const over = new AbortController();
        const failed = run('kill', 50, { signal: over.signal });
        over.abort();
        await pass(100);
        expect(failed).toHaveBeenCalledTimes(1);
        channels.get('long')!.close();
        await pass(60_000);
        expect(seen.started).toEqual(['long']);
    });

    it('when the connection closes', async () => {
        const { queue, seen, run, channels } = server(1);
        run('long', Infinity);
        const failed = [run('kill'), run('other')];
        queue.close(new Error('SSH connection is closed'));
        failed.forEach(fail => expect(fail).toHaveBeenCalledWith(new Error('SSH connection is closed')));
        channels.get('long')!.close();
        expect(run('late')).toHaveBeenCalledTimes(1);
        await pass(60_000);
        expect(seen.started).toEqual(['long']);
    });

    // The first one's caller gives the second one up as soon as it hears that the connection is gone.
    it('and answers once, also when a command is withdrawn while the queue closes', async () => {
        const { queue, run } = server(1);
        run('long', Infinity);
        const over = new AbortController();
        run('first').mockImplementation(() => over.abort());
        const second = run('second', 50, { signal: over.signal });

        queue.close(new Error('SSH connection is closed'));

        expect(second).toHaveBeenCalledTimes(1);
        await pass(60_000);
    });

    it('by a caller that never says so, after the longest wait', async () => {
        const { seen, run, channels } = server(1);
        run('long', Infinity);
        const failed = run('sweep');
        await pass(MAX_WAIT_MS);
        expect(failed).toHaveBeenCalledTimes(1);
        channels.get('long')!.close();
        await pass(60_000);
        expect(seen.started).toEqual(['long']);
    });

    it('one that gives up does not hold up those behind it', async () => {
        const { seen, run } = server(1);
        const over = new AbortController();
        run('long', 1000);
        run('kill', 50, { signal: over.signal });
        run('next');
        await pass(100);
        over.abort();
        await pass(1000);
        expect(seen.started).toEqual(['long', 'next']);
    });

    // Its channel was asked for and granted all the same. The caller has had its answer, but
    // the place is taken.
    it('one granted a channel after it was withdrawn answers nobody twice, and counts', async () => {
        const queue = new ChannelQueue<Channel>();
        const answers: Array<(err: Error | undefined, channel: Channel) => void> = [];
        const over = new AbortController();
        const kill = vi.fn();
        queue.open(answer => void answers.push(answer), kill, { signal: over.signal });
        answers[0](refusal(), undefined as never);
        await pass(25);
        expect(answers).toHaveLength(2);

        over.abort();
        const granted = new Channel('kill', () => undefined);
        answers[1](undefined, granted);
        expect(kill).toHaveBeenCalledTimes(1);
        expect(kill).toHaveBeenCalledWith(expect.any(Error), undefined);
        expect([...granted.read].sort(), 'read by nobody, it never ends').toEqual(['stderr', 'stdout']);

        const next = vi.fn((answer: (err: Error, channel: Channel) => void) => answer(refusal(), undefined as never));
        queue.open(next, vi.fn());
        granted.close();
        expect(next).toHaveBeenCalledTimes(2);
        queue.close(new Error('closed'));
    });

    it('one that fails after it was withdrawn answers nobody twice, and the next one gets its turn', async () => {
        const queue = new ChannelQueue<Channel>();
        const answers: Array<(err: Error | undefined, channel: Channel) => void> = [];
        const over = new AbortController();
        const kill = vi.fn();
        queue.open(answer => void answers.push(answer), kill, { signal: over.signal });
        answers[0](refusal(), undefined as never);
        const next = vi.fn();
        queue.open(answer => answer(undefined, new Channel('next', () => undefined)), next);
        await pass(25);
        over.abort();

        answers[1](new Error('connection reset'), undefined as never);

        expect(kill).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledWith(undefined, expect.any(Channel));
    });
});

describe('ChannelQueue: only a refusal is asked again', () => {
    it.each([
        ['the command was rejected on an open channel', new Error('Unable to exec')],
        ['the connection broke while the channel opened', Object.assign(new Error('(SSH) Channel open failure: server closed channel unexpectedly'), { reason: '' })],
    ])('%s', (_what, err) => {
        const start = vi.fn((opened: (err: Error, channel: never) => void) => opened(err, undefined as never));
        const opened = vi.fn();
        new ChannelQueue<Channel>().open(start, opened);
        expect(start).toHaveBeenCalledTimes(1);
        expect(opened).toHaveBeenCalledWith(err, undefined);
    });

    it('an error thrown while asking again is the answer, and the next one gets its turn', async () => {
        const { queue, seen, run } = server(1);
        run('long', 100);
        const failed = vi.fn();
        let asked = 0;
        queue.open(opened => {
            if (++asked > 1) {
                throw new Error('Not connected');
            }
            opened(refusal(), undefined as never);
        }, failed);
        run('next');
        await pass(500);
        expect(failed).toHaveBeenCalledWith(new Error('Not connected'), undefined);
        expect(seen.started).toEqual(['long', 'next']);
    });

    // Not a limit, then: an account that may not run commands at all. Its error says more than
    // a time-out would.
    it('a server that refuses with nothing running is taken at its word after a moment', async () => {
        const { run } = server(0);
        const failed = run('a');
        await pass(2000);
        expect(failed).toHaveBeenCalledWith(refusal());
    });

    it('isChannelRefused', () => {
        expect(isChannelRefused(refusal())).toBe(true);
        expect(isChannelRefused(undefined)).toBe(false);
        expect(isChannelRefused(new Error('Channel open failure'))).toBe(false);
    });
});

describe('ChannelQueue: a command that stays running gives way', () => {
    it('when it holds the only channel', async () => {
        const { seen, run, channels } = server(1);
        run('watch', Infinity, { stopWith: 'stop' });
        run('a');
        run('b');
        await pass(3000);
        expect(channels.get('watch')!.ended).toEqual(['stop']);
        expect(seen.started).toEqual(['watch', 'a', 'b']);
    });

    it.each([2, 3])('but not where there is room beside it (%i at a time)', async max => {
        const { seen, run, channels } = server(max);
        run('watch', Infinity, { stopWith: 'stop' });
        for (let i = 0; i < 40; i++) {
            run(`c${i}`, 300);
        }
        await pass(MAX_WAIT_MS);
        expect(channels.get('watch')!.ended).toEqual([]);
        expect(seen.started.length).toBeGreaterThan(20);
    });

    it('nor for a command that is merely slow', async () => {
        const { seen, run, channels } = server(2);
        run('watch', Infinity, { stopWith: 'stop' });
        run('slow', 5000);
        run('next');
        await pass(6000);
        expect(channels.get('watch')!.ended).toEqual([]);
        expect(seen.started).toEqual(['watch', 'slow', 'next']);
    });

    it('nor when nobody wants its channel', async () => {
        const { run, channels } = server(1);
        run('watch', Infinity, { stopWith: 'stop' });
        await pass(60_000);
        expect(channels.get('watch')!.ended).toEqual([]);
    });
});
