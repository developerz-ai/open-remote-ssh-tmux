import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { escapeShellArg } from '../../src/common/shellQuote';
import { decideAwayNotice } from '../../src/tmux/awayNotice';
import { buildListRunningTerminals, readRunningTerminals, type RunningTerminal, type RunningTerminalsSnapshot } from '../../src/tmux/runningTerminals';
import { buildAttachOrCreateArgv, buildClaimSessionCommand, buildCloseWatchCommand, sessionName } from '../../src/tmux/tmuxSession';
import { describeRig, PtyClient, RIG_TMUX, RigSession, sleep, versionAtLeast, WORKERS } from './rig';

// Which terminals run on the host, in whichever folder, and what happened to them while no
// window was there: the listing, the recorded folder and the recorded program, against real tmux.

const HOST = 'rig-host';
const OWNER = '0123abcd-89ef4567';

/** What a terminal like VS Code's says when tmux, on attaching, asks what it is and can do. */
const DEVICE_ANSWERS: Record<string, string> = {
    '\x1b[c': '\x1b[?1;2c',
    '\x1b[>c': '\x1b[>0;276;0c',
    '\x1b[>q': '\x1bP>|xterm.js(5.6.0)\x1b\\',
    '\x1b[?996n': '\x1b[?997;1n',
    '\x1b[?2026$p': '\x1b[?2026;2$y',
    '\x1b]10;?': '\x1b]10;rgb:cccc/cccc/cccc\x1b\\',
    '\x1b]11;?': '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\',
};

