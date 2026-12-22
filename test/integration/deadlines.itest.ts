import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildRemoteHomeCommand, buildRemoteMkdirCommand, MKDIR_OK_MARKER } from '../../src/clipboard/clipboardImage';
import { DeadlineError } from '../../src/common/deadline';
import { createCloseWatch, createRemoteExec, WATCH_STOPPED_MARKER } from '../../src/tmux/remoteExec';
import { probeTmux } from '../../src/tmux/tmuxBootstrap';
import { SLOT_MAPPING_STATE_KEY } from '../../src/tmux/terminalProvider';
import { buildCloseWatchCommand, sessionName } from '../../src/tmux/tmuxSession';
import { describeRig, RIG_TMUX, RigSession, sleep, WORKERS } from './rig';
import { MachineState, RigWindow } from './window';

// Remote exec under failure: a remote that cannot answer must never hang the connect and
// must never be read as "your sessions are gone". The spec slice 02 (02-exec-deadlines.md)
// turns green — tagged (02).
//
// Not covered: a client/server *protocol version mismatch*. Every matrix release (2.6 to
// 3.8) speaks PROTOCOL_VERSION 8, so no pair of rig binaries can produce it.

const CTX = { hostKey: 'rig-host', workspaceKey: '/home/w6', cwd: '/home/w6' };

