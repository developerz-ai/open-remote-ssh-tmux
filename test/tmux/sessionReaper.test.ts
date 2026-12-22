import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_REAP_GRACE_SECONDS, SessionReaper } from '../../src/tmux/sessionReaper';
import { buildKillSessions, buildListSessions, sessionName } from '../../src/tmux/tmuxSession';

// The reaper is the anti-zombie backstop that complements the terminal provider:
// on a successful connect (and on manual refresh) it lists the remote's tmux
// sessions and kills exactly the *dead, detached* ones THIS extension owns — the
// corpses left when a pane's process exits but the session lingers (`remain-on-exit`),
// which the provider's create/close path can't clean up because no client is around
// to see them. The kill DECISION lives in the session model (`shouldReap`, 02); this
// module only orchestrates list -> parse -> decide -> kill. It is dependency-inverted
// (injected exec / clock / log, no ssh2 / vscode), so the whole contract is
// unit-testable here. It is deliberately conservative: an attached session, a session
// with a live pane (a detached long-running task — the point of the fork), a foreign
// session, or a just-created one are all left strictly untouched; a probe failure
// degrades to "reaped nothing" and never throws (reaping must never break the connect).

const HOST = 'example.com';
const WS = '/home/user/proj';

/** Deterministic owned session name for a slot in the test workspace. */
const ours = (slot: number): string => sessionName(HOST, WS, slot);

/** A fixed "now" (epoch seconds). Rows default to `OLD`, safely past any grace. */
const NOW = 1_700_000_000;
const OLD = NOW - 3600;

/**
 * One session as the list command reports it: a `__win <activity> <name>` line per window
 * (`windowRows` overrides how many — fewer than `windows` is a session the window list did
 * not fully cover; `windowRow: false` is none at all), then the
 * `tmux list-sessions -F` line: `<name> <attached> <windows> <created> <paneDead>`.
 * and a `__pane <dead> <name>` line per pane (`panes`, by default one per window as `paneDead`).
 * A reapable corpse is detached with a dead pane (`paneDead: true`); a live session
 * has `paneDead: false`. `windows` is ≥1 for any real session and is never the reap gate.
 */
const row = (
    name: string,
    attached: boolean,
    opts: { windows?: number; paneDead?: boolean; created?: number; activity?: number; windowRow?: boolean; windowRows?: number; panes?: boolean[] } = {},
): string => {
    const windows = opts.windows ?? 1;
    const created = opts.created ?? OLD;
    const activity = opts.activity ?? created;
    const session = `${name} ${attached ? 1 : 0} ${windows} ${created} ${opts.paneDead ? 1 : 0} a:${activity} o:`;
    const rows = opts.windowRow === false ? 0 : opts.windowRows ?? windows;
    return [
        ...Array.from({ length: rows }, () => `__win ${activity} ${name}`),
        ...(opts.panes ?? Array.from({ length: windows }, () => opts.paneDead ?? false)).map(dead => `__pane ${dead ? 1 : 0} ${name}`),
        session,
    ].join('\n');
};

/**
 * A `RemoteExec` that answers `list-sessions` with the given rows and a kill with one success
 * line per session, recording every command. A test can force a rejection (dead channel /
 * missed deadline) on the list or on the kill, or make the kill of one session come back with
 * another exit status and message (`code: undefined`: no line for it at all).
 */
function fakeExec(opts: {
    list?: string[];
    throwOnList?: boolean;
    throwOnKill?: boolean;
    failKillFor?: { name: string; stderr: string; code: number | undefined };
    listResult?: { stdout: string; stderr: string; code: number | undefined };
    /** The remote's own clock, as the list command reports it ahead of the rows. Defaults to
     * `NOW`; `null` leaves the clock line out (an answer that lost it). */
    remoteNow?: number | null;
} = {}) {
    const clock = opts.remoteNow === null ? [] : [`__now ${opts.remoteNow ?? NOW}`];
    const listOut = [...clock, ...(opts.list ?? [])].join('\n');
    return vi.fn(async (command: string): Promise<{ stdout: string; stderr: string; code: number | undefined }> => {
        if (command.includes('list-sessions')) {
            if (opts.throwOnList) {
                throw new Error('channel closed');
            }
            return opts.listResult ?? { stdout: listOut, stderr: '', code: 0 };
        }
        if (command.includes('kill-session')) {
            if (opts.throwOnKill) {
                throw new Error('kill failed');
            }
            const answers = namesIn(command).flatMap((name, index) => {
                const failed = opts.failKillFor && opts.failKillFor.name === name ? opts.failKillFor : { stderr: '', code: 0 };
                return failed.code === undefined ? [] : [`__has ${index} ${failed.code} ${failed.stderr}`];
            });
            return { stdout: answers.join('\n'), stderr: '', code: 0 };
        }
        return { stdout: '', stderr: '', code: 0 };
    });
}

