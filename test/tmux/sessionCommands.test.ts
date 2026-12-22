import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { WATCH_STOPPED_MARKER } from '../../src/tmux/remoteExec';
import { REACH_SERVER } from '../../src/tmux/socketRecovery';
import {
    buildAttachOrCreateArgv,
    buildCloseWatchCommand,
    buildHasSession,
    buildHasSessionsCommand,
    buildKillSessions,
    buildRenameSession,
    buildSetOwnerCommand,
    classifyTmuxFailure,
    escapeShellArg,
    parseHasSessions,
    parseKillSessions,
    parseListSessions,
} from '../../src/tmux/tmuxSession';

// What is done to existing sessions, and how the answers read: exact targets, one round trip for many,
// and "gone" only on tmux's own word.

// sha1-12 of `host + ' ' + workspacePath`, pinned.
const HASH_PROJ = '92fc6cc41565';   // 'example.com /home/user/proj'
const HASH_OTHER_WS = '447f5fdaae19'; // 'example.com /home/user/other'

/** What tmux makes of a format of `#{?if,then,else}`, `#{==:a,b}` and variables, innermost first. */
function expand(format: string, values: Record<string, string>): string {
    const next = format.replace(/#\{([^#{}]*)\}/, (_whole, inner: string) => {
        const choice = /^\?([^,]*),([^,]*),([^,]*)$/.exec(inner);
        const equal = /^==:([^,]*),([^,]*)$/.exec(inner);
        if (choice) {
            return choice[1] !== '' && choice[1] !== '0' ? choice[2] : choice[3];
        }
        return equal ? String(Number(equal[1] === equal[2])) : values[inner];
    });
    return next === format ? format : expand(next, values);
}

// Kills travel in one round trip. The reaper decides from a list that is a round trip old, so
// there the remote looks once more, inside tmux, at the moment of the kill.
describe('buildKillSessions / parseKillSessions', () => {
    const A = `code-${HASH_PROJ}-0`;
    const B = `code-${HASH_PROJ}-1`;

    const targets = [{ name: A, created: 1700000001 }, { name: B, created: 1700000002 }];

    it('kills by exact name in one command, and only the very session that is meant', () => {
        const command = buildKillSessions(targets, { tmuxPath: '/opt/my tmux' });
        expect(command).toContain(`for s in ${A}/1700000001 ${B}/1700000002; do n=\${s%/*}; c=\${s#*/};`);
        expect(command).toContain(`'/opt/my tmux' if-shell -F -t "=$n:"`);
        expect(command).toContain('"kill-session -t =$n"');
        expect(command).toContain('#{==:#{session_created},$c}');
        expect(command).not.toContain('session_attached');
        expect(command).not.toContain('\n');
    });

    it('asks tmux for what else must hold only when told to', () => {
        const owner = '1a2b3c4d-0011aabb';
        expect(buildKillSessions(targets, { spareAttached: true })).toContain('#{session_attached}');
        expect(buildKillSessions(targets, { onlyOwner: owner })).toContain(`#{==:#{@orst_owner},${owner}}`);
        expect(buildKillSessions(targets, { onlyNeverAttached: true })).toContain('#{==:#{session_last_attached},}');
        expect(() => buildKillSessions(targets, { onlyOwner: 'x;y' })).toThrow();
    });

    // A target tmux cannot find makes `if-shell -t` look at some other session, so the test
    // names the session it is about.
    it.each([
        ['all of it holds', {}, true],
        ['nobody knows when it was created', { target: undefined }, true],
        ['it is a newer session by that name', { created: 5 }, false],
        ['somebody is attached', { attached: 1 }, false],
        ['another window owns it', { owner: '9f8e7d6c-ffeeddcc' }, false],
        ['nobody owns it', { owner: '' }, false],
        ['a client was attached once', { lastAttached: '1700000100' }, false],
        ['tmux says 0 of when one was', { lastAttached: '0' }, false],
        ['it is gone, and tmux looks at another', { name: B }, true],
    ])('kills when %s: %s', (_what, given, kills) => {
        const session = { name: A, created: 4, attached: 0, owner: '1a2b3c4d-0011aabb', lastAttached: '', target: 4, ...given };
        const command = buildKillSessions([{ name: A, created: session.target }], { spareAttached: true, onlyOwner: '1a2b3c4d-0011aabb', onlyNeverAttached: true });
        const format = /-t "=\$n:" "([^"]+)"/.exec(command)![1].split('$n').join(A).split('$c').join(String(session.target ?? 'any'));

        expect(expand(format, {
            session_name: session.name, session_created: String(session.created), session_attached: String(session.attached),
            '@orst_owner': session.owner, session_last_attached: session.lastAttached,
        })).toBe(kills ? '0' : '1');
    });

    it('refuses a name this extension could not have made', () => {
        for (const name of ['main', `${A}; reboot`, `code-${HASH_PROJ}-007`]) {
            expect(() => buildKillSessions([...targets, { name, created: 1 }])).toThrow();
        }
    });

    it('reads one verdict per session: gone only on proof', () => {
        const stdout = [
            '__has 0 0 ', '__has 1 0 __spared', `__has 2 1 can't find session: x`,
            '__has 3 1 error connecting to /tmp/x (Permission denied)', '__has 5 1 no server running on /tmp/x',
        ].join('\n');
        expect(parseKillSessions(stdout, 6)).toEqual(['gone', 'spared', 'gone', 'unconfirmed', 'unconfirmed', 'gone']);
    });
});