describeRig('remote exec deadlines and failure classification (real tmux)', target => {
    let rig: RigSession;

    beforeAll(async () => {
        rig = await RigSession.open(target, WORKERS.deadlines);
    });

    afterAll(async () => {
        await rig.resetTmux();
        await rig.close();
    });

    beforeEach(async () => {
        await rig.run('chmod 0700 "/tmp/tmux-$(id -u)/default" 2>/dev/null; true');
        await rig.resetTmux();
    });

    it('(02) an unreachable tmux socket keeps the slot mapping and opens no terminal', async () => {
        const name = sessionName(CTX.hostKey, CTX.workspaceKey, 0);
        expect((await rig.tmux('new-session', '-d', '-s', name)).code).toBe(0);
        const machine = new MachineState();
        await machine.update(SLOT_MAPPING_STATE_KEY, { 0: name });
        // The server is alive but this client cannot reach it: tmux answers
        // "error connecting to /tmp/tmux-<uid>/default (Permission denied)".
        await rig.ok('chmod 0000 "/tmp/tmux-$(id -u)/default"');
        try {
            const window = new RigWindow(rig, machine, CTX);

            await window.connect();

            expect(window.provider.mappedSlots()).toEqual([0]);
            expect(window.opened).toEqual([]);
        } finally {
            await rig.ok('chmod 0700 "/tmp/tmux-$(id -u)/default"');
        }
        expect(await rig.sessionNames()).toEqual([name]);
    });

    it('(02) the tmux probe settles within its deadline when the sshd serving it is SIGSTOPped', async () => {
        const victim = await RigSession.open(target, WORKERS.deadlines);
        // `$PPID` of the login shell running the exec is this connection's sshd process.
        const sshdPid = Number((await victim.rawExec('echo $PPID')).stdout.trim());
        expect(sshdPid).toBeGreaterThan(1);
        await rig.ok(`kill -STOP ${sshdPid}`);
        try {
            const started = Date.now();
            const settled = await Promise.race([
                probeTmux(victim.rawExec, 'linux').then(capability => capability.available),
                new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 15_000)),
            ]);

            expect(settled, 'probeTmux never settled').toBe(false);
            expect(Date.now() - started).toBeLessThan(10_000);
        } finally {
            await rig.ok(`kill -CONT ${sshdPid}`);
            await victim.close();
        }
    });

    it('(02) a tmux command settles within its deadline when the sshd serving it is SIGSTOPped', async () => {
        const victim = await RigSession.open(target, WORKERS.deadlines);
        const sshdPid = Number((await victim.rawExec('echo $PPID')).stdout.trim());
        await rig.ok(`kill -STOP ${sshdPid}`);
        try {
            const started = Date.now();
            const settled = await Promise.race([
                victim.exec('tmux list-sessions').then(() => 'resolved', () => 'rejected'),
                new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 15_000)),
            ]);

            expect(settled).toBe('rejected');
            expect(Date.now() - started).toBeLessThan(12_000);
        } finally {
            await rig.ok(`kill -CONT ${sshdPid}`);
            await victim.close();
        }
    });

    // sshd's `MaxSessions`: 10 by default, 2 in common hardening guides, 1 at the strictest.
    // 1.5.1 restored nothing at 1 and 2, and opened plain shells instead.
    describe('a server that runs only a few commands at a time', () => {
        /** A window that connects over `limited`; its terminals run on the pty host, which needs
         * no channel of ours, so they are started over the unlimited connection. */
        function windowOver(limited: RigSession, machine = new MachineState()): RigWindow {
            return new RigWindow({
                exec: limited.exec,
                spawnHeldClient: (path: string, args: readonly string[]) => rig.spawnHeldClient(path, args),
            } as unknown as RigSession, machine, CTX);
        }

        const closedBy = async (session: string): Promise<string> => {
            const { stdout, code } = await rig.tmux('display-message', '-p', '-t', `=${session}:`, '#{@orst_closed}');
            expect(code, `${session} is there`).toBe(0);
            return stdout.trim();
        };

        it.each([1, 2, 3, 10])('MaxSessions %i: connects, restores, opens, makes the image folder; the close watch only where there is room', async max => {
            const names = [0, 1].map(slot => sessionName(CTX.hostKey, CTX.workspaceKey, slot));
            for (const name of names) {
                expect((await rig.tmux('new-session', '-d', '-s', name)).code).toBe(0);
            }
            const limited = await rig.openLimited(WORKERS.deadlines, max);
            let watch: string | undefined;
            let client = 'no window yet';
            const failures: string[] = [];
            try {
                // The connect: platform, server install, probe, one right after the other.
                for (let i = 0; i < 6; i++) {
                    expect((await limited.rawExec('uname -s')).stdout.trim()).toBe('Linux');
                }
                expect(await probeTmux(limited.rawExec, 'linux')).toMatchObject({ available: true, path: RIG_TMUX });

                // The window: everything at once, the watch first, which is the worst order.
                const window = windowOver(limited);
                createCloseWatch({
                    current: () => limited,
                    run: async (connection, command, options) => { watch = (await connection.rawExec(command, undefined, options)).stdout; },
                    log: { trace: message => failures.push(message) },
                })(buildCloseWatchCommand(window.clientId, RIG_TMUX));
                const imageFolder = limited.rawExec(buildRemoteHomeCommand())
                    .then(({ stdout }) => limited.rawExec(buildRemoteMkdirCommand(`${stdout}/.cache/orst-test`)));
                await window.connect();
                expect(window.opened.map(({ session }) => session).sort()).toEqual(names);
                expect((await window.newTerminal()).session).toBe(sessionName(CTX.hostKey, CTX.workspaceKey, 2));
                expect((await imageFolder).stdout).toContain(MKDIR_OK_MARKER);

                expect(failures).toEqual([]);
                expect(watch?.trim()).toBe(max === 1 ? WATCH_STOPPED_MARKER : undefined);
                expect(await closedBy(names[0]), 'marked as closed while its window is open').not.toContain(window.clientId);
                client = window.clientId;
            } finally {
                await limited.close();
            }
            if (max === 1) {
                await sleep(1000);
                expect(await closedBy(names[0])).not.toContain(client);
            } else {
                await rig.waitUntil('the close marker', async () => (await closedBy(names[0])).startsWith(client));
            }
        });

        it('many terminals come back within their deadlines', async () => {
            const names = Array.from({ length: 10 }, (_, slot) => sessionName(CTX.hostKey, CTX.workspaceKey, slot));
            for (const name of names) {
                expect((await rig.tmux('new-session', '-d', '-s', name)).code).toBe(0);
            }
            const limited = await rig.openLimited(WORKERS.deadlines, 1);
            try {
                const window = windowOver(limited);
                await window.connect();
                expect(window.opened.map(({ session }) => session).sort()).toEqual(names);
            } finally {
                await limited.close();
            }
        });

        it('a command that got no channel by its deadline never runs', async () => {
            await rig.ok('rm -f ~/ran');
            const limited = await rig.openLimited(WORKERS.deadlines, 1);
            try {
                const busy = limited.rawExec('sleep 3');
                const late = createRemoteExec(limited.rawExec, 1000)('touch ~/ran');
                await expect(late).rejects.toBeInstanceOf(DeadlineError);
                await busy;
                expect((await limited.exec('true')).code).toBe(0); // there is a channel again
                await sleep(1000);
                expect((await rig.run('test -e ~/ran')).code).toBe(1);
            } finally {
                await limited.close();
            }
        });
    });
});
