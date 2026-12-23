import type * as vscode from 'vscode';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { buildClaimSessionCommand, sessionName } from '../../src/tmux/tmuxSession';
import { describeRig, RIG_TMUX, RigSession, sleep, WORKERS } from './rig';
import { MachineState, type OpenedTerminal, RigWindow } from './window';

// What becomes of a session when its tab closes or changes hands, with the clock and the tmux of a
// real remote. VS Code reports a tab that was detached, or dragged to another window, as closed by
// the user; the one difference is that its process, a tmux client, lives on
// (`src/tmux/endSessions.ts`).

const CTX = { hostKey: 'rig-host', workspaceKey: '/home/closed', cwd: '/tmp' };
const OTHER_FOLDER = { ...CTX, workspaceKey: '/home/other' };

/** Longer than the remote goes on trying after a close. */
const DONE_MS = 11_000;

const terminalOn = (session: string): vscode.Terminal => ({
    creationOptions: { shellPath: 'tmux', shellArgs: ['new-session', '-A', '-s', session] },
    processId: Promise.resolve(undefined),
}) as unknown as vscode.Terminal;

/** A terminal VS Code handed over with its process: the extension sees no arguments. */
const handedOver = (pid: number): vscode.Terminal =>
    ({ creationOptions: {}, processId: Promise.resolve(pid) }) as unknown as vscode.Terminal;

const closedByUser = (terminal: vscode.Terminal): vscode.Terminal =>
    Object.assign(terminal, { exitStatus: { code: undefined, reason: 3 } });

