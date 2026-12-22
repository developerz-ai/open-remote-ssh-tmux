import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { escapeShellArg } from '../../src/common/shellQuote';
import { listRunningTerminals } from '../../src/tmux/runningTerminals';
import { SLOT_MAPPING_STATE_KEY } from '../../src/tmux/terminalProvider';
import { probeTmux } from '../../src/tmux/tmuxBootstrap';
import { createRemoteExec, wrapWithExitCode } from '../../src/tmux/remoteExec';
import {
    buildAttachOrCreateArgv,
    buildClaimSessionCommand,
    buildCloseWatchCommand,
    buildListSessions,
    parseListSessions,
    sessionName,
    readListSessionsResult,
} from '../../src/tmux/tmuxSession';
import { describeRig, RIG_TMUX, RigSession, SHELL_USERS, WORKERS } from './rig';
import { MachineState, RigWindow } from './window';

// `probeTmux` against real tmux under every login shell a remote might run. The probe is
// wrapped in `sh -c` precisely because csh/tcsh lack `command`; fish and zsh differ again
// in quoting. Each shell must yield the same verdict: available, real version, absolute
// path (the terminal's `shellPath` — a bare `tmux` misses off-PATH installs).

describeRig('probeTmux (real tmux, every login shell)', target => {
    const sessions = new Map<string, RigSession>();

    beforeAll(async () => {
        for (const user of SHELL_USERS) {
            sessions.set(user, await RigSession.open(target, user));
        }
    });

    afterAll(async () => {
        for (const session of sessions.values()) {
            await session.close();
        }
    });

    for (const user of SHELL_USERS) {
        it(`${user}: available, version ${target.version}, absolute path`, async () => {
            const capability = await probeTmux(sessions.get(user)!.rawExec, 'linux');

            expect(capability).toEqual({ available: true, version: target.version, path: RIG_TMUX });
        });
    }
});