describe('buildHasSession', () => {
    it('targets the escaped session name with an exact-match (=) prefix', () => {
        // `-t <name>` is prefix/fuzzy match in tmux: `has-session -t code-<h>-0`
        // would match `code-<h>-01`. `=` forces an exact match. The `=` sits outside the quotes so the
        // shell concatenates it onto the (still fully escaped) name.
        expect(buildHasSession(`code-${HASH_PROJ}-0`)).toBe(`'tmux' has-session -t ='code-${HASH_PROJ}-0'`);
    });

    it('runs the given tmux binary, quoted', () => {
        expect(buildHasSession('n', `/x/it's/tmux`)).toBe(`'/x/it'\\''s/tmux' has-session -t ='n'`);
    });
});

describe('buildHasSessionsCommand', () => {
    // One remote round-trip for N names instead of N sequential `has-session`s (~400 ms
    // each in the field). Each name gets its own exact `=name` probe, and its exit status
    // and message come back on one tagged line so they can be classified per name.
    const A = `code-${HASH_PROJ}-0`;
    const B = `code-${HASH_PROJ}-1`;

    it('probes every name with an exact-match target and tags each answer by index', () => {
        expect(buildHasSessionsCommand([A, B])).toBe(
            `${REACH_SERVER}; r=$('tmux' has-session -t ='${A}' 2>&1); printf '__has %s %s %s\\n' 0 "$?" "$r"; `
            + `r=$('tmux' has-session -t ='${B}' 2>&1); printf '__has %s %s %s\\n' 1 "$?" "$r"`,
        );
    });

    it('reuses the single-name builder, so every name is escaped exactly like it', () => {
        expect(buildHasSessionsCommand([A])).toContain(buildHasSession(A));
        expect(buildHasSessionsCommand([A], '/opt/tmux')).toContain(buildHasSession(A, '/opt/tmux'));
    });

    it('keeps a hostile name inert (quoted, never spliced as shell syntax)', () => {
        const hostile = `x'; rm -rf ~; echo '`;
        const command = buildHasSessionsCommand([hostile]);
        expect(command).toContain(`=${escapeShellArg(hostile)}`);
        expect(command).not.toContain(`='x'; rm`);
    });

    it('stays a single line (a csh login shell rejects newlines inside quotes)', () => {
        expect(buildHasSessionsCommand([A, B])).not.toContain('\n');
    });
});

describe('parseHasSessions', () => {
    it('reads each tagged answer back by index', () => {
        const stdout = `__has 0 0 \n__has 1 1 can't find session: x\n`;
        expect(parseHasSessions(stdout, 2)).toEqual([
            { code: 0, message: '' },
            { code: 1, message: `can't find session: x` },
        ]);
    });

    it('reports a name whose line never came back as code undefined', () => {
        expect(parseHasSessions('__has 1 0 \n', 2)).toEqual([
            { code: undefined, message: '' },
            { code: 0, message: '' },
        ]);
    });

    it('ignores banner noise and out-of-range indexes', () => {
        const stdout = `Welcome!\n__has 7 0 \n__has 0 1 no server running on /tmp/tmux-1000/default\n`;
        expect(parseHasSessions(stdout, 1)).toEqual([
            { code: 1, message: 'no server running on /tmp/tmux-1000/default' },
        ]);
    });
});