function makeReaper(over: { exec?: ReturnType<typeof fakeExec>; now?: number; minAgeSeconds?: number; tmuxPath?: string; orphanMaxAgeDays?: number } = {}) {
    const exec = over.exec ?? fakeExec();
    const log = { info: vi.fn(), trace: vi.fn() };
    const reaper = new SessionReaper({
        exec,
        now: () => over.now ?? NOW,
        log,
        minAgeSeconds: over.minAgeSeconds,
        tmuxPath: over.tmuxPath,
        orphanMaxAgeDays: over.orphanMaxAgeDays,
    });
    return { reaper, exec, log };
}

/** The names a kill command was sent for. */
const namesIn = (command: string): string[] => /for s in (.*?); do/.exec(command)![1].split(' ').map(target => target.split('/')[0]);

/** Every session an exec was asked to kill, in order. */
const killRequests = (exec: ReturnType<typeof fakeExec>): string[] =>
    exec.mock.calls.map(call => call[0]).filter(command => command.includes('kill-session')).flatMap(namesIn);

describe('reap — selection (list -> parse -> shouldReap -> kill)', () => {
    it('lists and kills through the probed tmux path when given one', async () => {
        const exec = fakeExec({ list: [row(ours(0), false, { paneDead: true })] });
        const { reaper } = makeReaper({ exec, tmuxPath: '/opt/tmux' });

        await reaper.reap();

        expect(exec.mock.calls.map(call => call[0])).toEqual([
            buildListSessions('/opt/tmux'),
            buildKillSessions([{ name: ours(0), created: OLD }], { spareAttached: true, tmuxPath: '/opt/tmux' }),
        ]);
    });

    it('kills exactly the dead, detached session we own; leaves attached + foreign', async () => {
        const exec = fakeExec({
            list: [
                row(ours(0), false, { paneDead: true }),  // ours, detached, dead pane  -> reap
                row(ours(1), true, { paneDead: true }),   // ours, attached (dead pane) -> keep
                row('main', false, { paneDead: true }),   // foreign, dead pane         -> keep (not ours)
            ],
        });
        const { reaper, log } = makeReaper({ exec });

        const reaped = await reaper.reap();

        expect(killRequests(exec)).toEqual([ours(0)]);
        expect(reaped.killed).toBe(1);
        expect(log.info).toHaveBeenCalledTimes(1);
    });

    // With `remain-on-exit on` in the user's config, a window a program opened next to the
    // terminal stays when its command ends. While that one was current, the session read as a
    // corpse and was killed with the live terminal in the other window.
    it('a dead pane beside a live one is not a corpse', async () => {
        const exec = fakeExec({ list: [row(ours(0), false, { windows: 2, paneDead: true, panes: [false, true] })] });
        const { reaper } = makeReaper({ exec });

        expect(await reaper.reap()).toEqual({ killed: 0, orphansKept: 1, orphansTotal: 1 });
        expect(killRequests(exec)).toEqual([]);
    });

    it('a session whose panes were not reported is not a corpse', async () => {
        const exec = fakeExec({ list: [row(ours(0), false, { paneDead: true, panes: [] })] });
        expect((await makeReaper({ exec }).reaper.reap()).killed).toBe(0);
    });

    it('never kills a live detached session (a detached long-running task) — counts it as kept', async () => {
        const exec = fakeExec({ list: [row(ours(0), false, { windows: 2, paneDead: false })] });
        const { reaper, log } = makeReaper({ exec });

        expect(await reaper.reap()).toEqual({ killed: 0, orphansKept: 1, orphansTotal: 1 });
        expect(killRequests(exec)).toEqual([]);
        expect(log.info).toHaveBeenCalledWith('tmux housekeeping: 0 killed, 1 old sessions kept');
    });

    it('reaps every dead detached owned session in one pass, logged as one count line', async () => {
        const exec = fakeExec({ list: [row(ours(0), false, { paneDead: true }), row(ours(3), false, { paneDead: true })] });
        const { reaper, log } = makeReaper({ exec });

        expect((await reaper.reap()).killed).toBe(2);
        expect(killRequests(exec)).toEqual([ours(0), ours(3)]);
        expect(log.info).toHaveBeenCalledTimes(1);
        expect(log.info).toHaveBeenCalledWith(expect.stringContaining('2'));
    });

    it('reaps nothing and logs nothing when the server has no sessions', async () => {
        const exec = fakeExec({ list: ['no server running on /tmp/tmux-1000/default'] });
        const { reaper, log } = makeReaper({ exec });

        expect((await reaper.reap()).killed).toBe(0);
        expect(killRequests(exec)).toEqual([]);
        expect(log.info).not.toHaveBeenCalled();
    });
});