describeRig('a tab that closes or changes hands (real tmux)', target => {
    let rig: RigSession;
    let observer: RigSession;
    let state: MachineState;
    let window: RigWindow;

    beforeAll(async () => {
        observer = await RigSession.open(target, WORKERS.closedTab);
    });

    afterAll(async () => {
        await observer.resetTmux();
        await observer.close();
    });

    beforeEach(async () => {
        await observer.resetTmux();
        rig = await RigSession.open(target, WORKERS.closedTab);
        state = new MachineState();
        window = new RigWindow(rig, state, CTX);
    });

    afterEach(() => rig.close());

    /** The user opens a terminal, and it is on screen, attached. */
    async function open(): Promise<OpenedTerminal & { terminal: vscode.Terminal }> {
        const opened = await window.newTerminal();
        const terminal = terminalOn(opened.session);
        window.provider.handleTerminalOpened(terminal);
        await observer.waitUntil('attached', () => observer.heldClientAttached(opened.holderPid, opened.session));
        return { ...opened, terminal };
    }

    /** The user closes the tab, and VS Code ends its process `leavesAfterMs` later. */
    async function close({ terminal, holderPid }: { terminal: vscode.Terminal; holderPid: number }, leavesAfterMs = 250): Promise<void> {
        window.provider.handleTerminalClosed(closedByUser(terminal));
        await sleep(leavesAfterMs);
        await observer.closeHeldClient(holderPid);
    }

    const noSessions = async (): Promise<boolean> => (await observer.sessionNames()).length === 0;
    const ownerOf = async (session: string): Promise<string> =>
        (await observer.tmux('show-options', '-v', '-t', `=${session}:`, '@orst_owner')).stdout.trim();

    // `resetTmux` itself: two tests below end while a terminal is being launched. Its command list
    // reaches `new-session` here just after the server was told to exit.
    it('starts from a clean remote although the last test left a server that refuses every client', async () => {
        await observer.ok([
            'd=$(mktemp -d); mkfifo "$d/started" "$d/go"',
            `${RIG_TMUX} run-shell "echo > $d/started; cat $d/go" ';' new-session -d -s late > /dev/null 2>&1 &`,
            'cat "$d/started"',
            'server=$(pgrep -u "$(id -u)" -x "tmux: server")',
            `kill -STOP $!; ${RIG_TMUX} kill-server`,
            'echo > "$d/go"',
            'timeout 10 sh -c "until pgrep -P $server -x bash; do sleep 0.1; done"', // the pane of `late`
            'kill -KILL $!',
        ].join('\n'));
        const refused = await observer.tmux('new-session', '-d', '-s', 'refused');
        expect(refused.code).not.toBe(0);

        await observer.resetTmux();

        expect(await observer.tmux('new-session', '-d', '-s', 'fresh')).toMatchObject({ code: 0, stderr: '' });
        expect(await observer.sessionNames()).toEqual(['fresh']);
    });

    it('ends the session right after VS Code has ended the process, and frees the slot', async () => {
        const first = await open();
        const started = Date.now();
        await close(first);
        await observer.waitUntil('session gone', noSessions, 2500);
        console.log(`tmux ${target.version}: session gone ${Date.now() - started} ms after the close`);

        await sleep(1000);
        expect((await window.newTerminal()).session).toBe(first.session);
    });

    it('ends the session of a terminal that keeps printing, whose process VS Code lets run for 5 s', async () => {
        await close(await open(), 5000);
        await observer.waitUntil('session gone', noSessions, 3000);
    });

    it('ends five that close at once', async () => {
        const terminals = [await open(), await open(), await open(), await open(), await open()];
        await Promise.all(terminals.map(terminal => close(terminal)));
        await observer.waitUntil('all sessions gone', noSessions, 4000);
    });

    it.each([150, 3000])('ends the session although the window is gone %i ms after the close', async ms => {
        const closing = await open();
        window.provider.handleTerminalClosed(closedByUser(closing.terminal));
        await sleep(ms);
        await rig.close();
        window.provider.dispose();
        await sleep(4500 - ms);
        expect(await observer.sessionNames()).toEqual([closing.session]); // its process is still there

        await observer.closeHeldClient(closing.holderPid);
        await observer.waitUntil('session gone', noSessions, 3000);
    });

    it('keeps the session of a tab that moved, also over a reload, and gives its slot to nobody', async () => {
        const moved = await open();
        window.provider.handleTerminalClosed(closedByUser(moved.terminal)); // and the process lives on
        await sleep(DONE_MS);
        expect(await observer.heldClientAttached(moved.holderPid, moved.session)).toBe(true);
        // Nothing of ours is left waiting on the remote.
        expect((await observer.run('pgrep -u "$(id -u)" -fa "until_[g]one"')).stdout).toBe('');

        const reloaded = new RigWindow(rig, state, CTX);
        await reloaded.connect();
        expect(reloaded.opened).toEqual([]);
        expect(await observer.heldClientAttached(moved.holderPid, moved.session)).toBe(true);
        expect((await reloaded.newTerminal()).session).not.toBe(moved.session);
    });

    it('ends the session when the tab is closed in the window it was dragged to', async () => {
        const moved = await open();
        window.provider.handleTerminalClosed(closedByUser(moved.terminal));
        const [pid] = await observer.clientPids(moved.session);
        const second = new RigWindow(rig, new MachineState(), OTHER_FOLDER);
        const guest = handedOver(pid);
        second.provider.handleTerminalOpened(guest);
        await sleep(DONE_MS);
        expect(await observer.sessionNames()).toEqual([moved.session]);

        second.provider.handleTerminalClosed(closedByUser(guest));
        await sleep(250);
        await observer.closeHeldClient(moved.holderPid);
        await observer.waitUntil('session gone', noSessions, 3000);
    });

    it('makes a terminal handed over from another machine this one\'s, and ends it with its tab', async () => {
        const theirs = await open();
        const [pid] = await observer.clientPids(theirs.session);
        const laptop = new RigWindow(rig, new MachineState(), CTX);
        const terminal = handedOver(pid);
        laptop.provider.handleTerminalOpened(terminal);
        await observer.waitUntil('tagged', async () => await ownerOf(theirs.session) === laptop.clientId);

        laptop.provider.handleTerminalClosed(closedByUser(terminal));
        await sleep(250);
        await observer.closeHeldClient(theirs.holderPid);
        await observer.waitUntil('session gone', noSessions, 3000);
    });

    // The claim of the terminal's session waits on the host while tmux hangs, and is carried out when
    // tmux goes on. No list shows it at first: the claim's `run-shell` lets later commands go ahead.
    it.each([
        ['', false],
        [', also with its connection gone', true],
    ])('leaves nothing of a new terminal that tmux was too slow for%s', async (_what, cut) => {
        const first = await open();
        await observer.ok(`tmux set-hook -g session-created 'set-option -g @created yes'`);
        const server = (await observer.ok(`tmux display-message -p '#{pid}'`)).trim();
        await observer.ok(`kill -STOP ${server}`);
        try {
            const profile = await window.provider.provideTerminalProfile() as unknown as { options: vscode.TerminalOptions };
            expect(profile.options).toEqual({}); // a plain shell
            if (cut) {
                await rig.close();
            }
        } finally {
            await observer.ok(`kill -CONT ${server}`);
        }
        await observer.waitUntil('the claim to run', async () => (await observer.tmux('show-options', '-gv', '@created')).stdout.trim() === 'yes');
        await sleep(1000);

        expect(await observer.sessionNames()).toEqual([first.session]);
        expect(await observer.heldClientAttached(first.holderPid, first.session)).toBe(true);
    });

    it('ends what is left of such a terminal at the next connect, and opens no tab for it', async () => {
        const first = await open();
        const left = sessionName(CTX.hostKey, CTX.workspaceKey, 1);
        const used = sessionName(CTX.hostKey, CTX.workspaceKey, 2);
        for (const name of [left, used]) {
            await observer.ok(buildClaimSessionCommand(name, '/tmp', { owner: window.clientId, tmuxPath: RIG_TMUX, tmuxVersion: target.version }));
        }
        const visit = await observer.spawnHeldClient(RIG_TMUX, ['attach-session', '-t', `=${used}`]);
        await observer.waitUntil('a visit', () => observer.heldClientAttached(visit, used));
        await observer.closeHeldClient(visit);

        const reloaded = new RigWindow(rig, state, CTX);
        await reloaded.connect();

        await observer.waitUntil('the unused one gone', async () => !(await observer.sessionNames()).includes(left), 5000);
        expect((await observer.sessionNames()).sort()).toEqual([first.session, used]);
        expect(reloaded.opened.map(({ session }) => session).sort()).toEqual([first.session, used]);
    });

    it('keeps running sessions over a reload whose first second is refused', async () => {
        const [first, second] = [await open(), await open()];
        const pids = (): Promise<string> => observer.ok('tmux list-panes -a -F "#{pane_pid}" | sort');
        const before = await pids();
        await observer.closeHeldClient(first.holderPid);
        await observer.closeHeldClient(second.holderPid);

        let refused = true;
        const reloaded = new RigWindow({
            exec: (command: string) => refused ? Promise.reject(new Error('(SSH) Channel open failure')) : rig.exec(command),
            spawnHeldClient: (path: string, args: readonly string[]) => rig.spawnHeldClient(path, args),
        } as unknown as RigSession, state, CTX);
        void reloaded.provider.initialize();
        await Promise.all([reloaded.provider.provideTerminalProfile(), reloaded.provider.provideTerminalProfile()]);
        refused = false;
        await reloaded.connect();
        await sleep(6000); // past the first retry of anything that got no answer

        expect(await pids()).toBe(before);
        expect(reloaded.opened.map(({ session }) => session).sort()).toEqual([first.session, second.session]);
    });
});
