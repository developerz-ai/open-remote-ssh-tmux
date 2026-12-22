import { describe, expect, it } from 'vitest';
import { parseListSessionsBoot, reapVerdict, shouldReap } from '../../src/tmux/tmuxSession';

// Which sessions housekeeping may kill, with the clock injected. When in doubt: keep.

// sha1-12 of `host + ' ' + workspacePath`, pinned.
const HASH_PROJ = '92fc6cc41565';   // 'example.com /home/user/proj'

describe('shouldReap', () => {
    // A reapable corpse: OURS, detached, and its pane is dead — the process exited
    // but the session lingers under `remain-on-exit`. `windows` is ≥1 even for a
    // corpse (tmux destroys a zero-window session), so it is never the reap signal;
    // `paneDead` is.
    const corpse = (over: Partial<Parameters<typeof shouldReap>[0]> = {}) => ({
        name: `code-${HASH_PROJ}-0`,
        attached: false,
        windows: 1,
        paneDead: true,
        createdEpoch: 1000,
        ...over,
    });

    it('reaps an ours + detached + dead-pane corpse', () => {
        expect(shouldReap(corpse(), 5000)).toBe(true);
    });

    it('never reaps an attached session, even a dead-pane one (someone is viewing it)', () => {
        expect(shouldReap(corpse({ attached: true }), 5000)).toBe(false);
    });

    it('never reaps a live detached session (a detached Claude Code run must survive)', () => {
        // A non-dead pane is left alone regardless of window count — the point of the fork.
        expect(shouldReap(corpse({ paneDead: false }), 5000)).toBe(false);
        expect(shouldReap(corpse({ paneDead: false, windows: 3 }), 5000)).toBe(false);
    });

    it('never reaps on window count alone — windows === 0 is unreachable, not a signal', () => {
        // tmux destroys a session when its last window closes (`remain-on-exit off`),
        // so a live-pane / zero-window row is a shape real tmux never emits. Guards the
        // old dead predicate (`windows === 0`) from creeping back.
        expect(shouldReap(corpse({ paneDead: false, windows: 0 }), 5000)).toBe(false);
    });

    it('never reaps a foreign session, even a detached dead-pane one', () => {
        const foreign = (name: string) => ({ name, attached: false, windows: 1, paneDead: true, createdEpoch: 1000 });
        expect(shouldReap(foreign('main'), 5000)).toBe(false);
        expect(shouldReap(foreign('code'), 5000)).toBe(false);
        expect(shouldReap(foreign('codex-x'), 5000)).toBe(false);
    });

    it('respects a minimum-age grace window (guards create/list races)', () => {
        expect(shouldReap(corpse({ createdEpoch: 1000 }), 1005, { minAgeSeconds: 10 })).toBe(false);
        expect(shouldReap(corpse({ createdEpoch: 1000 }), 1020, { minAgeSeconds: 10 })).toBe(true);
    });
});

describe('shouldReap / reapVerdict: orphan aging (05)', () => {
    const DAY = 86400;
    const NOW = 1_800_000_000;
    // Ours by name, detached, live pane, last touched `idleDays` ago.
    const orphan = (idleDays: number, over: Partial<Parameters<typeof shouldReap>[0]> = {}) => ({
        name: `code-${HASH_PROJ}-0`,
        attached: false,
        windows: 1,
        paneDead: false,
        createdEpoch: NOW - 100 * DAY,
        activityEpoch: NOW - idleDays * DAY,
        ...over,
    });

    it('reaps a detached session of ours idle past the limit', () => {
        expect(shouldReap(orphan(15), NOW, { orphanMaxAgeDays: 14 })).toBe(true);
        expect(reapVerdict(orphan(15), NOW, { orphanMaxAgeDays: 14 })).toBe('reap-orphan');
    });

    it('keeps one active within the limit, counted as an orphan', () => {
        expect(shouldReap(orphan(13), NOW, { orphanMaxAgeDays: 14 })).toBe(false);
        expect(reapVerdict(orphan(13), NOW, { orphanMaxAgeDays: 14 })).toBe('orphan');
    });

    it('never reaps an attached session, however old', () => {
        expect(shouldReap(orphan(400, { attached: true }), NOW, { orphanMaxAgeDays: 14 })).toBe(false);
        expect(reapVerdict(orphan(400, { attached: true }), NOW, { orphanMaxAgeDays: 14 })).toBe('keep');
    });

    it('never reaps a foreign name, however old', () => {
        for (const name of ['main', 'code', 'code-notes', `code-${HASH_PROJ}-007`]) {
            expect(shouldReap(orphan(400, { name }), NOW, { orphanMaxAgeDays: 14 })).toBe(false);
            expect(reapVerdict(orphan(400, { name }), NOW, { orphanMaxAgeDays: 14 })).toBe('keep');
        }
    });

    it('0 (or no setting) disables aging — the session is only counted', () => {
        expect(shouldReap(orphan(400), NOW, { orphanMaxAgeDays: 0 })).toBe(false);
        expect(shouldReap(orphan(400), NOW)).toBe(false);
        expect(reapVerdict(orphan(400), NOW, { orphanMaxAgeDays: 0 })).toBe('orphan');
    });

    it('rejects a nonsensical limit (negative, fractional, NaN) as disabled', () => {
        for (const days of [-1, 1.5, Number.NaN]) {
            expect(shouldReap(orphan(400), NOW, { orphanMaxAgeDays: days })).toBe(false);
        }
    });

    it('keeps a session whose activity could not be read (no evidence of age)', () => {
        expect(shouldReap(orphan(400, { activityEpoch: undefined }), NOW, { orphanMaxAgeDays: 14 })).toBe(false);
    });

    it('an owner tag naming another machine does not protect a detached, aged session', () => {
        expect(shouldReap(orphan(15, { owner: '1a2b3c4d-0011aabb' }), NOW, { orphanMaxAgeDays: 14 })).toBe(true);
    });

    it('activity from before the host booted says nothing about its age (the clock was moved)', () => {
        expect(reapVerdict(orphan(400), NOW, { orphanMaxAgeDays: 14, bootedAt: NOW - 300 * DAY })).toBe('orphan');
        expect(reapVerdict(orphan(15), NOW, { orphanMaxAgeDays: 14, bootedAt: NOW - 300 * DAY })).toBe('reap-orphan');
        expect(parseListSessionsBoot('__now 5\n__boot 1700000000\n')).toBe(1700000000);
        expect(parseListSessionsBoot('__now 5\n')).toBeUndefined();
    });

    it('a corpse is still a corpse (dead pane wins, no aging needed)', () => {
        expect(reapVerdict(orphan(0, { paneDead: true }), NOW)).toBe('reap-corpse');
    });
});