// A tmux server whose socket was deleted (the whole `/tmp/tmux-<uid>` directory, as on a
// real host) keeps its sessions but nothing can reach them: without recovery the extension
// pruned them as dead and started a second server. The probe restores the socket with
// SIGUSR1. Its own worker: this kills and restarts a tmux server, which must never be one a
// parallel file is using. The command's quoting under every login shell is the block above.
describeRig('probeTmux restores a deleted server socket (real tmux)', target => {
    let rig: RigSession;

    beforeAll(async () => {
        rig = await RigSession.open(target, WORKERS.socketRecovery);
    });

    /** Every tmux server of this user, reachable or not: `kill-server` alone cannot reach one
     * whose socket a test deleted. */
    async function killAllServers(): Promise<void> {
        await rig.resetTmux();
        await rig.run('pkill -KILL -U "$(id -u)" -x "tmux: server"; rm -rf "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"; true');
    }

    const serverPids = async () => (await rig.ok('pgrep -U "$(id -u)" -x "tmux: server" | sort | tr "\\n" " "')).trim();

    beforeEach(killAllServers);

    afterAll(async () => {
        await killAllServers();
        await rig.close();
    });

    it('the same server and its session are reachable again', async () => {
        expect((await rig.tmux('new-session', '-d', '-s', 'kept')).code).toBe(0);
        const serverPid = (await rig.tmux('display-message', '-p', '#{pid}')).stdout.trim();
        await rig.run('rm -rf "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"');
        expect((await rig.tmux('has-session', '-t', '=kept')).code).not.toBe(0);

        const capability = await probeTmux(rig.rawExec, 'linux');

        expect(capability).toEqual({ available: true, version: target.version, path: RIG_TMUX, socketRecovered: true });
        expect((await rig.tmux('has-session', '-t', '=kept')).code).toBe(0);
        expect((await rig.tmux('display-message', '-p', '#{pid}')).stdout.trim()).toBe(serverPid);
    });

    it('two windows probing at once: both return with the session reachable', async () => {
        expect((await rig.tmux('new-session', '-d', '-s', 'kept')).code).toBe(0);
        const serverPid = (await rig.tmux('display-message', '-p', '#{pid}')).stdout.trim();
        await rig.run('rm -rf "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"');

        const results = await Promise.all([probeTmux(rig.rawExec, 'linux'), probeTmux(rig.rawExec, 'linux')]);

        expect(results.every(capability => capability.available)).toBe(true);
        expect(results.some(capability => capability.socketRecovered)).toBe(true);
        expect((await rig.tmux('has-session', '-t', '=kept')).code).toBe(0);
        expect((await rig.tmux('display-message', '-p', '#{pid}')).stdout.trim()).toBe(serverPid);
    });

    /** The files are gone while a window is connected; its connection saw nothing of it. */
    async function loseTheSocket(): Promise<void> {
        await rig.ok('rm -rf "/tmp/tmux-$(id -u)"');
        expect(await rig.sessionNames()).toEqual([]);
    }

    // The probe only runs on connect. New Terminal claims its session directly, and tmux would
    // answer a missing socket with a second server: the first one's terminals, work included,
    // could then not be reached again by anyone.
    it('New Terminal after the socket vanished mid-connection: one server, the old terminals and the new one', async () => {
        const window = new RigWindow(rig, new MachineState(), { hostKey: 'rig-host', workspaceKey: '/home/w8', cwd: '/home/w8' });
        await window.connect();
        const first = await window.newTerminal();
        await rig.waitUntil('the first terminal', () => rig.heldClientAttached(first.holderPid, first.session));
        const server = await serverPids();
        await loseTheSocket();

        const second = await window.newTerminal();

        expect(second.session).not.toBe(first.session);
        await rig.waitUntil('the second terminal', () => rig.heldClientAttached(second.holderPid, second.session));
        expect(await serverPids()).toBe(server);
        expect((await rig.sessionNames()).sort()).toEqual([first.session, second.session].sort());
        expect(await rig.heldClientAttached(first.holderPid, first.session)).toBe(true);
        window.provider.dispose();
    });

    it('a list finds the terminals although the socket vanished, and two servers claiming it are left alone', async () => {
        const [first, second] = [0, 1].map(slot => sessionName('rig-host', '/home/w8', slot));
        expect((await rig.tmux('new-session', '-d', '-s', first)).code).toBe(0);
        await loseTheSocket();
        // First, so that nothing else has brought the socket back.
        expect((await listRunningTerminals(rig.exec, RIG_TMUX))?.terminals.map(({ session }) => session)).toEqual([first]);
        await loseTheSocket();
        const listed = async () => parseListSessions((await rig.exec(buildListSessions(RIG_TMUX))).stdout).map(({ name }) => name);
        expect(await listed()).toEqual([first]);

        await loseTheSocket();
        expect((await rig.tmux('new-session', '-d', '-s', second)).code).toBe(0); // someone else's tmux command
        await loseTheSocket();
        const servers = await serverPids();
        expect(await listed()).toEqual([]);
        expect(await serverPids()).toBe(servers);
        expect(await rig.sessionNames()).toEqual([]);
    });

    // It gets the signal, but not to act on it: suspended, or on a host that is swapping. Going on
    // without it started a second server, and later the first took the socket from that one.
    it('a server too busy to bring its socket back is waited for, not replaced', async () => {
        const [first, second] = [0, 1].map(slot => sessionName('rig-host', '/home/w8', slot));
        expect((await rig.tmux('new-session', '-d', '-s', first)).code).toBe(0);
        const server = await serverPids();
        const machine = new MachineState();
        await machine.update(SLOT_MAPPING_STATE_KEY, { 0: first });
        await rig.ok(`kill -STOP ${server}`);
        await rig.ok('rm -rf "/tmp/tmux-$(id -u)"');
        try {
            const claim = await rig.exec(buildClaimSessionCommand(second, '/home/w8', { tmuxPath: RIG_TMUX, tmuxVersion: target.version, owner: '0123abcd-89ef4567' }));
            expect(claim.code).toBeUndefined();
            expect(readListSessionsResult(await rig.exec(buildListSessions(RIG_TMUX)))).toBeUndefined();
            expect(await listRunningTerminals(rig.exec, RIG_TMUX)).toBeUndefined();
            const window = new RigWindow(rig, machine, { hostKey: 'rig-host', workspaceKey: '/home/w8', cwd: '/home/w8' });
            await window.connect();
            expect(window.provider.mappedSlots(), 'the window still knows its terminal').toEqual([0]);
            window.provider.dispose();
            expect(await serverPids()).toBe(server);
        } finally {
            await rig.ok(`kill -CONT ${server}`);
        }
        await rig.waitUntil('the terminals', async () => (await rig.sessionNames()).join() === first);
        expect(readListSessionsResult(await rig.exec(buildListSessions(RIG_TMUX)))?.map(({ name }) => name)).toEqual([first]);
    });

    it('nothing to recover when no server runs', async () => {
        await rig.run('rm -rf "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"');

        const capability = await probeTmux(rig.rawExec, 'linux');

        expect(capability).toEqual({ available: true, version: target.version, path: RIG_TMUX });
        expect(await rig.sessionNames()).toEqual([]);
    });

    it('a server on another socket (-L) is never signalled', async () => {
        expect((await rig.tmux('-L', 'named', 'new-session', '-d', '-s', 'n')).code).toBe(0);
        const inode = () => rig.ok('stat -c %i "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/named"');
        const before = await inode();

        const capability = await probeTmux(rig.rawExec, 'linux');

        expect(capability).not.toHaveProperty('socketRecovered');
        // SIGUSR1 would have recreated the named socket: a new inode.
        expect(await inode()).toBe(before);
    });

    it.each(['/tmp/orst sockets', '/tmp/orst  two  spaces'])('a TMUX_TMPDIR with spaces in it (%j) is recovered too', async tmpdir => {
        const withTmpdir = (command: string) => rig.rawExec(`env TMUX_TMPDIR='${tmpdir}' ${command}`);
        await rig.run(`mkdir -p '${tmpdir}' && TMUX_TMPDIR='${tmpdir}' ${RIG_TMUX} new-session -d -s kept`);
        await rig.run(`rm -rf '${tmpdir}'/tmux-$(id -u)`);

        const capability = await probeTmux(withTmpdir, 'linux');

        expect(capability).toEqual({ available: true, version: target.version, path: RIG_TMUX, tmpdir, socketRecovered: true });
        expect((await rig.run(`TMUX_TMPDIR='${tmpdir}' ${RIG_TMUX} has-session -t =kept`)).code).toBe(0);
        await rig.run(`rm -rf '${tmpdir}'`);
    });

    it('a socket whose path merely ends in the default path is never signalled', async () => {
        // `<prefix> /tmp/tmux-<uid>/default`: comparing only the last field of /proc/net/unix
        // would take this server for the one that lost the default socket.
        const lookalike = await rig.ok('printf %s "/tmp/orst x /tmp/tmux-$(id -u)/default"');
        await rig.run(`mkdir -p "$(dirname '${lookalike}')"`);
        expect((await rig.tmux('-S', lookalike, 'new-session', '-d', '-s', 'l')).code).toBe(0);
        const inode = () => rig.ok(`stat -c %i '${lookalike}'`);
        const before = await inode();

        const capability = await probeTmux(rig.rawExec, 'linux');

        expect(capability).not.toHaveProperty('socketRecovered');
        expect(await inode()).toBe(before);
        await rig.run('rm -rf "/tmp/orst x"');
    });

    it('two servers claiming the deleted path: neither is signalled', async () => {
        expect((await rig.tmux('new-session', '-d', '-s', 'first')).code).toBe(0);
        await rig.run('rm -rf "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"');
        expect((await rig.tmux('new-session', '-d', '-s', 'second')).code).toBe(0);
        await rig.run('rm -rf "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"');
        const pids = await serverPids();
        expect(pids.split(' ')).toHaveLength(2);

        const capability = await probeTmux(rig.rawExec, 'linux');

        expect(capability).not.toHaveProperty('socketRecovered');
        expect(await rig.sessionNames()).toEqual([]);
        expect(await serverPids()).toBe(pids);
    });

    // In /tmp anyone can create `tmux-<uid>` once it is gone. The server used to be told to put
    // its socket there, within reach of whoever made the directory, and tmux then refused the
    // directory ("unsafe permissions") while the probe reported a recovery.
    it('never puts the socket into a directory another user made', async () => {
        expect((await rig.tmux('new-session', '-d', '-s', 'kept')).code).toBe(0);
        const dir = await rig.ok('printf %s "/tmp/tmux-$(id -u)"');
        await rig.run(`rm -rf ${dir}`);
        const stranger = await RigSession.open(target, 'u-bash');
        try {
            await stranger.ok(`mkdir ${dir} && chmod 0777 ${dir}`);

            const capability = await probeTmux(rig.rawExec, 'linux');

            expect(capability).toEqual({ available: true, version: target.version, path: RIG_TMUX });
            expect(await stranger.ok(`ls -A ${dir}`)).toBe('');
        } finally {
            await stranger.run(`rm -rf ${dir}`);
            await stranger.close();
        }
    });

    it('a server that still has its socket is left alone', async () => {
        expect((await rig.tmux('new-session', '-d', '-s', 'kept')).code).toBe(0);

        const capability = await probeTmux(rig.rawExec, 'linux');

        expect(capability).toEqual({ available: true, version: target.version, path: RIG_TMUX });
        expect(await rig.sessionNames()).toEqual(['kept']);
    });

    // tmux picks its server from TMUX_TMPDIR. Our commands run in a non-login shell; VS Code
    // starts a terminal with the environment of an interactive LOGIN shell. With the variable
    // set in the login profile only, those are two servers.
    describe('TMUX_TMPDIR set in the login profile only', () => {
        const session = sessionName('rig-host', '/home/w8', 0);
        const probed = { tmuxPath: RIG_TMUX, tmuxVersion: target.version, owner: '0123abcd-89ef4567' };
        const otherServer = async (...args: string[]): Promise<string> =>
            (await rig.run(`TMUX_TMPDIR="$HOME/login-tmp" ${[RIG_TMUX, ...args].map(escapeShellArg).join(' ')}`)).stdout.trim();

        beforeEach(async () => {
            await rig.ok('mkdir -p "$HOME/login-tmp" && printf \'export TMUX_TMPDIR="$HOME/login-tmp"\\n\' > "$HOME/.bash_profile"');
        });

        afterEach(async () => {
            await rig.run('pkill -KILL -U "$(id -u)" -x "tmux: server"; rm -rf "$HOME/login-tmp" "$HOME/.bash_profile"');
        });

        /** Claim the slot over our exec, then start the terminal as VS Code's server does: the
         * attach argv in the environment `bash -ilc` ends up with, after `env` edits it. */
        async function openTerminal(...env: string[]): Promise<void> {
            expect((await rig.exec(buildClaimSessionCommand(session, '/home/w8', probed))).code).toBe(0);
            const attach = ['env', ...env, RIG_TMUX, ...buildAttachOrCreateArgv(session, '/home/w8', undefined, probed)];
            await rig.spawnHeldClient('/bin/bash', ['-ilc', `exec ${attach.map(escapeShellArg).join(' ')}`]);
        }

        // Terminals opened before the two were kept together are still on the other server. They
        // cannot be moved, so a connection that finds them there works there: anything else
        // would reopen their tabs on an empty shell while the real work runs on unseen.
        const other = async (): Promise<string> => `${await rig.ok('printf %s "$HOME"')}/login-tmp`;
        const theDefault = () => ({ available: true, version: target.version, path: RIG_TMUX });

        it('finds terminals that were used there and works on that server, commands included', async () => {
            await openTerminal();
            await rig.waitUntil('the terminal', async () => (await otherServer('list-clients', '-F', '#{client_session}')) === session);

            const capability = await probeTmux(rig.rawExec, 'linux');

            expect(capability).toEqual({ ...theDefault(), tmpdir: await other(), otherServer: 'followed' });
            const exec = createRemoteExec(rig.rawExec, 8000, () => capability);
            const rows = parseListSessions((await exec(buildListSessions(RIG_TMUX))).stdout);
            expect(rows).toMatchObject([{ name: session, attached: true }]);
            const window = await RigSession.open(target, WORKERS.socketRecovery);
            void window.rawExec(buildCloseWatchCommand('0123abcd-89ef4567', RIG_TMUX, capability.tmpdir)).catch(() => undefined);
            await rig.waitUntil('the close watch', async () => (await rig.run('pgrep -u "$(id -u)" -x cat')).code === 0);
            await otherServer('set-option', '-t', `=${session}:`, '@orst_owner', '0123abcd-89ef4567');
            await window.close();
            await rig.waitUntil('the close marker over there', async () =>
                (await otherServer('display-message', '-p', '-t', `=${session}:`, '#{@orst_closed}')).startsWith('0123abcd-89ef4567:'));
        });

        it('is back on the default server once the other one is gone', async () => {
            await openTerminal();
            await rig.waitUntil('the terminal', async () => (await otherServer('list-clients', '-F', '#{client_session}')) === session);
            expect(await probeTmux(rig.rawExec, 'linux')).toMatchObject({ otherServer: 'followed' });

            await otherServer('kill-server');

            expect(await probeTmux(rig.rawExec, 'linux')).toEqual(theDefault());
        });

        it.each<[string, () => Promise<unknown>]>([
            ['only a claim nobody attached to', () => otherServer('new-session', '-d', '-s', session)],
            ['only the user\'s own sessions, used ones included', async () => {
                for (const name of ['main', 'code-notes', 'code-a-0']) {
                    await rig.spawnHeldClient('env', ['TMUX_TMPDIR=/home/w8/login-tmp', RIG_TMUX, 'new-session', '-s', name]);
                }
                await rig.waitUntil('three clients', async () => (await otherServer('list-clients')).split('\n').length === 3);
            }],
        ])('stays, silently, when the other server has %s', async (_what, arrange) => {
            await arrange();
            const state = () => otherServer('list-sessions', '-F', '#{session_name} #{session_activity} #{session_attached}');
            const before = await state();
            const options = await otherServer('show-options', '-g');

            expect(await probeTmux(rig.rawExec, 'linux')).toEqual(theDefault());

            expect(before).not.toBe('');
            expect(await state()).toBe(before);
            expect(await otherServer('show-options', '-g')).toBe(options);
        });

        const usedAt = async (tmpdir: string, name: string): Promise<void> => {
            await rig.ok(`mkdir -p ${tmpdir}`);
            await rig.spawnHeldClient('env', [`TMUX_TMPDIR=${tmpdir}`, RIG_TMUX, 'new-session', '-s', name]);
            await rig.waitUntil(`a client in ${tmpdir}`, async () =>
                (await rig.run(`TMUX_TMPDIR=${tmpdir} ${RIG_TMUX} list-clients -F '#{client_session}'`)).stdout.trim() === name);
        };

        it('with one server nothing changes: one round trip, the same answer, the same commands', async () => {
            await usedAt('/tmp', session);
            const sent: string[] = [];
            const recording = (command: string) => {
                sent.push(command);
                return rig.rawExec(command);
            };

            const capability = await probeTmux(recording, 'linux');
            await createRemoteExec(recording, 8000, () => capability)(buildListSessions(RIG_TMUX));

            expect(capability).toEqual(theDefault());
            expect(sent).toHaveLength(2);
            expect(sent[1]).toBe(wrapWithExitCode(buildListSessions(RIG_TMUX)));
            expect(buildCloseWatchCommand('0123abcd-89ef4567', RIG_TMUX, capability.tmpdir)).toBe(buildCloseWatchCommand('0123abcd-89ef4567', RIG_TMUX));
        });

        it('stays on ours when both have terminals that were used, and says so', async () => {
            await usedAt(await other(), session);
            await usedAt('/tmp', sessionName('rig-host', '/home/w8', 1));

            expect(await probeTmux(rig.rawExec, 'linux')).toEqual({ ...theDefault(), otherServer: 'ignored' });
        });

        it('stays on ours when two other servers have some, and says so', async () => {
            await usedAt(await other(), session);
            await usedAt(`${await other()}/third`, session);

            expect(await probeTmux(rig.rawExec, 'linux')).toEqual({ ...theDefault(), otherServer: 'ignored' });
        });

        it('stays on ours when the other server does not answer, without holding up the connect', async () => {
            await usedAt(await other(), session);
            await rig.ok('pkill -STOP -U "$(id -u)" -x "tmux: server"');
            try {
                const started = Date.now();
                expect(await probeTmux(rig.rawExec, 'linux')).toEqual({ ...theDefault(), otherServer: 'ignored' });
                expect(Date.now() - started).toBeLessThan(4000);
            } finally {
                await rig.ok('pkill -CONT -U "$(id -u)" -x "tmux: server"');
            }
        });

        it('follows into a directory with spaces and quotes in its name', async () => {
            const odd = `${await other()}/it's a  "dir"`;
            await rig.ok(`mkdir -p ${escapeShellArg(odd)}`);
            await rig.spawnHeldClient('env', [`TMUX_TMPDIR=${odd}`, RIG_TMUX, 'new-session', '-s', session]);
            await rig.waitUntil('the client', async () => (await rig.run(`TMUX_TMPDIR=${escapeShellArg(odd)} ${RIG_TMUX} list-clients`)).stdout !== '');

            expect(await probeTmux(rig.rawExec, 'linux')).toEqual({ ...theDefault(), tmpdir: odd, otherServer: 'followed' });
        });

        // The same directory under two names is one server.
        it('a TMUX_TMPDIR that is a symlink is not another server', async () => {
            const link = `${await other()}/link`;
            await rig.ok(`mkdir -p ${await other()}/real && ln -s real ${link}`);
            await usedAt(link, session);
            const linked = (command: string) => rig.rawExec(`env TMUX_TMPDIR='${link}' ${command}`);

            expect(await probeTmux(linked, 'linux')).toEqual({ ...theDefault(), tmpdir: link });
        });

        it('left alone, the terminal runs on a second server our commands never see', async () => {
            await openTerminal();
            await rig.waitUntil('the terminal', async () => (await otherServer('list-clients', '-F', '#{client_session}')) === session);

            expect(await rig.sessionNames()).toEqual([session]); // the claim: same name, nobody on it
            expect(await rig.clientCount(session)).toBe(0);
            // What closing the tab does today: the empty claim dies, the real terminal stays.
            expect((await rig.tmux('kill-session', '-t', `=${session}`)).code).toBe(0);
            expect(await otherServer('list-sessions', '-F', '#{session_name}')).toBe(session);
        });

        it('launched with the value the probe reports (here: none), it is on the server our commands manage', async () => {
            const capability = await probeTmux(rig.rawExec, 'linux');
            expect(capability).toEqual({ available: true, version: target.version, path: RIG_TMUX });

            await openTerminal('-u', 'TMUX_TMPDIR');
            await rig.waitUntil('the terminal', async () => (await rig.clientCount(session)) === 1);

            expect(await otherServer('list-sessions', '-F', '#{session_name}')).toBe('');
        });
    });
});