describe('reap — startup grace (injected clock)', () => {
    it('spares a young dead session younger than the grace, reaps it once past the grace', async () => {
        const young = fakeExec({ list: [row(ours(0), false, { paneDead: true, created: NOW })] });
        const youngReaper = makeReaper({ exec: young, now: NOW });
        expect((await youngReaper.reaper.reap()).killed).toBe(0);
        expect(killRequests(young)).toEqual([]);

        const aged = fakeExec({ list: [row(ours(0), false, { paneDead: true, created: NOW - DEFAULT_REAP_GRACE_SECONDS })] });
        const agedReaper = makeReaper({ exec: aged, now: NOW });
        expect((await agedReaper.reaper.reap()).killed).toBe(1);
        expect(killRequests(aged)).toEqual([ours(0)]);
    });
});

describe('reap — failure handling (never breaks the connect)', () => {
    it('logs and returns 0 when list-sessions fails — no throw, no kills', async () => {
        const exec = fakeExec({ throwOnList: true });
        const { reaper, log } = makeReaper({ exec });

        await expect(reaper.reap()).resolves.toEqual({ killed: 0, orphansKept: 0, orphansTotal: 0 });
        expect(killRequests(exec)).toEqual([]);
        expect(log.trace).toHaveBeenCalled();
        expect(log.info).not.toHaveBeenCalled();
    });

    // One round trip however many there are: at 200 ms per round trip, a kill each made the
    // first connect after a long absence busy for seconds.
    it('kills them all in one command; when it cannot be delivered nothing counts and nothing throws', async () => {
        const exec = fakeExec({
            list: [row(ours(0), false, { paneDead: true }), row(ours(1), false, { paneDead: true })],
            throwOnKill: true,
        });
        const { reaper, log } = makeReaper({ exec });

        expect((await reaper.reap()).killed).toBe(0);
        expect(exec).toHaveBeenCalledTimes(2); // the list, one kill, no retry
        expect(killRequests(exec)).toEqual([ours(0), ours(1)]);
        expect(log.trace).toHaveBeenCalled();
    });
});

describe('reap — a kill counts only when it landed', () => {
    it('does not count a kill tmux refused (non-zero exit, session still there)', async () => {
        const exec = fakeExec({
            list: [row(ours(0), false, { paneDead: true }), row(ours(1), false, { paneDead: true })],
            failKillFor: { name: ours(0), stderr: 'protocol version mismatch (client 8, server 7)', code: 1 },
        });
        const { reaper, log } = makeReaper({ exec });

        expect((await reaper.reap()).killed).toBe(1);
        expect(log.trace).toHaveBeenCalled();
    });

    it('does not count a kill whose exit status never came back', async () => {
        const exec = fakeExec({
            list: [row(ours(0), false, { paneDead: true })],
            failKillFor: { name: ours(0), stderr: '', code: undefined },
        });
        const { reaper, log } = makeReaper({ exec });

        expect((await reaper.reap()).killed).toBe(0);
        expect(log.info).not.toHaveBeenCalled();
    });

    // Another machine attached between the list and the kill (a round trip apart): the remote
    // decides at the moment of the kill, so the terminal just opened there is not shot down.
    it('keeps a session somebody attached to in the meantime', async () => {
        const exec = fakeExec({
            list: [row(ours(0), false, { activity: NOW - 99 * 86400 })],
            failKillFor: { name: ours(0), stderr: '__spared', code: 0 },
        });
        const { reaper } = makeReaper({ exec });

        expect(await reaper.reap()).toEqual({ killed: 0, orphansKept: 1, orphansTotal: 1 });
    });

    it('counts a session that was already gone when the kill arrived', async () => {
        const exec = fakeExec({
            list: [row(ours(0), false, { paneDead: true })],
            failKillFor: { name: ours(0), stderr: `can't find session: ${ours(0)}`, code: 1 },
        });
        const { reaper } = makeReaper({ exec });

        expect((await reaper.reap()).killed).toBe(1);
    });

    it('reads a failed list (tmux not runnable) as "could not list", not as zero sessions', async () => {
        const exec = fakeExec({ listResult: { stdout: '', stderr: 'sh: 1: tmux: not found', code: 127 } });
        const { reaper, log } = makeReaper({ exec });

        expect((await reaper.reap()).killed).toBe(0);
        expect(log.trace).toHaveBeenCalled();
    });
});

