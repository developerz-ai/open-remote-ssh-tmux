import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { escapeShellArg } from '../../src/common/shellQuote';
import { buildClaimSessionCommand, buildListSessions, isOurSession, parseClaimedSession, parseListSessions, parseListSessionsClock, sessionName } from '../../src/tmux/tmuxSession';
import { describeRig, RIG_TMUX, RigSession, SHELL_USERS, WORKERS } from './rig';

// `parseListSessions` over what a real server prints for `buildListSessions()` — sent
// through the production exec (`tmuxExec`: `sh -c '…'` behind the login shell) under every
// login shell (the `-F` format is full of `#{…}`, and the remote-clock prefix of `$(…)`,
// which each shell must pass through untouched). The user's own sessions sit next to ours
// and must never be classed as ours: `isOurSession` is the reaper's kill permit.

const OURS = sessionName('rig-host', '/srv/proj', 0);
const CORPSE = sessionName('rig-host', '/srv/proj', 1);
const FOREIGN = ['dev', 'main', 'code-notes', 'code', 'my notes'];

describeRig('list-sessions parsing (real tmux, every login shell)', target => {
    const sessions = new Map<string, RigSession>();

    beforeAll(async () => {
        for (const user of SHELL_USERS) {
            sessions.set(user, await RigSession.open(target, user));
        }
    });

    afterAll(async () => {
        for (const session of sessions.values()) {
            await session.resetTmux();
            await session.close();
        }
    });

    beforeEach(async () => {
        for (const session of sessions.values()) {
            await session.resetTmux();
        }
    });

    for (const user of SHELL_USERS) {
        it(`${user}: parses every row; only the code-<hash>-<slot> sessions are ours`, async () => {
            const rig = sessions.get(user)!;
            for (const name of [...FOREIGN, OURS]) {
                expect((await rig.tmux('new-session', '-d', '-s', name)).code).toBe(0);
            }
            // A corpse: the pane's process exited but `remain-on-exit` keeps the session.
            expect((await rig.tmux('new-session', '-d', '-s', CORPSE, 'sleep 3600')).code).toBe(0);
            expect((await rig.tmux('set-window-option', '-t', CORPSE, 'remain-on-exit', 'on')).code).toBe(0);
            await rig.ok(`pkill -u "$(id -u)" -x sleep`);
            await rig.waitUntil('the corpse pane to die', async () =>
                (await rig.tmux('display-message', '-p', '-t', CORPSE, '#{pane_dead}')).stdout.trim() === '1');

            const { stdout, code } = await rig.exec(buildListSessions());
            const parsed = parseListSessions(stdout);

            // The exit status is list-sessions's, and the remote's clock rides along.
            expect(code).toBe(0);
            expect(parseListSessionsClock(stdout)).toBeGreaterThan(1_700_000_000);

            const byName = new Map(parsed.map(row => [row.name, row]));
            expect([...byName.keys()].sort()).toEqual([...FOREIGN, OURS, CORPSE].sort());
            for (const name of FOREIGN) {
                expect(isOurSession(name), name).toBe(false);
            }
            expect(isOurSession(OURS)).toBe(true);
            expect(byName.get(OURS)).toMatchObject({ attached: false, windows: 1, paneDead: false });
            expect(byName.get(CORPSE)).toMatchObject({ attached: false, windows: 1, paneDead: true });
            expect(byName.get(OURS)!.createdEpoch).toBeGreaterThan(1_700_000_000);
            // Windows and sessions travel as ONE tmux invocation (`… ';' list-sessions …`);
            // the separator must survive this login shell, and every session — a name with
            // a space included — must find its window line, or its age would be unknown.
            for (const row of parsed) {
                expect(row.activityEpoch, row.name).toBeGreaterThan(1_700_000_000);
            }
        });
    }

    // The one long, deeply quoted command line. fish took `\\'` inside single quotes for an
    // escaped quote and tcsh expanded the `!` of a `[!0-9]`, so under both every claim failed
    // before tmux ran, and with it the guard against two machines sharing a new terminal.
    for (const user of SHELL_USERS) {
        it.each(['plain', `it's a "b" $HOME \\`, `back\\'slash!`, 'two\nlines', 'x#[b]', 'x###[b]#'])(`${user}: claims a session in a folder named %j`, async folder => {
            const rig = sessions.get(user)!;
            const cwd = `${await rig.ok('printf %s "$HOME"')}/claim/${folder}`;
            await rig.ok(`mkdir -p ${escapeShellArg(cwd)}`);

            const claim = await rig.exec(buildClaimSessionCommand(OURS, cwd, { tmuxPath: RIG_TMUX, tmuxVersion: target.version, owner: '0123abcd-89ef4567' }));

            expect(claim).toMatchObject({ code: 0, stderr: '' });
            const created = await rig.tmux('display-message', '-p', '-t', `=${OURS}:`, '#{session_created}');
            expect(parseClaimedSession(claim.stdout)).toBe(Number(created.stdout));
            const pid = (await rig.tmux('display-message', '-p', '-t', `=${OURS}:`, '#{pane_pid}')).stdout.trim();
            expect((await rig.run(`readlink /proc/${pid}/cwd`)).stdout).toBe(`${cwd}\n`);
        });
    }

    // A config file that prints without a newline (a cursor shape, `echo -n`), and one that
    // prints on exit. Both glued themselves to what the parsers read.
    it('output of the login shell around the command does not reach the parsers', async () => {
        const clean = await RigSession.open(target, 'u-bash');
        try {
            const dir = escapeShellArg(await clean.ok('mktemp -d'));
            try {
                const noisy = await RigSession.open(target, WORKERS.listParseNoise);
                try {
                    expect((await noisy.tmux('new-session', '-d', '-s', OURS)).code).toBe(0);
                    await noisy.ok('cp "$HOME/.bashrc" "$HOME/.bashrc.rig"');
                    try {
                        await noisy.ok(`{ echo "printf 'no newline'; trap 'echo bye' EXIT"; cat "$HOME/.bashrc.rig"; } > "$HOME/.bashrc"`);
                        expect((await noisy.rawExec(':')).stdout).toContain('no newline');
                        const result = await noisy.exec(`${RIG_TMUX} has-session -t =${OURS} && echo there`);

                        expect(result).toEqual({ stdout: 'there\n', stderr: '', code: 0 });
                        // Keep the noisy rc active while another SSH connection reads a clean listing.
                        expect(await clean.ok(`ls -A ${dir}`)).toBe('');
                    } finally {
                        await noisy.ok('mv "$HOME/.bashrc.rig" "$HOME/.bashrc"');
                    }
                } finally {
                    try {
                        await noisy.resetTmux();
                    } finally {
                        await noisy.close();
                    }
                }
            } finally {
                await clean.ok(`rmdir ${dir}`);
            }
        } finally {
            await clean.close();
        }
    });

    it('no server running parses as zero sessions', async () => {
        const rig = sessions.get('u-bash')!;

        const { stdout, code } = await rig.exec(buildListSessions());

        expect(code).not.toBe(0);
        expect(parseListSessions(stdout)).toEqual([]);
        expect(parseListSessionsClock(stdout)).toBeGreaterThan(1_700_000_000);
    });
});
