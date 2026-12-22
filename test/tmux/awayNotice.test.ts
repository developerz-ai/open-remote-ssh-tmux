import { describe, expect, it, vi } from 'vitest';
import { AWAY_SHOW_ACTION, type AwayNoticeInput, decideAwayNotice, describeAwayNotice, notifyWhileAway } from '../../src/tmux/awayNotice';
import type { RunningTerminal } from '../../src/tmux/runningTerminals';
import { sessionName } from '../../src/tmux/tmuxSession';

// One notification when a window comes back to a folder whose terminals ran on without it. The
// table below is the whole rule: everything it does not name is silence.

const IDENTITY = { hostKey: 'dev@example.com:22', workspaceKey: '/srv/api' };
const OWNER = '0123abcd-89ef4567';
const OTHER = '99999999-88888888';
const CLOSED = 1700000000;
/** An hour after the window closed. */
const NOW = CLOSED + 3600;
const name = (slot: number, workspaceKey = IDENTITY.workspaceKey): string => sessionName(IDENTITY.hostKey, workspaceKey, slot);

/** `claude` was running when the window closed and has since ended. */
function terminal(changes: Partial<RunningTerminal> = {}): RunningTerminal {
    return {
        session: name(0), slot: 0, program: 'bash', createdAt: CLOSED - 9999, lastOutputAt: CLOSED + 100,
        lastInputAt: CLOSED - 60, attached: false, owner: OWNER, closedBy: { client: OWNER, at: CLOSED }, programAtClose: 'claude', ...changes,
    };
}

/** Still running, kept printing for a while after the window closed, quiet since. */
const quiet = (changes: Partial<RunningTerminal> = {}): RunningTerminal => terminal({ program: 'claude', lastOutputAt: NOW - 2400, ...changes });

function decide(terminals: RunningTerminal[], changes: Partial<AwayNoticeInput> = {}, now: number | undefined = NOW) {
    return decideAwayNotice({ snapshot: { now, terminals }, identities: [IDENTITY], ...changes });
}

describe('decideAwayNotice: finished', () => {
    it('the program from back then gave way to a shell prompt', () => {
        expect(decide([terminal()])).toEqual({ kind: 'changed', changes: [{ kind: 'finished', session: name(0), program: 'claude' }] });
    });

    it.each<[string, Partial<RunningTerminal>]>([
        ['it was a shell already', { programAtClose: 'zsh' }],
        ['nothing was recorded (closed by an older version)', { programAtClose: undefined }],
        ['another program runs now', { program: 'vim' }],
        ['the program now is unknown', { program: '' }],
        ['no window closed it', { closedBy: undefined }],
        ['another window has attached since', { owner: OTHER }],
        ['it carries no owner', { owner: undefined }],
        ['it belongs to another folder', { session: name(0, '/srv/other') }],
        // The marker of a connection the host gave up on long after the window had a new one.
        ['somebody has typed into it since', { lastInputAt: CLOSED + 1 }],
        ['it cannot be told whether somebody has', { lastInputAt: undefined }],
    ])('silence when %s', (_why, changes) => {
        expect(decide([terminal(changes)])).toBeUndefined();
    });

    it('a window that was gone for less than five minutes is a reload, not an absence', () => {
        expect(decide([terminal()], {}, CLOSED + 299)).toBeUndefined();
        expect(decide([terminal()], {}, CLOSED + 300)).toBeDefined();
    });

    it('an attached terminal counts too: the closed window\'s client lingers for hours', () => {
        expect(decide([terminal({ attached: true })])).toBeDefined();
    });
});

describe('decideAwayNotice: quiet', () => {
    it('it kept printing after the window closed, then stopped', () => {
        expect(decide([quiet()])).toEqual({ kind: 'changed', changes: [{ kind: 'quiet', session: name(0), program: 'claude', quietSeconds: 2400 }] });
    });

    // vim, less and an idle dev server print nothing once nobody is there.
    it('needs output at least a minute after the close', () => {
        expect(decide([quiet({ lastOutputAt: CLOSED + 59 })])).toBeUndefined();
        expect(decide([quiet({ lastOutputAt: CLOSED + 60 })])).toBeDefined();
    });

    it('needs two minutes of silence', () => {
        expect(decide([quiet({ lastOutputAt: NOW - 119 })])).toBeUndefined();
        expect(decide([quiet({ lastOutputAt: NOW - 120 })])).toBeDefined();
    });
});

describe('decideAwayNotice: restarted', () => {
    /** The window had two terminals on screen when it lost the host at `CLOSED`. */
    const after = (bootedAt: number | undefined, lost: AwayNoticeInput['lost'] = { at: CLOSED, terminals: 2 }, terminals: RunningTerminal[] = []) =>
        decideAwayNotice({ snapshot: { now: NOW, bootedAt, terminals }, identities: [IDENTITY], lost });

    it('the host went down under this window\'s terminals', () => {
        expect(after(CLOSED + 40)).toEqual({ kind: 'restarted', ended: 2 });
        expect(after(CLOSED + 600)).toBeDefined(); // servers can take their time
        expect(after(CLOSED - 30)).toBeDefined(); // the dead link was noticed after the host was back up
    });

    // Closed on another machine, or cleaned up as unused, and only then the restart.
    it('silence when the terminals may have ended long before it', () => {
        expect(after(CLOSED + 601)).toBeUndefined();
    });

    it('silence when it did not restart since, or that is unknown', () => {
        expect(after(CLOSED - 121)).toBeUndefined();
        expect(after(undefined)).toBeUndefined();
    });

    it('silence when this window had no terminal, or did not see its connection end', () => {
        expect(after(CLOSED + 40, { at: CLOSED, terminals: 0 })).toBeUndefined();
        expect(decideAwayNotice({ snapshot: { now: NOW, bootedAt: CLOSED + 40, terminals: [] }, identities: [IDENTITY] })).toBeUndefined();
    });

    // In a container the boot time is its host's. A terminal of anyone older than it says that
    // the terminals were not ended by it.
    it('silence when any terminal is older than the restart', () => {
        const survivor = terminal({ session: name(0, '/srv/other'), createdAt: CLOSED });
        expect(after(CLOSED + 40, undefined, [survivor])).toBeUndefined();
        expect(after(CLOSED + 40, undefined, [{ ...survivor, createdAt: CLOSED + 900 }])).toBeDefined();
    });
});