describe('killWorkspaceSessions — force-kill this workspace (manual escape hatch)', () => {
    const OTHER_WS = '/home/user/other';
    /** An owned session name for a slot in a DIFFERENT workspace on the same host. */
    const otherWs = (slot: number): string => sessionName(HOST, OTHER_WS, slot);

    it('kills EVERY session of this workspace — attached or with live windows too — and nothing else', async () => {
        const exec = fakeExec({
            list: [
                row(ours(0), false),                    // ours, detached        -> kill
                row(ours(1), true, { windows: 2 }),     // ours, attached + live -> kill (force ignores state)
                row(otherWs(0), false),                 // sibling workspace     -> keep (different hash)
                row('main', false, { windows: 3 }),     // foreign               -> keep (not ours)
            ],
        });
        const { reaper, log } = makeReaper({ exec });

        const outcome = await reaper.killWorkspaceSessions([{ hostKey: HOST, workspaceKey: WS }]);

        expect(killRequests(exec)).toEqual([ours(0), ours(1)]);
        expect(outcome).toEqual({ killed: 2, failed: 0 });
        expect(log.info).toHaveBeenCalledTimes(1);
    });

    it('kills a young session (no startup grace on an explicit force)', async () => {
        const exec = fakeExec({ list: [row(ours(0), false, { created: NOW })] });
        const { reaper } = makeReaper({ exec, now: NOW });

        expect(await reaper.killWorkspaceSessions([{ hostKey: HOST, workspaceKey: WS }])).toEqual({ killed: 1, failed: 0 });
        expect(killRequests(exec)).toEqual([ours(0)]);
    });

    it('reports nothing killed and logs nothing when this workspace has no sessions', async () => {
        const exec = fakeExec({ list: [row(otherWs(0), false), row('main', true)] });
        const { reaper, log } = makeReaper({ exec });

        expect(await reaper.killWorkspaceSessions([{ hostKey: HOST, workspaceKey: WS }])).toEqual({ killed: 0, failed: 0 });
        expect(killRequests(exec)).toEqual([]);
        expect(log.info).not.toHaveBeenCalled();
    });

    it('resolves undefined (could not list) without throwing when list-sessions fails', async () => {
        const exec = fakeExec({ throwOnList: true });
        const { reaper, log } = makeReaper({ exec });

        await expect(reaper.killWorkspaceSessions([{ hostKey: HOST, workspaceKey: WS }])).resolves.toBeUndefined();
        expect(killRequests(exec)).toEqual([]);
        expect(log.trace).toHaveBeenCalled();
    });

    it('reports every session as failed when the kill cannot be delivered, and never throws', async () => {
        const exec = fakeExec({ list: [row(ours(0), false), row(ours(1), false)], throwOnKill: true });
        const { reaper } = makeReaper({ exec });

        await expect(reaper.killWorkspaceSessions([{ hostKey: HOST, workspaceKey: WS }])).resolves.toEqual({ killed: 0, failed: 2 });
        expect(killRequests(exec)).toEqual([ours(0), ours(1)]);
    });

    it('counts a kill tmux refused as failed, not killed', async () => {
        const exec = fakeExec({
            list: [row(ours(0), false), row(ours(1), false)],
            failKillFor: { name: ours(1), stderr: 'error connecting to /tmp/tmux-1000/default (Permission denied)', code: 1 },
        });
        const { reaper, log } = makeReaper({ exec });

        await expect(reaper.killWorkspaceSessions([{ hostKey: HOST, workspaceKey: WS }])).resolves.toEqual({ killed: 1, failed: 1 });
        expect(log.info).toHaveBeenCalledWith(expect.stringContaining('1'));
    });
});