describeRig('running terminals (real tmux)', target => {
    let rig: RigSession;
    let home: string;

    beforeAll(async () => {
        rig = await RigSession.open(target, WORKERS.runningTerminals);
        home = await rig.ok('printf %s "$HOME"');
    });

    afterAll(async () => {
        await rig.resetTmux();
        await rig.close();
    });

    beforeEach(async () => {
        await rig.resetTmux();
        await rig.run('rm -rf "$HOME"/work "$HOME"/pwned*');
    });

    const probed = { tmuxPath: RIG_TMUX, tmuxVersion: target.version, owner: OWNER };

    async function list(): Promise<RunningTerminalsSnapshot> {
        const snapshot = readRunningTerminals(await rig.exec(buildListRunningTerminals(RIG_TMUX)), { hostKeys: [HOST] });
        expect(snapshot).toBeDefined();
        return snapshot!;
    }

    const only = async (): Promise<RunningTerminal> => {
        const { terminals } = await list();
        expect(terminals).toHaveLength(1);
        return terminals[0];
    };

    /** Open a terminal in `folder` the way a window does: claim it, then attach. */
    async function open(folder: string): Promise<string> {
        const session = sessionName(HOST, folder, 0);
        await rig.ok(`mkdir -p ${escapeShellArg(folder)}`);
        expect((await rig.exec(buildClaimSessionCommand(session, folder, probed))).code).toBe(0);
        await rig.spawnHeldClient(RIG_TMUX, buildAttachOrCreateArgv(session, folder, undefined, probed));
        await rig.waitUntil(`a client on ${session}`, async () => (await rig.clientCount(session)) === 1);
        return session;
    }

    /** A detached session running a copy of `sh` called `program`, so the name is ours to pick. */
    async function run(session: string, program: string, script: string): Promise<void> {
        await rig.ok(`mkdir -p "$HOME/work" && cp /bin/sh "$HOME/work/"${escapeShellArg(program)}`);
        const inner = `exec ${escapeShellArg(`${home}/work/${program}`)} -c ${escapeShellArg(script)}`;
        expect((await rig.tmux('new-session', '-d', '-s', session, inner)).code).toBe(0);
        expect((await rig.tmux('set-option', '-t', `=${session}:`, '@orst_owner', OWNER)).code).toBe(0);
    }

    /** Run the close watch on a connection of its own and drop that connection. */
    async function closeWindow(session: string, edit: (command: string) => string = command => command): Promise<void> {
        const window = await RigSession.open(target, WORKERS.runningTerminals);
        void window.rawExec(edit(buildCloseWatchCommand(OWNER, RIG_TMUX))).catch(() => undefined);
        await rig.waitUntil('the close watch', async () => (await rig.run(`pgrep -u "$(id -u)" -x cat`)).code === 0);
        await window.close();
        await rig.waitUntil('the close marker', async () =>
            (await rig.tmux('display-message', '-p', '-t', `=${session}:`, '#{@orst_closed}')).stdout.startsWith(OWNER));
    }

    it.each(['work/проект', `work/it's #(touch pwned) "x"; #[b]`, `work/${'long/'.repeat(190)}end`, `work/${'long/'.repeat(500)}end`])(
        'lists an open terminal with its folder: %j', async path => {
            const folder = `${home}/${path}`;
            const session = await open(folder);

            const { now, bootedAt, terminals } = await list();

            expect(terminals).toEqual([{
                session, slot: 0, program: 'bash', folder, attached: true, owner: OWNER,
                createdAt: expect.any(Number) as number, lastOutputAt: expect.any(Number) as number, lastInputAt: expect.any(Number) as number,
            }]);
            expect(now! - terminals[0].createdAt).toBeLessThan(60);
            expect(bootedAt!).toBeLessThan(now!);
            expect((await rig.run('ls "$HOME"/pwned*')).code).not.toBe(0);
        });

    it('never lists the user\'s own sessions, and lists nothing without a server', async () => {
        expect((await list()).terminals).toEqual([]);
        for (const name of ['main', 'my notes', 'code-a-0']) {
            expect((await rig.tmux('new-session', '-d', '-s', name)).code).toBe(0);
        }
        expect((await list()).terminals).toEqual([]);
    });

    // A session an older version made carries no folder. tmux >= 3.2 knows where it started;
    // before that, the shell's directory and those above it are all there is.
    it('recovers the folder of a session that carries none, after `cd sub/dir`', async () => {
        const folder = `${home}/work/old`;
        await rig.ok(`mkdir -p ${folder}/sub/dir`);
        expect((await rig.tmux('new-session', '-d', '-s', sessionName(HOST, folder, 0), '-c', folder, `cd sub/dir && exec sleep 600`)).code).toBe(0);
        await rig.waitUntil('sleep', async () => (await only()).program === 'sleep');

        expect((await only()).folder).toBe(folder);
        const left = sessionName(HOST, folder, 1);
        expect((await rig.tmux('new-session', '-d', '-s', left, '-c', folder, 'cd / && exec sleep 600')).code).toBe(0);
        await rig.waitUntil('both', async () => (await list()).terminals.filter(terminal => terminal.program === 'sleep').length === 2);
        expect((await list()).terminals.find(terminal => terminal.session === left)?.folder)
            .toBe(versionAtLeast(target.version, '3.2') ? folder : undefined);
    });

    it.each([
        ['agent', 'agent'],
        ['x;', 'x;'],
        ['#(touch pwned)', '#(touch'],
        ['a#{pid}%H', 'a#{pid}%H'],
        ['$(touch pwned)', 'touch'],
    ])('a window that closes records what was running, literally: %j', async (program, shown) => {
        const session = sessionName(HOST, home, 0);
        await run(session, program, 'cd; while :; do sleep 600; done');
        await rig.waitUntil(program, async () => (await only()).program === shown);

        await closeWindow(session);

        const { now } = await list();
        const terminal = await only();
        expect(terminal).toMatchObject({ programAtClose: shown, closedBy: { client: OWNER } });
        expect(now! - terminal.closedBy!.at).toBeLessThan(60);
        expect((await rig.run('ls "$HOME"/pwned*')).code).not.toBe(0);
    });

    // What tells a window that is still there from one that closed (`windowClosedAt`).
    it('last input: a key press and an attach move it, output and the answers tmux asked for do not', async () => {
        const session = sessionName(HOST, home, 0);
        await run(session, 'agent', 'while :; do echo x; sleep 0.2; done');
        const tick = (): Promise<void> => sleep(1500); // the host's clock counts in seconds
        const created = (await only()).lastInputAt!;

        await tick();
        const printing = await only();
        expect(printing.lastOutputAt).toBeGreaterThan(created);
        expect(printing.lastInputAt).toBe(created);

        const client = await PtyClient.open(target, WORKERS.runningTerminals, RIG_TMUX, ['attach-session', '-t', `=${session}`]);
        await rig.waitUntil('the client', async () => (await rig.clientCount(session)) === 1);
        const attached = (await only()).lastInputAt!;
        expect(attached).toBeGreaterThan(created);

        await tick();
        const questions = Object.keys(DEVICE_ANSWERS).filter(question => client.text.includes(question));
        expect(questions).toContain('\x1b[c');
        for (const question of questions) {
            client.write(DEVICE_ANSWERS[question]);
            await sleep(100); // each on its own: a read that moved it must not hide behind another
        }
        await tick();
        expect((await only()).lastInputAt, questions.map(question => JSON.stringify(question)).join()).toBe(attached);

        client.write('k');
        await tick();
        expect((await only()).lastInputAt).toBeGreaterThan(attached);
        client.close();
    });

    it('the close marker is set even when the program cannot be recorded', async () => {
        const session = sessionName(HOST, home, 0);
        await run(session, 'agent', 'while :; do sleep 600; done');

        await closeWindow(session, command => {
            const broken = command.replace('set-option -F -t "=$n:"', 'set-option -F -t "=gone:"');
            expect(broken).not.toBe(command);
            return broken;
        });

        const terminal = await only();
        expect(terminal.closedBy?.client).toBe(OWNER);
        expect(terminal.programAtClose).toBeUndefined();
    });

    // Real sessions, real output, real markers; only the minutes in between are moved, by
    // dating the marker and the last input back and the clock forward.
    it('a program that kept printing and then stopped is quiet; one that ended is finished', async () => {
        const working = sessionName(HOST, home, 0);
        const ended = sessionName(HOST, home, 1);
        await run(working, 'agent', 'i=0; while [ $i -lt 20 ]; do echo $i; i=$((i+1)); sleep 0.1; done; while :; do sleep 600; done');
        expect((await rig.tmux('new-session', '-d', '-s', ended)).code).toBe(0);
        const now = (await list()).now!;
        for (const [session, option, value] of [
            [ended, '@orst_owner', OWNER], [working, '@orst_closed', `${OWNER}:${now - 400}`], [ended, '@orst_closed', `${OWNER}:${now - 400}`],
            [working, '@orst_running', 'agent'], [ended, '@orst_running', 'npm'],
        ]) {
            expect((await rig.tmux('set-option', '-t', `=${session}:`, option, value)).code).toBe(0);
        }
        const verdict = async (ahead: number, lastInput = now - 500) => {
            const { terminals, ...clocks } = await list();
            return decideAwayNotice({
                snapshot: { ...clocks, now: clocks.now! + ahead, terminals: terminals.map(terminal => ({ ...terminal, lastInputAt: lastInput })) },
                identities: [{ hostKey: HOST, workspaceKey: home }],
            });
        };
        const finished = { kind: 'finished', session: ended, program: 'npm' };

        expect(await verdict(0)).toEqual({ kind: 'changed', changes: [finished] });
        expect(await verdict(0, now - 399)).toBeUndefined(); // somebody typed after the window closed
        expect(await verdict(150)).toEqual({
            kind: 'changed',
            changes: [{ kind: 'quiet', session: working, program: 'agent', quietSeconds: expect.any(Number) as number }, finished],
        });
    });
});
