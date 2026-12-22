import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawExec } from '../../src/tmux/remoteExec';
import { AWAY_LOOK_DEADLINE_MS, AwayCheck } from '../../src/tmux/awayCheck';
import * as awayNotice from '../../src/tmux/awayNotice';
import type { Loss } from '../../src/tmux/linkLoss';
import * as runningTerminals from '../../src/tmux/runningTerminals';

// The verdict and the wording are awayNotice.test.ts's business. Here: when the host is asked,
// what is made of the answer, and that nothing about it can hold up or fail a connect.

const IDENTITIES = [{ hostKey: 'me@box:22', workspaceKey: '/w' }];
const MINUTE = 60_000;
const SNAPSHOT = { now: 5000, terminals: [] };

function harness(exec: RawExec = async () => ({ stdout: '\n__rc=0\n', stderr: '' }), enabled = true) {
    const run = vi.fn(exec);
    const clock = { now: 1_000 * MINUTE };
    let loss: Loss | undefined;
    const deps = {
        remote: { getSSHConnection: () => ({ exec: run }), getTmuxCapability: () => ({ available: true, path: '/opt/tmux' }) },
        takeLoss: vi.fn(() => {
            const taken = loss;
            loss = undefined;
            return taken;
        }),
        now: () => clock.now, enabled: () => enabled, show: vi.fn(async () => undefined), reveal: vi.fn(), log: { trace: vi.fn() },
    };
    return {
        check: new AwayCheck(deps), run, clock, deps,
        /** The link is lost now and back in `minutes`. */
        away: (minutes: number): void => {
            loss = { at: clock.now, open: ['a', 'b'] };
            clock.now += minutes * MINUTE;
        },
    };
}

beforeEach(() => {
    vi.spyOn(runningTerminals, 'listRunningTerminals').mockImplementation(async (exec, tmuxPath) => {
        await exec(`${tmuxPath}`);
        return SNAPSHOT;
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('AwayCheck', () => {
    it('sends one command, at once, with the tmux the probe found', () => {
        const { check, run } = harness();

        check.look();

        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0]).toContain('/opt/tmux');
    });

    // The close watch waits for this before it withdraws the marks the look reads.
    it.each<[string, RawExec, number]>([
        ['has answered', async () => ({ stdout: '\n__rc=0\n', stderr: '' }), 0],
        ['cannot be asked', () => Promise.reject(new Error('gone')), 0],
        ['says nothing', () => new Promise(() => { /* hangs */ }), AWAY_LOOK_DEADLINE_MS],
    ])('says when the host %s', async (_what, exec, ms) => {
        vi.useFakeTimers();
        const { check } = harness(exec);
        const settled = vi.fn();
        void check.look()!.answered.then(settled);

        await vi.advanceTimersByTimeAsync(Math.max(ms - 1, 0));
        expect(settled).toHaveBeenCalledTimes(ms === 0 ? 1 : 0);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledTimes(1);
    });

    it('sends nothing when the notice is switched off', () => {
        const { check, run } = harness(undefined, false);

        expect(check.look()).toBeUndefined();
        expect(run).not.toHaveBeenCalled();
    });

    // The host marks a window as closed when its old connection ends there, minutes after a
    // change of network. The next blip must not tell the user who never left that they were away.
    it('looks when the window starts, and after that only when the link was down for five minutes', () => {
        const { check, run, away } = harness();
        const looks = (): boolean => {
            run.mockClear();
            const look = check.look();
            expect(run).toHaveBeenCalledTimes(look ? 1 : 0);
            return look !== undefined;
        };

        expect(looks()).toBe(true);
        expect(looks()).toBe(false); // it did not see the link go
        away(4.9);
        expect(looks()).toBe(false);
        away(5);
        expect(looks()).toBe(true);
        expect(looks()).toBe(false);
    });

    it('does not keep a loss for later while the notice is switched off', () => {
        const { check, away, deps } = harness(undefined, false);
        away(60);

        check.look();

        expect(deps.takeLoss).toHaveBeenCalledTimes(1);
    });

    it('goes by when the answer came, not by when it was read', async () => {
        const notify = vi.spyOn(awayNotice, 'notifyWhileAway').mockResolvedValue();
        const { check, away, clock } = harness();
        away(10);
        const look = check.look()!;
        await new Promise(resolve => setTimeout(resolve, 0)); // the answer is in
        clock.now += 2000;

        await look.report(IDENTITIES);

        expect(notify.mock.calls[0][0].lost).toEqual({ at: SNAPSHOT.now - 600, terminals: 2 });
    });

    it('tells when the link was lost by the clock of the host', async () => {
        const notify = vi.spyOn(awayNotice, 'notifyWhileAway').mockResolvedValue();
        const { check, away } = harness();

        away(10);
        await check.look()!.report(IDENTITIES);
        expect(notify).toHaveBeenLastCalledWith(
            { identities: IDENTITIES, snapshot: SNAPSHOT, lost: { at: SNAPSHOT.now - 600, terminals: 2 } }, expect.anything());

        away(10);
        vi.mocked(runningTerminals.listRunningTerminals).mockResolvedValue({ terminals: [] });
        await check.look()!.report(IDENTITIES);
        expect(notify).toHaveBeenLastCalledWith({ identities: IDENTITIES, snapshot: { terminals: [] }, lost: undefined }, expect.anything());
    });

    it('gives a slow host 1.5 s and then says nothing', async () => {
        vi.useFakeTimers();
        const notify = vi.spyOn(awayNotice, 'notifyWhileAway');
        const { check, deps } = harness(() => new Promise(() => { /* half-dead link */ }));
        let done = false;
        void check.look()!.report(IDENTITIES).then(() => { done = true; });

        await vi.advanceTimersByTimeAsync(AWAY_LOOK_DEADLINE_MS);

        expect(done).toBe(true);
        expect(AWAY_LOOK_DEADLINE_MS).toBe(1500);
        expect(notify).not.toHaveBeenCalled();
        expect(deps.log.trace).toHaveBeenCalledWith(expect.stringContaining('Away notice skipped'));
    });

    it.each([
        ['the link is down', () => Promise.reject(new Error('SSH connection is closed'))],
        ['the exec throws', () => { throw new Error('SSH connection is closed'); }],
    ])('never rejects, reported or not: %s', async (_label, exec) => {
        const { check, away } = harness(exec as RawExec);

        await expect(check.look()!.report(IDENTITIES)).resolves.toBeUndefined();
        away(10);
        check.look(); // superseded before it could report: no unhandled rejection either
        await new Promise(resolve => setTimeout(resolve, 0));
    });

    it('says nothing about an answer it cannot read, and survives a verdict that throws', async () => {
        const notify = vi.spyOn(awayNotice, 'notifyWhileAway').mockRejectedValue(new Error('boom'));
        const { check, deps, away } = harness();
        await expect(check.look()!.report(IDENTITIES)).resolves.toBeUndefined();
        expect(deps.log.trace).toHaveBeenCalledWith('Away notice failed: boom');

        notify.mockClear();
        away(10);
        vi.mocked(runningTerminals.listRunningTerminals).mockResolvedValue(undefined);
        await check.look()!.report(IDENTITIES);
        expect(notify).not.toHaveBeenCalled();
    });
});