describe('reap — orphan aging (05: remote.SSH.tmux.orphanMaxAgeDays)', () => {
    const DAY = 86400;

    it('kills a detached session of ours idle past the limit, keeps a recent one, counts both', async () => {
        const exec = fakeExec({
            list: [
                row(ours(0), false, { activity: NOW - 15 * DAY }),  // aged orphan  -> kill
                row(ours(1), false, { activity: NOW - 2 * DAY }),   // recent orphan -> keep, counted
                row(ours(2), true, { activity: NOW - 99 * DAY }),   // attached      -> keep, not an orphan
                row('main', false, { activity: NOW - 99 * DAY }),   // foreign       -> never touched
            ],
        });
        const { reaper, log } = makeReaper({ exec, orphanMaxAgeDays: 14 });

        expect(await reaper.reap()).toEqual({ killed: 1, orphansKept: 1, orphansTotal: 2 });
        expect(killRequests(exec)).toEqual([ours(0)]);
        expect(log.info).toHaveBeenCalledWith('tmux housekeeping: 1 killed, 1 old sessions kept');
    });

    it('0 disables aging: nothing is killed, every orphan is kept', async () => {
        const exec = fakeExec({ list: [row(ours(0), false, { activity: NOW - 400 * DAY })] });
        const { reaper } = makeReaper({ exec, orphanMaxAgeDays: 0 });

        expect(await reaper.reap()).toEqual({ killed: 0, orphansKept: 1, orphansTotal: 1 });
        expect(killRequests(exec)).toEqual([]);
    });

    it('defaults to the documented 14 days when no limit is configured', async () => {
        const exec = fakeExec({ list: [row(ours(0), false, { activity: NOW - 14 * DAY })] });
        const { reaper } = makeReaper({ exec });

        expect((await reaper.reap()).killed).toBe(1);
    });

    it('never kills a session this window is about to restore (protected), however old', async () => {
        const exec = fakeExec({ list: [row(ours(0), false, { activity: NOW - 99 * DAY })] });
        const { reaper } = makeReaper({ exec, orphanMaxAgeDays: 14 });

        expect(await reaper.reap({ protect: [ours(0)] })).toEqual({ killed: 0, orphansKept: 0, orphansTotal: 0 });
        expect(killRequests(exec)).toEqual([]);
    });

    it('an aged orphan whose kill is not confirmed is reported as kept, not killed', async () => {
        const exec = fakeExec({
            list: [row(ours(0), false, { activity: NOW - 30 * DAY })],
            failKillFor: { name: ours(0), stderr: 'protocol version mismatch', code: 1 },
        });
        const { reaper } = makeReaper({ exec, orphanMaxAgeDays: 14 });

        expect(await reaper.reap()).toEqual({ killed: 0, orphansKept: 1, orphansTotal: 1 });
    });
});

