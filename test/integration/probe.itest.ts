import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { probeTmux } from '../../src/tmux/tmuxBootstrap';
import { describeRig, RIG_TMUX, RigSession, SHELL_USERS, WORKERS } from './rig';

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

        expect(capability).toEqual({ available: true, version: target.version, path: RIG_TMUX, socketRecovered: true });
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

    it('a server that still has its socket is left alone', async () => {
        expect((await rig.tmux('new-session', '-d', '-s', 'kept')).code).toBe(0);

        const capability = await probeTmux(rig.rawExec, 'linux');

        expect(capability).toEqual({ available: true, version: target.version, path: RIG_TMUX });
        expect(await rig.sessionNames()).toEqual(['kept']);
    });
});
