import { describe, expect, it } from 'vitest';
import { RESTORE_SOCKET } from '../../src/tmux/socketRecovery';
import {
    buildListClientPidsCommand,
    buildListClientsCommand,
    buildListSessions,
    parseListClientPids,
    parseListClients,
    parseListSessions,
    parseListSessionsClock,
    readListSessionsResult,
    shouldReap,
} from '../../src/tmux/tmuxSession';

// The list commands and their parsers. Sessions are killed on what these return, so every gap in an
// answer has to read as "unknown".

// sha1-12 of `host + ' ' + workspacePath`, pinned.
const HASH_PROJ = '92fc6cc41565';   // 'example.com /home/user/proj'

describe('buildListSessions', () => {
    it('uses a stable -F format — never parses human output', () => {
        // `#{pane_dead}` is the corpse signal the reaper gates on: a process that exited but
        // lingers under `remain-on-exit`. It is asked for every pane, not just the active one.
        // `#{session_windows}` alone can never be 0 for a live session, so it is not it.
        expect(buildListSessions()).toBe(
            `${RESTORE_SOCKET}; printf '__now %s\\n' "$(date +%s)"; awk '/^btime /{print "__boot " $2}' /proc/stat 2>/dev/null; `
            + `'tmux' list-windows -a -F '__win #{window_activity} #{session_name}' `
            + `';' list-panes -a -F '__pane #{pane_dead} #{session_name}' ';' list-sessions -F `
            + `'#{session_name} #{session_attached} #{session_windows} #{session_created} #{pane_dead} `
            + `a:#{session_activity} l:#{session_last_attached} o:#{@orst_owner} c:#{@orst_closed}'`,
        );
    });

    // Every epoch in a row is the REMOTE's; the reaper must age against the remote's clock
    // too, so the same command reports it first (exit status stays list-sessions's — last).
    it('reports the remote clock ahead of the rows', () => {
        expect(buildListSessions()).toContain(`printf '__now %s\\n' "$(date +%s)"; `);
        expect(parseListSessionsClock('__now 1700000123\ncode-x-0 0 1 1700000000 0 a:1 o: c:\n')).toBe(1700000123);
        expect(parseListSessionsClock('banner\n__now 5 \n')).toBe(5);
        expect(parseListSessionsClock('code-x-0 0 1 1700000000 0\n')).toBeUndefined();
        expect(parseListSessionsClock('__now soon\n')).toBeUndefined();
        // ...and the clock line is not a session.
        expect(parseListSessions('__now 1700000123\n')).toEqual([]);
    });

    // Output activity is per WINDOW, and a program in the pane can open a second window
    // (`tmux new-window`) and print there for weeks, so every window is listed. Windows and
    // sessions must come from ONE tmux invocation: as two, a window created between them
    // was missing from the first list while its session was in the second — read as "no
    // output", and the session was reaped. One client's commands run back to back inside
    // the server (verified 2.6 … 3.8: both outputs, exit 0; no server: one error, exit 1).
    it('lists windows and sessions in one tmux invocation — a single snapshot', () => {
        const command = buildListSessions('/opt/tmux');
        expect(command.match(/'\/opt\/tmux' /g)).toHaveLength(1);
        expect(command).toMatch(/'\/opt\/tmux' list-windows -a .* ';' list-panes -a .* ';' list-sessions -F /);
        // Nothing of tmux's is hidden from stderr: "no server" is what callers classify.
        expect(command.slice(command.indexOf('/opt/tmux'))).not.toContain('2>');
        expect(command).toMatch(/c:#\{@orst_closed\}'$/);
    });

    // The pty launches the probe's absolute path; exec-side commands must address the SAME
    // binary, or a bare `tmux` on a different PATH can talk to a different server.
    it('runs the given tmux binary, quoted', () => {
        expect(buildListSessions(`/home/a b/tmux`)).toContain(`; '/home/a b/tmux' list-windows -a -F `);
    });
});

describe('parseListSessions', () => {
    it('parses the happy path into typed sessions', () => {
        const out = '__pane 1 code-92fc6cc41565-1\ncode-92fc6cc41565-0 1 2 1700000000 0\ncode-92fc6cc41565-1 0 1 1700000100 1';
        expect(parseListSessions(out)).toEqual([
            { name: 'code-92fc6cc41565-0', attached: true, windows: 2, paneDead: false, createdEpoch: 1700000000 },
            { name: 'code-92fc6cc41565-1', attached: false, windows: 1, paneDead: true, createdEpoch: 1700000100 },
        ]);
    });

    it('treats attached as a boolean (client count > 0)', () => {
        expect(parseListSessions('code-x-0 3 1 1700000000 0')[0].attached).toBe(true);
        expect(parseListSessions('code-x-0 0 1 1700000000 0')[0].attached).toBe(false);
    });

    // paneDead licenses a kill, so it takes every pane: one live pane, or none reported, and
    // the session is not a corpse, whatever its active pane says.
    it('a session is dead only when every one of its panes is reported dead', () => {
        const dead = (...lines: string[]): boolean => parseListSessions([...lines, 'code-x-0 0 1 1700000000 1'].join('\n'))[0].paneDead;
        expect(dead('__pane 1 code-x-0')).toBe(true);
        expect(dead('__pane 1 code-x-0', '__pane 1 code-x-0')).toBe(true);
        expect(dead('__pane 1 code-x-0', '__pane 0 code-x-0')).toBe(false);
        expect(dead('__pane 1 code-x-1')).toBe(false);
        expect(dead()).toBe(false);
        // An answer that is odd in any way is a live pane.
        for (const odd of ['__pane soon code-x-0', '__pane  code-x-0', '__pane 2 code-x-0', '__pane -1 code-x-0']) {
            expect(dead(odd), odd).toBe(false);
            expect(dead('__pane 1 code-x-0', odd), odd).toBe(false);
        }
        // Two windows, one pane line: a window nobody reported on.
        expect(parseListSessions('__pane 1 code-x-0\ncode-x-0 0 2 1700000000 1')[0].paneDead).toBe(false);
        expect(parseListSessions('__pane 1 code-x-0\ncode-x-0 0 1 1700000000 0')[0].paneDead).toBe(false);
    });

    it('pane and boot lines are never sessions', () => {
        expect(parseListSessions('__pane 1 2 3 4 5 6\n__pane\n__boot 1700000000\n__boot 1 2 3 4 5')).toEqual([]);
    });

    // A session another machine has just claimed is detached and nobody's yet; adopting it
    // would put two machines on one new terminal.
    it('knows a session nobody has attached to yet, and only on tmux\'s word', () => {
        const never = (field: string) => parseListSessions(`code-x-0 0 1 1700000000 0 a:1 ${field}o: c:`)[0].neverAttached;
        expect(never('l: ')).toBe(true);
        expect(never('l:1700000001 ')).toBeUndefined();
        expect(never('')).toBeUndefined();
    });

    it('returns [] for empty output', () => {
        expect(parseListSessions('')).toEqual([]);
        expect(parseListSessions('   \n  \n')).toEqual([]);
    });

    it('treats "no server running" as zero sessions, not an error', () => {
        expect(parseListSessions('no server running on /tmp/tmux-1000/default')).toEqual([]);
    });

    it('skips garbage lines but keeps valid ones', () => {
        // `foo bar baz qux quux` has five tokens but a non-numeric trailing field, so
        // it fails the numeric guard rather than the field-count one.
        const out = 'garbage-without-numbers\nfoo bar baz qux quux\ncode-x-0 1 1 1700000000 0';
        expect(parseListSessions(out)).toEqual([
            { name: 'code-x-0', attached: true, windows: 1, paneDead: false, createdEpoch: 1700000000 },
        ]);
    });

    // A login-shell banner line of one or two tagged-looking tokens ran the parser out of
    // tokens: `tokens[tokens.length - 1]` was undefined and the whole list read threw.
    it.each(['c:', 'o:x c:', 'c:\\>', 'a:1 o: c:', 'a:'])('skips the noise line %j instead of throwing', noise => {
        expect(parseListSessions(`${noise}\ncode-x-0 1 1 1700000000 0\n${noise}`)).toEqual([
            { name: 'code-x-0', attached: true, windows: 1, paneDead: false, createdEpoch: 1700000000 },
        ]);
    });

    it('tolerates a foreign session name containing spaces (parses fields from the right)', () => {
        expect(parseListSessions('my session 1 2 1700000000 0')).toEqual([
            { name: 'my session', attached: true, windows: 2, paneDead: false, createdEpoch: 1700000000 },
        ]);
    });
});

describe('readListSessionsResult', () => {
    const ROW = `code-${HASH_PROJ}-0 0 1 1700000000 0`;

    it('parses a successful list', () => {
        expect(readListSessionsResult({ stdout: ROW, stderr: '', code: 0 })).toHaveLength(1);
    });

    it('reads "no server running" (exit 1) as zero sessions — nothing to list is an answer', () => {
        expect(readListSessionsResult({ stdout: '', stderr: 'no server running on /tmp/tmux-1000/default', code: 1 }))
            .toEqual([]);
    });

    it.each([
        ['tmux not runnable', { stdout: '', stderr: 'sh: 1: tmux: not found', code: 127 }],
        ['exit status never came back', { stdout: ROW, stderr: '', code: undefined }],
        ['client/server skew', { stdout: '', stderr: 'protocol version mismatch (client 8, server 7)', code: 1 }],
    ])('returns undefined (could not list) when %s', (_label, result) => {
        expect(readListSessionsResult(result)).toBeUndefined();
    });
});

describe('parseListSessions with the owner field', () => {
    it('reads the owner tag', () => {
        expect(parseListSessions('code-x-0 1 1 1700000000 0 o:1a2b3c4d-0011aabb')[0]).toEqual({
            name: 'code-x-0', attached: true, windows: 1, paneDead: false, createdEpoch: 1700000000, owner: '1a2b3c4d-0011aabb',
        });
    });

    it('reads an untagged session (created before tags) as owner unknown', () => {
        expect(parseListSessions('code-x-0 1 1 1700000000 0 o:')[0].owner).toBeUndefined();
    });

    it('still parses the old five-field shape (owner unknown)', () => {
        expect(parseListSessions('code-x-0 1 1 1700000000 0')[0]).toMatchObject({ name: 'code-x-0', owner: undefined });
    });

    it('keeps a name with spaces intact alongside the owner', () => {
        expect(parseListSessions('my session 0 1 1700000000 0 o:')[0].name).toBe('my session');
    });
});

describe('buildListClientsCommand / parseListClients (staleness evidence)', () => {
    it('prints the remote clock, then every client\'s session and last input time', () => {
        expect(buildListClientsCommand()).toBe(
            `printf '__now %s\\n' "$(date +%s)"; 'tmux' list-clients -F '#{client_session} #{client_activity}'`,
        );
    });

    it('runs the given tmux binary, quoted', () => {
        expect(buildListClientsCommand('/home/a b/tmux')).toContain(`'/home/a b/tmux' list-clients`);
    });

    it('parses the clock and the clients (session names read from the left of the epoch)', () => {
        expect(parseListClients('__now 1800000100\ncode-x-0 1800000000\nmy session 1799999000\n')).toEqual({
            now: 1800000100,
            clients: [
                { session: 'code-x-0', activity: 1800000000 },
                { session: 'my session', activity: 1799999000 },
            ],
        });
    });

    it('skips noise and reports a missing clock as undefined', () => {
        expect(parseListClients('banner\nno server running on /tmp/x\n')).toEqual({ now: undefined, clients: [] });
    });
});

describe('buildListClientPidsCommand / parseListClientPids (a terminal recognised by its process)', () => {
    it('lists every client\'s process id and session', () => {
        expect(buildListClientPidsCommand()).toBe(`'tmux' list-clients -F '#{client_pid} #{client_session}'`);
    });

    it('runs the given tmux binary, quoted', () => {
        expect(buildListClientPidsCommand('/home/a b/tmux')).toBe(`'/home/a b/tmux' list-clients -F '#{client_pid} #{client_session}'`);
    });

    it('parses pid and session (session names read from the right of the pid)', () => {
        expect(parseListClientPids('11126 code-x-0\n11655 my session\n')).toEqual([
            { pid: 11126, session: 'code-x-0' },
            { pid: 11655, session: 'my session' },
        ]);
    });

    it('skips noise, a missing session and a non-positive pid', () => {
        expect(parseListClientPids('no server running on /tmp/x\n42\n0 code-x-0\n-3 code-x-1\n\n')).toEqual([]);
    });
});

describe('parseListSessions with the activity field (05: orphan aging)', () => {
    // `#{session_activity}` moves on client input and attach only (verified on 3.4 and the
    // rig): a DETACHED pane that prints for weeks never moves it. `#{window_activity}` is
    // the output side, reported per window on `__win <epoch> <session>` lines; the later of
    // the two is when the session was last alive.
    it('takes the later of session activity (a:) and its window\'s output', () => {
        const latest = (win: number, input: string): number | undefined =>
            parseListSessions(`__win ${win} code-x-0\ncode-x-0 0 1 1700000000 0 ${input} o: c:`)[0].activityEpoch;
        expect(latest(1700009000, 'a:1700000500')).toBe(1700009000);
        expect(latest(1700000500, 'a:1700009000')).toBe(1700009000);
        expect(latest(1700000700, 'a:')).toBe(1700000700);
    });

    // One line per window, any order, ahead of or after the rows.
    it('takes the newest activity across ALL of the session\'s windows', () => {
        const out = [
            '__now 1700099999',
            '__win 1700000600 code-x-0',
            '__win 1700050000 code-x-0',   // a background window, still printing
            '__win 1700070000 code-x-1',   // another session's window
            '__win 1700090000 my s',
            'code-x-0 0 2 1700000000 0 a:1700000500 o: c:',
            'code-x-1 0 1 1700000000 0 a:1700000500 o: c:',
            'my s 0 1 1700000000 0 a:1 o:1a2b3c4d-0011aabb c:',
            '__win 1700000001 code-x-2',
            'code-x-2 0 1 1700000000 0 a:1700000500 o: c:',
        ].join('\n');
        expect(parseListSessions(out).map(session => [session.name, session.activityEpoch, session.owner])).toEqual([
            ['code-x-0', 1700050000, undefined],
            ['code-x-1', 1700070000, undefined],
            ['my s', 1700090000, '1a2b3c4d-0011aabb'],
            ['code-x-2', 1700000500, undefined],
        ]);
    });

    // A session with NO window line is incomplete data: its output activity is unknown, so
    // its age is unknown — `activityEpoch` stays undefined and it is never aged out
    // (`reapVerdict`). A session always has a window, so this only happens when the window
    // list did not come back for it; reading "no output since the last keystroke" into
    // that is how a session still printing would be reaped.
    it('leaves activityEpoch undefined for a session without any window line', () => {
        const out = '__win 1700050000 code-x-1\ncode-x-0 0 1 1700000000 0 a:1700000500 o: c:\ncode-x-1 0 1 1700000000 0 a:1 o: c:';
        expect(parseListSessions(out).map(session => session.activityEpoch)).toEqual([undefined, 1700050000]);
        expect(parseListSessions('code-x-0 0 1 1700000000 0 a:1700000500 o:')[0].activityEpoch).toBeUndefined();
        expect(shouldReap(parseListSessions(`code-${HASH_PROJ}-0 0 1 1700000000 0 a:1700000500 o: c:`)[0], 1900000000, { orphanMaxAgeDays: 14 })).toBe(false);
    });

    // `#{session_windows}` says how many windows the session has; the output side is only
    // known when EVERY one of them reported. Two windows and one line means a window nobody
    // observed — the task may be printing in exactly that one — so the age is unknown.
    it('leaves activityEpoch undefined for a partially observed session (fewer window lines than windows)', () => {
        const partial = '__win 1700050000 code-x-0\ncode-x-0 0 2 1700000000 0 a:1700000500 o: c:';
        expect(parseListSessions(partial)[0]).toMatchObject({ windows: 2, activityEpoch: undefined });
        // A malformed line is not an observation of its window.
        const garbled = '__win 1700050000 code-x-0\n__win soon code-x-0\ncode-x-0 0 2 1700000000 0 a:1700000500 o: c:';
        expect(parseListSessions(garbled)[0].activityEpoch).toBeUndefined();
        // Complete: as many valid lines as windows.
        const complete = '__win 1700050000 code-x-0\n__win 1700060000 code-x-0\ncode-x-0 0 2 1700000000 0 a:1700000500 o: c:';
        expect(parseListSessions(complete)[0].activityEpoch).toBe(1700060000);
        // More lines than windows is not a count we can explain either (two names that read
        // alike once whitespace is folded): unknown, kept.
        const surplus = '__win 1 code-x-0\n__win 2 code-x-0\ncode-x-0 0 1 1700000000 0 a:3 o: c:';
        expect(parseListSessions(surplus)[0].activityEpoch).toBeUndefined();
        // And the verdict that follows: never reaped, however old the part we did see.
        const ours = parseListSessions(`__win 1700050000 code-${HASH_PROJ}-0\ncode-${HASH_PROJ}-0 0 2 1700000000 0 a:1700000500 o: c:`)[0];
        expect(shouldReap(ours, 1900000000, { orphanMaxAgeDays: 14 })).toBe(false);
    });

    it('window lines are never sessions, and malformed ones are ignored', () => {
        // The first would read as a session row if it were not recognised by its tag.
        const out = '__win 5 a 1 2 3 4\n__win soon code-x-0\n__win\n__win 9\n__win 8 code-x-0\ncode-x-0 0 1 1700000000 0 a:7 o: c:';
        expect(parseListSessions(out)).toMatchObject([{ name: 'code-x-0', activityEpoch: 8 }]);
        expect(parseListSessions(out)).toHaveLength(1);
    });

    it('leaves activityEpoch undefined for rows without it, or with a non-numeric value', () => {
        expect(parseListSessions('code-x-0 0 1 1700000000 0 o:')[0].activityEpoch).toBeUndefined();
        expect(parseListSessions('__win soon code-x-0\ncode-x-0 0 1 1700000000 0 a: o:')[0].activityEpoch).toBeUndefined();
    });
});