// Every epoch in a `list-sessions` row is the REMOTE's. Aging them against the local clock
// made the verdict depend on how far apart two machines' clocks are: a laptop whose clock
// runs 20 days ahead reaped sessions that had been used the day before.
describe('reap — ages against the remote clock, never the local one', () => {
    const DAY = 86400;

    it('a local clock 20 days ahead does not reap a session idle for one day', async () => {
        const exec = fakeExec({ remoteNow: NOW, list: [row(ours(0), false, { activity: NOW - DAY })] });
        const { reaper } = makeReaper({ exec, now: NOW + 20 * DAY, orphanMaxAgeDays: 14 });

        expect(await reaper.reap()).toEqual({ killed: 0, orphansKept: 1, orphansTotal: 1 });
        expect(killRequests(exec)).toEqual([]);
    });

    it('a local clock 20 days behind still reaps a session idle for 15 days', async () => {
        const exec = fakeExec({ remoteNow: NOW, list: [row(ours(0), false, { activity: NOW - 15 * DAY })] });
        const { reaper } = makeReaper({ exec, now: NOW - 20 * DAY, orphanMaxAgeDays: 14 });

        expect(await reaper.reap()).toEqual({ killed: 1, orphansKept: 0, orphansTotal: 1 });
    });

    // Without the remote's clock there is nothing sound to age against: orphans are counted
    // and kept. A corpse needs no clock to be a corpse — only its short startup grace, for
    // which the local clock is good enough.
    it('no remote clock in the answer: orphans are kept, corpses are still reaped', async () => {
        const exec = fakeExec({
            remoteNow: null,
            list: [
                row(ours(0), false, { activity: NOW - 99 * DAY }),
                row(ours(1), false, { paneDead: true }),
            ],
        });
        const { reaper, log } = makeReaper({ exec, orphanMaxAgeDays: 14 });

        expect(await reaper.reap()).toEqual({ killed: 1, orphansKept: 1, orphansTotal: 1 });
        expect(killRequests(exec)).toEqual([ours(1)]);
        expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('remote clock'));
    });

    // Windows and sessions are one snapshot, so a session without a window line is data
    // that did not arrive: its last output is unknown, and it is kept.
    it('a session the window list did not cover is never aged out', async () => {
        const exec = fakeExec({
            list: [
                row(ours(0), false, { activity: NOW - 99 * DAY, windowRow: false }),
                row(ours(1), false, { activity: NOW - 99 * DAY }),
            ],
        });
        const { reaper } = makeReaper({ exec, orphanMaxAgeDays: 14 });

        expect(await reaper.reap()).toEqual({ killed: 1, orphansKept: 1, orphansTotal: 2 });
        expect(killRequests(exec)).toEqual([ours(1)]);
    });

    // Two windows, one reported: the other may hold the live task. Kept, and counted.
    it('a session with a window the list did not report is never aged out', async () => {
        const exec = fakeExec({
            list: [
                row(ours(0), false, { activity: NOW - 99 * DAY, windows: 2, windowRows: 1 }),
                row(ours(1), false, { activity: NOW - 99 * DAY, windows: 2 }),
            ],
        });
        const { reaper } = makeReaper({ exec, orphanMaxAgeDays: 14 });

        expect(await reaper.reap()).toEqual({ killed: 1, orphansKept: 1, orphansTotal: 2 });
        expect(killRequests(exec)).toEqual([ours(1)]);
    });

    // A board without a battery-backed clock boots into the past and jumps ahead once it has
    // the time: a terminal opened in between looks weeks old. Nothing here outlives a boot, so
    // activity from before it means the clock moved, and the age is unknown.
    it('activity from before the host booted is a moved clock, not an old session', async () => {
        const list = [`__boot ${NOW - 60}`, row(ours(0), false, { activity: NOW - 99 * DAY })];
        expect(await makeReaper({ exec: fakeExec({ list }) }).reaper.reap()).toEqual({ killed: 0, orphansKept: 1, orphansTotal: 1 });
        const longUp = [`__boot ${NOW - 100 * DAY}`, row(ours(0), false, { activity: NOW - 99 * DAY })];
        expect((await makeReaper({ exec: fakeExec({ list: longUp }) }).reaper.reap()).killed).toBe(1);
    });

    it('measures the corpse grace on the remote clock too', async () => {
        const exec = fakeExec({ remoteNow: NOW, list: [row(ours(0), false, { paneDead: true, created: NOW - 2 })] });
        const { reaper } = makeReaper({ exec, now: NOW + 20 * DAY });

        expect(await reaper.reap()).toEqual({ killed: 0, orphansKept: 0, orphansTotal: 0 });
    });
});

describe('killWorkspaceSessions / countWorkspaceSessions — several identities (05: legacy + canonical)', () => {
    const LEGACY = { hostKey: 'myvps', workspaceKey: '/home/user/proj/' };
    const CANON = { hostKey: 'user@203.0.113.7:22', workspaceKey: '/home/user/proj' };
    const legacy = (slot: number): string => sessionName(LEGACY.hostKey, LEGACY.workspaceKey, slot);
    const canon = (slot: number): string => sessionName(CANON.hostKey, CANON.workspaceKey, slot);

    it('kills the sessions of every identity given, nothing else', async () => {
        const exec = fakeExec({ list: [row(canon(0), false), row(legacy(0), true), row(ours(0), false), row('main', false)] });
        const { reaper } = makeReaper({ exec });

        expect(await reaper.killWorkspaceSessions([CANON, LEGACY])).toEqual({ killed: 2, failed: 0 });
        expect(killRequests(exec)).toEqual([canon(0), legacy(0)]);
    });

    it('counts this workspace\'s sessions without killing any', async () => {
        const exec = fakeExec({ list: [row(canon(0), true), row(canon(3), false), row(legacy(1), false), row(ours(0), false)] });
        const { reaper } = makeReaper({ exec });

        expect(await reaper.countWorkspaceSessions([CANON, LEGACY])).toBe(3);
        expect(killRequests(exec)).toEqual([]);
    });

    it('count resolves undefined when the sessions could not be listed', async () => {
        const { reaper } = makeReaper({ exec: fakeExec({ throwOnList: true }) });

        expect(await reaper.countWorkspaceSessions([CANON])).toBeUndefined();
    });
});