describe('decideAwayNotice: nothing to go by', () => {
    it('silence without a snapshot or without the remote\'s clock', () => {
        expect(decideAwayNotice({ snapshot: undefined, identities: [IDENTITY], lost: { at: 1, terminals: 1 } })).toBeUndefined();
        expect(decideAwayNotice({ snapshot: { terminals: [terminal()] }, identities: [IDENTITY] })).toBeUndefined();
    });

    it('a remote clock that went backwards is silence', () => {
        expect(decide([terminal()], {}, CLOSED - 5)).toBeUndefined();
    });
});

describe('describeAwayNotice', () => {
    const text = (...terminals: RunningTerminal[]): string => describeAwayNotice(decide(terminals.map((entry, slot) => ({ ...entry, session: name(slot) })))!);

    it('one terminal', () => {
        expect(text(terminal({ programAtClose: 'npm' }))).toBe('npm finished while you were away.');
        expect(text(quiet())).toBe('claude has been quiet for 40 min.');
    });

    it('words the silence in the unit that fits', () => {
        const silent = (quietSeconds: number): string =>
            describeAwayNotice({ kind: 'changed', changes: [{ kind: 'quiet', session: name(0), program: 'claude', quietSeconds }] });
        expect(silent(120)).toContain('for 2 min.');
        expect(silent(3599)).toContain('for 59 min.');
        expect(silent(3 * 3600 + 5)).toContain('for 3 h.');
        expect(silent(49 * 3600)).toContain('for 2 days.');
    });

    it('several terminals in one sentence', () => {
        expect(text(terminal({ programAtClose: 'npm' }), quiet(), terminal({ programAtClose: 'cargo' })))
            .toBe('3 terminals changed while you were away: claude is quiet; npm and cargo finished.');
        expect(text(quiet(), quiet())).toBe('2 terminals changed while you were away: claude (2) are quiet.');
    });

    it('names at most three programs per group', () => {
        expect(text(...['a', 'b', 'c', 'd', 'e'].map(programAtClose => terminal({ programAtClose }))))
            .toBe('5 terminals changed while you were away: a, b, c and 2 more finished.');
    });

    it('a restart', () => {
        expect(describeAwayNotice({ kind: 'restarted', ended: 3 })).toBe('This host restarted, which ended 3 terminals from this folder.');
        expect(describeAwayNotice({ kind: 'restarted', ended: 1 })).toBe('This host restarted, which ended 1 terminal from this folder.');
    });

    it('never says tmux', () => {
        expect([text(quiet()), text(terminal()), describeAwayNotice({ kind: 'restarted', ended: 1 })].join()).not.toMatch(/tmux|session/i);
    });
});

describe('notifyWhileAway', () => {
    const input = (terminals: RunningTerminal[]): AwayNoticeInput => ({ snapshot: { now: NOW, terminals }, identities: [IDENTITY] });
    const deps = (answer: string | undefined) => ({ show: vi.fn<(message: string, ...items: string[]) => Promise<string | undefined>>(async () => answer), reveal: vi.fn(), log: { trace: vi.fn() } });

    it('shows one notification and reveals the terminals on Show', async () => {
        const given = deps(AWAY_SHOW_ACTION);
        await notifyWhileAway(input([terminal(), quiet({ session: name(1) })]), given);
        expect(given.show).toHaveBeenCalledTimes(1);
        expect(given.show.mock.calls[0]).toEqual([expect.stringMatching(/^2 terminals changed/), 'Show']);
        expect(given.reveal).toHaveBeenCalledWith(expect.objectContaining({ kind: 'changed' }));
    });

    it('reveals nothing when it is dismissed, shows nothing when there is nothing to say', async () => {
        const dismissed = deps(undefined);
        await notifyWhileAway(input([terminal()]), dismissed);
        expect(dismissed.reveal).not.toHaveBeenCalled();
        const silent = deps(AWAY_SHOW_ACTION);
        await notifyWhileAway(input([]), silent);
        expect(silent.show).not.toHaveBeenCalled();
    });

    it('offers no button after a restart: there is nothing left to show', async () => {
        const given = deps(undefined);
        await notifyWhileAway({ snapshot: { now: NOW, bootedAt: NOW - 5, terminals: [] }, identities: [IDENTITY], lost: { at: NOW - 60, terminals: 1 } }, given);
        expect(given.show.mock.calls[0]).toHaveLength(1);
    });

    it('never rejects', async () => {
        const failing = { ...deps(undefined), show: vi.fn(async () => { throw new Error('window gone'); }) };
        await expect(notifyWhileAway(input([terminal()]), failing)).resolves.toBeUndefined();
        expect(failing.log.trace).toHaveBeenCalledWith(expect.stringContaining('window gone'));
    });
});