describe('classifyTmuxFailure', () => {
    // Prune/kill decisions hang on this: only a confirmed `absent` may ever drop a mapping.
    // Anything we cannot positively read as "not there" is `unreachable` (keep, retry later).
    it.each([
        [`can't find session: code-abc-0`, 1, 'absent'],
        [`can't find session code-abc-0`, 1, 'absent'],
        [`session not found: code-abc-0`, 1, 'absent'],
        ['no server running on /tmp/tmux-1000/default', 1, 'absent'],
        // tmux 3.4 says this (verified) when the socket does not exist: no server, so absent.
        ['error connecting to /tmp/tmux-1000/default (No such file or directory)', 1, 'absent'],
        ['error connecting to /tmp/tmux-1000/default (Connection refused)', 1, 'absent'],
        ['error connecting to /tmp/tmux-1000/default (Permission denied)', 1, 'unreachable'],
        ['protocol version mismatch (client 8, server 7)', 1, 'incompatible'],
        ['', 1, 'unreachable'],
        ['sh: 1: tmux: not found', 127, 'unreachable'],
        [`can't find session: x`, undefined, 'unreachable'],
        ['', undefined, 'unreachable'],
        ['', 0, 'present'],
    ] as const)('%j (rc %s) -> %s', (stderr, code, expected) => {
        expect(classifyTmuxFailure(stderr, code)).toBe(expected);
    });
});

describe('owner tag (slice 03: who holds a session)', () => {
    const NAME = `code-${HASH_PROJ}-0`;
    const OWNER = '1a2b3c4d-0011aabb';

    // Every attach writes this window's client id into the session, so another machine can
    // tell our stale pty from its own live one. Session-scoped (`=name:`), right after the
    // create, so it is set before anything later in the chain can fail.
    it('sets @orst_owner on our session right after new-session', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/home/user/proj', undefined, { owner: OWNER });
        const create = argv.indexOf('new-session');
        const tag = argv.indexOf('@orst_owner');
        expect(argv.slice(tag - 3, tag + 2)).toEqual(['set-option', '-t', `=${NAME}:`, '@orst_owner', OWNER]);
        expect(tag).toBeGreaterThan(create);
        expect(argv.slice(create, tag).filter(token => token === ';')).toHaveLength(1);
    });

    it('sets it after the history-limit restore on the legacy chain', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { owner: OWNER, tmuxVersion: '2.6' });
        expect(argv.indexOf('@orst_owner')).toBeGreaterThan(argv.indexOf('-gF'));
    });

    it('omits the tag when no owner is given', () => {
        expect(buildAttachOrCreateArgv(NAME, '/p')).not.toContain('@orst_owner');
    });

    it.each(['x;', 'a b', '#{session_name}', ''])('refuses a malformed owner %j (it is a tmux argv element)', owner => {
        expect(() => buildAttachOrCreateArgv(NAME, '/p', undefined, { owner })).toThrow();
    });
});

describe('close marker (bug A: a window that went away says so)', () => {
    const OWNER = '1a2b3c4d-0011aabb';
    const A = `code-${HASH_PROJ}-0`;

    describe('parseListSessions', () => {
        it('reads the marker: which client went away, and when (remote clock)', () => {
            expect(parseListSessions(`__win 1700000400 code-x-0\ncode-x-0 1 1 1700000000 0 a:1700000500 o:${OWNER} c:${OWNER}:1700000900`)[0]).toMatchObject({
                name: 'code-x-0', owner: OWNER, activityEpoch: 1700000500, closed: { client: OWNER, at: 1700000900 },
            });
        });

        it.each(['c:', 'c:none', 'c:x;y:1', `c:${OWNER}:`, `c:${OWNER}:12a`])('reads %j as no marker', field => {
            expect(parseListSessions(`code-x-0 1 1 1700000000 0 a:1700000500 o:${OWNER} ${field}`)[0]).toMatchObject({
                name: 'code-x-0', owner: OWNER, closed: undefined,
            });
        });

        it('still parses a row from before the marker existed', () => {
            expect(parseListSessions(`code-x-0 1 1 1700000000 0 a:1700000500 o:${OWNER}`)[0]).toMatchObject({
                name: 'code-x-0', owner: OWNER, closed: undefined,
            });
        });
    });

    describe('buildCloseWatchCommand', () => {
        const script = (command: string): string => {
            const match = /^sh -c '(.*)'$/s.exec(command);
            expect(match).not.toBeNull();
            return match![1].replace(/'\\''/g, '\'');
        };

        // Run through `sh -c` like every other remote command here: a csh/fish login shell
        // must not parse a byte of it.
        it('is one line under sh -c', () => {
            const command = buildCloseWatchCommand(OWNER);
            expect(command).toMatch(/^sh -c '/);
            expect(command).not.toContain('\n');
        });

        // The whole point: nothing happens until the connection is gone. stdin is the ssh
        // channel, which only reaches EOF when the connection that started it dies.
        it('waits for the channel to close before it marks anything', () => {
            const [before, after] = script(buildCloseWatchCommand(OWNER)).split('$(cat)');
            expect(before).not.toContain('$now');
            expect(after).toContain(`@orst_closed "${OWNER}:$now"`);
        });

        // The window is back. Withdrawn by the watch and not by a command of its own, which could
        // overtake it: a watch of the connection before, not ended yet, then set the marks again.
        // Overwritten, never unset: `set-option -u` on a user option crashed the tmux 2.6 server.
        it('withdraws the marks of the last close, after it ended the older watches', () => {
            const [before] = script(buildCloseWatchCommand(OWNER)).split('$(cat)');
            const withdrawal = `[ "$o" = '${OWNER}' ] && 'tmux' set-option -t "=$n:" @orst_closed none; done`;
            expect(before.indexOf('kill "$p"')).toBeGreaterThan(0);
            expect(before.indexOf(withdrawal)).toBeGreaterThan(before.indexOf('kill "$p"'));
        });

        it('survives the hang-up and never writes to the dead channel', () => {
            const body = script(buildCloseWatchCommand(OWNER));
            expect(body).toMatch(/^trap '' HUP; /);
            const [, after] = body.split('$(cat)');
            expect(after.indexOf('exec >/dev/null 2>&1; ')).toBeGreaterThan(0);
            expect(after.indexOf('exec >/dev/null 2>&1; ')).toBeLessThan(after.indexOf('\'tmux\''));
        });

        // On a server that runs one command at a time it has to give way while the window is
        // open. Marked as closed, its terminals would be taken over by the next machine.
        it.skipIf(process.platform === 'win32')('told to stop, it says so and marks nothing', () => {
            // An id of its own: the watch ends every other one on this machine that has the same.
            const owner = `${randomBytes(4).toString('hex')}-00000000`;
            const body = script(buildCloseWatchCommand(owner, 'no-tmux')).replace(/exec >.*/, 'echo marks');
            const run = (input: string): string => spawnSync('sh', ['-c', body], { input, encoding: 'utf8' }).stdout;
            expect(run('stop')).toBe(`${WATCH_STOPPED_MARKER}\n`);
            expect(run('')).toBe('marks\n');
        });

        // sshd may give up on a dead connection long after the window came back on another; the
        // watch on it then marked an open window's terminals, or replaced what the real close had
        // recorded. Run for real: how a process is found differs per system (handoff.itest.ts
        // covers the login shells and 1.5.1's watch).
        it.skipIf(process.platform === 'win32')('ends an older watch of the same window, and no other', async () => {
            const [mine, others] = ['1', '2'].map(window => `${randomBytes(4).toString('hex')}-0000000${window}`);
            const watches: ChildProcess[] = [];
            const watch = (owner: string): ChildProcess => {
                const child = spawn('sh', ['-c', buildCloseWatchCommand(owner, 'no-tmux')], { stdio: ['pipe', 'pipe', 'pipe'] });
                watches.push(child);
                return child;
            };
            // macOS's bash 3.2 keeps a copy of itself around `$(cat)`: a child of the watch, not another one.
            const running = (owner: string): number => {
                const found = spawnSync('ps', ['-ww', '-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'args='], { encoding: 'utf8' }).stdout.split('\n')
                    .map(line => /^\s*(\d+)\s+(\d+)\s+(sh -c trap.*)$/.exec(line))
                    .filter(match => match !== null && match[3].includes(`= '${owner}' ]`));
                return found.filter(match => !found.some(other => other![1] === match![2])).length;
            };
            try {
                const other = watch(others);
                const older = watch(mine);
                await vi.waitFor(() => expect([running(mine), running(others)]).toEqual([1, 1]), 5000);

                const newer = watch(mine);
                let stderr = '';
                newer.stderr!.on('data', chunk => { stderr += String(chunk); });
                await vi.waitFor(() => {
                    expect(older.exitCode ?? older.signalCode, 'the older watch').not.toBeNull();
                    expect([running(mine), running(others)]).toEqual([1, 1]);
                }, 5000);
                expect([newer.exitCode, newer.signalCode, other.exitCode, other.signalCode, stderr]).toEqual([null, null, null, null, '']);
            } finally {
                watches.forEach(child => child.stdin!.end());
            }
        }, 20_000);

        it('marks only the sessions this window owns, by exact target, with the remote clock', () => {
            const body = script(buildCloseWatchCommand(OWNER));
            expect(body).toContain(`'tmux' list-sessions -F '#{@orst_owner} #{session_name}' </dev/null | `);
            expect(body).toContain(`[ "$o" = '${OWNER}' ]`);
            expect(body).toContain(`'tmux' set-option -t "=$n:" @orst_closed "${OWNER}:$now"`);
            expect(body).toContain('now=$(date +%s)');
        });

        // Second, in the same tmux call: a tmux that refused it would still have set the marker.
        // `-F` lets tmux fill the name in, so no shell ever sees it.
        it('then records the program in the foreground, filled in by tmux itself', () => {
            expect(script(buildCloseWatchCommand(OWNER))).toContain(
                `@orst_closed "${OWNER}:$now" ';' set-option -F -t "=$n:" @orst_running '#{pane_current_command}'`);
        });

        it('runs the given tmux binary, quoted', () => {
            expect(script(buildCloseWatchCommand(OWNER, '/opt/my tmux'))).toContain(`'/opt/my tmux' list-sessions`);
        });

        it('marks on the server the connection uses', () => {
            expect(script(buildCloseWatchCommand(OWNER, 'tmux', '/run/user/1'))).toMatch(/^TMUX_TMPDIR='\/run\/user\/1'; export TMUX_TMPDIR; /);
            expect(buildCloseWatchCommand(OWNER, 'tmux', undefined)).toBe(buildCloseWatchCommand(OWNER, 'tmux'));
        });

        it('refuses a malformed owner', () => {
            expect(() => buildCloseWatchCommand('x;y')).toThrow();
        });
    });

    // When it writes and when it does not is a question for real tmux: handoff.itest.ts.
    describe('buildSetOwnerCommand', () => {
        it('writes the tag with the comparison and the write in one tmux command, by exact name', () => {
            const command = buildSetOwnerCommand(A, OWNER, 4321, '/opt/my tmux');
            expect(command).toContain('grep -qx 4321');
            expect(command).toMatch(new RegExp(`'/opt/my tmux' if-shell -F -t "=${A}:" "[^"]*" "set-option -t =${A}: @orst_owner ${OWNER}"$`));
            expect(command).not.toContain('\n');
        });

        it('refuses a foreign session, a malformed owner and anything that is not a process id', () => {
            expect(() => buildSetOwnerCommand('main', OWNER, 1)).toThrow();
            expect(() => buildSetOwnerCommand(A, 'x;y', 1)).toThrow();
            for (const pid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e21]) {
                expect(() => buildSetOwnerCommand(A, OWNER, pid), String(pid)).toThrow();
            }
        });
    });
});

describe('buildRenameSession (05: legacy identity adoption)', () => {
    it('renames an exact target, both names quoted', () => {
        expect(buildRenameSession(`code-${HASH_PROJ}-0`, `code-${HASH_OTHER_WS}-1`)).toBe(
            `'tmux' rename-session -t ='code-${HASH_PROJ}-0' 'code-${HASH_OTHER_WS}-1'`,
        );
    });

    it('runs the given tmux binary', () => {
        expect(buildRenameSession('a', `code-${HASH_PROJ}-1`, '/opt/t mux')).toMatch(/^'\/opt\/t mux' rename-session /);
    });

    it('refuses to rename to a name we could not have minted', () => {
        expect(() => buildRenameSession(`code-${HASH_PROJ}-0`, 'main; kill-server')).toThrow();
    });
});
