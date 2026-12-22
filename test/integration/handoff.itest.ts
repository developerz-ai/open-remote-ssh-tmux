import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
    buildCloseWatchCommand,
    buildListClientPidsCommand,
    buildListClientsCommand,
    buildListSessions,
    buildSetOwnerCommand,
    parseListClientPids,
    parseListClients,
    parseListSessions,
    sessionName,
} from '../../src/tmux/tmuxSession';
import { escapeShellArg } from '../../src/common/shellQuote';
import { AwayCheck } from '../../src/tmux/awayCheck';
import { parseRunningTerminals } from '../../src/tmux/runningTerminals';
import { describeRig, PtyClient, RIG_TMUX, RigSession, SHELL_USERS, sleep, WORKERS } from './rig';
import { MachineState, RigWindow } from './window';

// Hand-off between two machines on the same remote workspace — the fork's headline
// feature — driven through the production `TmuxTerminalProvider` with real tmux clients
// (slice 03, 03-handoff-ownership.md). The two (03) specs were the defects:
//  - after B adopts A's session, A's reconnect read "mapped + attached" as its own stale pty
//    and reclaimed with `-A -D`, evicting B's live client;
//  - a window that dies without detaching leaves its pty — and tmux client — alive on the
//    remote for VS Code's reconnection grace (3 h), and B refused an attached session.
// Ownership now comes from the `@orst_owner` tag each attach writes; staleness from
// `#{client_activity}`.

const CTX = { hostKey: 'rig-host', workspaceKey: '/home/w4', cwd: '/home/w4' };

/** How long a decision gets to play out on the remote before the assertion. */
const SETTLE_MS = 1500;

/** Staleness threshold for these specs (production: 120 s). `client_activity` has
 * one-second resolution, hence the wait below is a full second longer. */
const STALE_S = 2;

describeRig('hand-off between machines (real tmux)', target => {
    let rigA: RigSession;
    let rigB: RigSession;

    beforeAll(async () => {
        rigB = await RigSession.open(target, WORKERS.handoff);
    });

    afterAll(async () => {
        await rigB.resetTmux();
        await rigB.close();
    });

    beforeEach(async () => {
        await rigB.resetTmux();
        rigA = await RigSession.open(target, WORKERS.handoff);
    });

    afterEach(async () => {
        await rigA.close();
    });

    it('(03) A adopted by B, then A reconnects: B\'s client is still attached', async () => {
        const machineA = new MachineState();
        const windowA = new RigWindow(rigA, machineA, CTX);
        await windowA.connect();
        const terminalA = await windowA.newTerminal();
        await rigB.waitUntil('A attached', () => rigB.heldClientAttached(terminalA.holderPid, terminalA.session));
        // A's window closes cleanly: the pty host hangs up its tmux client.
        await rigA.closeHeldClient(terminalA.holderPid);
        await rigB.waitUntil('A detached', async () => (await rigB.clientCount(terminalA.session)) === 0);

        const windowB = new RigWindow(rigB, new MachineState(), CTX);
        await windowB.connect();
        expect(windowB.opened.map(t => t.session)).toEqual([terminalA.session]);
        const terminalB = windowB.opened[0];
        await rigB.waitUntil('B adopted', () => rigB.heldClientAttached(terminalB.holderPid, terminalB.session));

        // A comes back (same machine state: its mapping still lists slot 0).
        const windowA2 = new RigWindow(rigA, machineA, CTX);
        await windowA2.connect();
        await sleep(SETTLE_MS);

        expect(await rigB.heldClientAttached(terminalB.holderPid, terminalB.session)).toBe(true);
        expect(windowA2.opened).toEqual([]);
        // Mapping hygiene: A's entry is forgotten, so the next reconnect does not re-litigate it.
        expect(windowA2.provider.mappedSlots()).toEqual([]);
    });

    it('(03) A dies without detaching: B gets the session with no manual detach-client', async () => {
        const windowA = new RigWindow(rigA, new MachineState(), CTX);
        await windowA.connect();
        const terminalA = await windowA.newTerminal();
        await rigB.waitUntil('A attached', () => rigB.heldClientAttached(terminalA.holderPid, terminalA.session));
        // A's VS Code is SIGKILLed / its laptop sleeps: nothing detaches. A's connection
        // goes away, but its tmux client stays on the remote pty (pty-host grace).
        await rigA.close();
        await sleep((STALE_S + 1) * 1000);

        const windowB = new RigWindow(rigB, new MachineState(), CTX, { staleClientSeconds: STALE_S });
        await windowB.connect();
        await sleep(SETTLE_MS);

        expect(windowB.opened.map(t => t.session)).toEqual([terminalA.session]);
        expect(await rigB.heldClientAttached(windowB.opened[0].holderPid, terminalA.session)).toBe(true);
        expect(await rigB.heldClientAttached(terminalA.holderPid, terminalA.session)).toBe(false);
    });

    it('a live client of another machine is offered, not taken, and taken once accepted', async () => {
        const windowA = new RigWindow(rigA, new MachineState(), CTX);
        await windowA.connect();
        const terminalA = await windowA.newTerminal();
        await rigB.waitUntil('A attached', () => rigB.heldClientAttached(terminalA.holderPid, terminalA.session));

        // Declined: nothing moves.
        const declined = new RigWindow(rigB, new MachineState(), CTX, { offerTakeOver: async () => false });
        await declined.connect();
        await sleep(SETTLE_MS);
        expect(declined.opened).toEqual([]);
        expect(await rigB.heldClientAttached(terminalA.holderPid, terminalA.session)).toBe(true);

        // Accepted: B takes it with -D; A's client is gone, the process inside untouched.
        const panePid = (await rigB.tmux('display-message', '-p', '-t', `=${terminalA.session}:`, '#{pane_pid}')).stdout.trim();
        const accepted = new RigWindow(rigB, new MachineState(), CTX, { offerTakeOver: async () => true });
        await accepted.connect();
        await rigB.waitUntil('B took over', async () => {
            await accepted.settled();
            return accepted.opened.length === 1
                && await rigB.heldClientAttached(accepted.opened[0].holderPid, terminalA.session);
        });
        expect(await rigB.heldClientAttached(terminalA.holderPid, terminalA.session)).toBe(false);
        expect((await rigB.tmux('display-message', '-p', '-t', `=${terminalA.session}:`, '#{pane_pid}')).stdout.trim()).toBe(panePid);
    });

    /** A's close watch on its own connection, as `persistentTerminals.ts` starts it at wiring. */
    const watchClose = (windowA: RigWindow): void => {
        void rigA.rawExec(buildCloseWatchCommand(windowA.clientId, RIG_TMUX)).catch(() => undefined);
    };
    const closedMarker = async (session: string): Promise<string> =>
        (await rigB.tmux('display-message', '-p', '-t', `=${session}:`, '#{@orst_closed}')).stdout.trim();

    // Bug A (EDH rows 03/22): a closing window cannot detach its client — VS Code kills the
    // extension host first — and the client lives on in VS Code's pty host. The connection
    // dropping is what reaches the remote, and the watch turns it into a marker.
    it('a window whose connection drops is taken over by B at once, at the default threshold', async () => {
        const windowA = new RigWindow(rigA, new MachineState(), CTX);
        await windowA.connect();
        watchClose(windowA);
        const terminalA = await windowA.newTerminal();
        await rigB.waitUntil('A attached', () => rigB.heldClientAttached(terminalA.holderPid, terminalA.session));
        await sleep(SETTLE_MS); // the watch is waiting on its channel

        await rigA.close();
        await rigB.waitUntil('A\'s sessions marked closed', async () =>
            new RegExp(`^${windowA.clientId}:\\d+$`).test(await closedMarker(terminalA.session)));
        expect(await rigB.heldClientAttached(terminalA.holderPid, terminalA.session)).toBe(true); // pty host keeps it

        const windowB = new RigWindow(rigB, new MachineState(), CTX, { offerTakeOver: async () => false });
        await windowB.connect();
        expect(windowB.opened.map(t => t.session)).toEqual([terminalA.session]);
        await rigB.waitUntil('B took over', async () =>
            await rigB.heldClientAttached(windowB.opened[0].holderPid, terminalA.session)
            && !await rigB.heldClientAttached(terminalA.holderPid, terminalA.session));
    });

    it('a marker never licenses taking a session another machine took over since', async () => {
        const windowA = new RigWindow(rigA, new MachineState(), CTX);
        await windowA.connect();
        watchClose(windowA);
        const terminalA = await windowA.newTerminal();
        await rigB.waitUntil('A attached', () => rigB.heldClientAttached(terminalA.holderPid, terminalA.session));
        const windowB = new RigWindow(rigB, new MachineState(), CTX, { offerTakeOver: async () => true });
        await windowB.connect();
        await rigB.waitUntil('B took over', async () => {
            await windowB.settled();
            return windowB.opened.length === 1 && await rigB.heldClientAttached(windowB.opened[0].holderPid, terminalA.session);
        });

        await rigA.close(); // A's watch fires now, on a session that is B's
        await sleep(SETTLE_MS);

        const windowC = new RigWindow(rigB, new MachineState(), CTX, { offerTakeOver: async () => false });
        await windowC.connect();
        expect(windowC.opened).toEqual([]);
        expect(await rigB.heldClientAttached(windowB.opened[0].holderPid, terminalA.session)).toBe(true);
    });

    // A reload drops the connection exactly like a close; the reloaded window is the same
    // client and its new watch withdraws the marker, so nobody reads its live terminals as abandoned.
    it('the same window coming back withdraws its marker', async () => {
        const machineA = new MachineState();
        const windowA = new RigWindow(rigA, machineA, CTX);
        await windowA.connect();
        watchClose(windowA);
        const terminalA = await windowA.newTerminal();
        await rigB.waitUntil('A attached', () => rigB.heldClientAttached(terminalA.holderPid, terminalA.session));
        await sleep(SETTLE_MS);
        await rigA.close();
        await rigB.waitUntil('marked', async () => (await closedMarker(terminalA.session)) !== '');

        const again = await RigSession.open(target, WORKERS.handoff);
        try {
            const reloaded = new RigWindow(again, machineA, CTX);
            void again.rawExec(buildCloseWatchCommand(reloaded.clientId, RIG_TMUX)).catch(() => undefined);
            await reloaded.connect();
            await rigB.waitUntil('marker withdrawn', async () => (await closedMarker(terminalA.session)) === 'none');
        } finally {
            await again.close();
        }
    });

    // What the staleness rule measures (recorded in slotState.ts): `client_activity` moves on
    // input through the client, not on output — a pane printing every 200 ms leaves it alone.
    // sshd notices a dead link only minutes later (a laptop that changed network). The window has
    // long been back on a new connection by then, or was closed for good. A connection that is
    // still open stands in for one that sshd has not given up on.
    describe('a watch whose connection ends after the window came back on another', () => {
        /** The watch as 1.5.1 sent it: one can still be running while the extension is updated. */
        const watch151 = (client: string): string => {
            const script = `trap '' HUP; exec >/dev/null 2>&1; cat; now=$(date +%s); `
                + `'${RIG_TMUX}' list-sessions -F '#{@orst_owner} #{session_name}' | while read -r o n; do `
                + `[ "$o" = '${client}' ] && '${RIG_TMUX}' set-option -t "=$n:" @orst_closed "${client}:$now"; done`;
            return `sh -c ${escapeShellArg(script)}`;
        };
        const watchNow = (client: string): string => buildCloseWatchCommand(client, RIG_TMUX);
        const running = async (session: string): Promise<string> =>
            (await rigB.tmux('display-message', '-p', '-t', `=${session}:`, '#{@orst_running}')).stdout.trim();
        const watchers = async (client: string): Promise<number> =>
            Number(await rigB.ok(`ps -ww -A -o args= | grep -c "^sh -c trap.* = '${client}' \\]" || true`));

        /** A window with one terminal, its first connection (`rigA`) given up but still open on the
         * remote, and the window back on `again`. */
        async function reconnected(firstWatch: (client: string) => string) {
            const machine = new MachineState();
            const before = new RigWindow(rigA, machine, CTX);
            await before.connect();
            void rigA.rawExec(firstWatch(before.clientId)).catch(() => undefined);
            const terminal = await before.newTerminal();
            await rigB.waitUntil('A attached', () => rigB.heldClientAttached(terminal.holderPid, terminal.session));
            await rigB.waitUntil('the first watch', async () => await watchers(before.clientId) === 1);

            const again = await RigSession.open(target, WORKERS.handoff);
            const ended = { value: false };
            void again.rawExec(watchNow(before.clientId)).catch(() => undefined).then(() => { ended.value = true; });
            await sleep(SETTLE_MS);
            return { client: before.clientId, terminal, again, ended };
        }

        it.each([['this version', watchNow], ['1.5.1', watch151]])('does not touch what the later close recorded (first watch of %s)', async (_version, firstWatch) => {
            const { client, terminal, again } = await reconnected(firstWatch);
            await rigB.tmux('send-keys', '-t', `=${terminal.session}:`, 'sleep 3', 'Enter');
            await rigB.waitUntil('sleep runs', async () =>
                (await rigB.tmux('display-message', '-p', '-t', `=${terminal.session}:`, '#{pane_current_command}')).stdout.trim() === 'sleep');

            await again.close(); // the user closes the window
            await rigB.waitUntil('the close marker', async () => (await closedMarker(terminal.session)).startsWith(client));
            const marker = await closedMarker(terminal.session);
            expect(await running(terminal.session)).toBe('sleep');
            await sleep(3500); // the program ends

            await rigA.close(); // sshd gives up on the first connection
            await sleep(SETTLE_MS);
            expect(await closedMarker(terminal.session)).toBe(marker);
            expect(await running(terminal.session)).toBe('sleep');
        });

        // The marker says "nobody can be typing here": a machine that read it on a live window took
        // the terminal without a question.
        it.each([['this version', watchNow], ['1.5.1', watch151]])('does not give an open window\'s terminal away (first watch of %s)', async (_version, firstWatch) => {
            const { client, terminal, again, ended } = await reconnected(firstWatch);
            try {
                await rigA.close();
                await sleep(SETTLE_MS);

                let offered = 0;
                const laptop = new RigWindow(rigB, new MachineState(), CTX, { offerTakeOver: async () => { offered++; return false; } });
                await laptop.connect();
                await sleep(SETTLE_MS);
                expect(laptop.opened, 'taken without asking').toEqual([]);
                expect(offered).toBe(1);
                expect(await rigB.heldClientAttached(terminal.holderPid, terminal.session)).toBe(true);
                expect(ended.value, 'the watch of the open window').toBe(false);
            } finally {
                await again.close();
            }
            // And the close that does come is recorded.
            await rigB.waitUntil('the close marker', async () => (await closedMarker(terminal.session)).startsWith(client));
        });

        describe('that fires while the new one starts', () => {
            const client = '0123abcd-89ef4567';
            const names = [0, 1, 2].map(slot => sessionName(CTX.hostKey, CTX.workspaceKey, slot));
            const marks = (): Promise<string[]> => Promise.all(names.map(closedMarker));
            let [old, current]: RigSession[] = [];

            beforeEach(async () => {
                for (const name of names) {
                    expect((await rigB.tmux('new-session', '-d', '-s', name, ';', 'set-option', '-t', `=${name}:`, '@orst_owner', client)).code).toBe(0);
                }
                [old, current] = [await RigSession.open(target, WORKERS.handoff), await RigSession.open(target, WORKERS.handoff)];
                void old.rawExec(watchNow(client)).catch(() => undefined);
                await rigB.waitUntil('the old watch', async () => await watchers(client) === 1);
            });

            afterEach(async () => {
                await old.close();
                await current.close();
            });

            // Stretched: this tmux pauses after every change, and the old connection ends when the
            // first of three marks is withdrawn. A watch that was not ended before sets it again.
            it('leaves no mark on a terminal that was done already', async () => {
                await rigB.ok(`printf '#!/bin/sh\n${RIG_TMUX} "$@"; [ "$1" != set-option ] || sleep 0.5\n' > ~/slow-tmux && chmod +x ~/slow-tmux`);
                for (const name of names) {
                    expect((await rigB.tmux('set-option', '-t', `=${name}:`, '@orst_closed', 'not yet')).code).toBe(0);
                }
                void current.rawExec(buildCloseWatchCommand(client, `${CTX.cwd}/slow-tmux`)).catch(() => undefined);
                await rigB.waitUntil('the first withdrawal', async () => (await marks()).includes('none'));
                expect(await marks(), 'still at it').toContain('not yet');

                await old.close();
                await sleep(SETTLE_MS + 500);

                expect(await marks()).toEqual(['none', 'none', 'none']);
            });

            it.each([0, 15, 30, 60, 100])('leaves none at full speed either, when it does so after %i ms', async delay => {
                void current.rawExec(watchNow(client)).catch(() => undefined);
                await sleep(delay);
                await old.close();
                await sleep(SETTLE_MS);
                expect(await marks()).toEqual(['none', 'none', 'none']);

                // The new one is in place: it marks every terminal when the window does close.
                await current.close();
                await rigB.waitUntil('all marked', async () => (await marks()).every(mark => mark.startsWith(client)));
            });
        });

        // In the order the window does it (`wireLayer.ts`): look, and once answered, the watch.
        it('withdraws the marks only after the look at what changed has read them', async () => {
            const client = '0123abcd-89ef4567';
            const name = sessionName(CTX.hostKey, CTX.workspaceKey, 0);
            expect((await rigB.tmux('new-session', '-d', '-s', name, ';', 'set-option', '-t', `=${name}:`, '@orst_owner', client)).code).toBe(0);
            void rigA.rawExec(watchNow(client)).catch(() => undefined);
            await rigB.waitUntil('the watch', async () => await watchers(client) === 1);
            await rigA.close();
            await rigB.waitUntil('the mark', async () => (await closedMarker(name)).startsWith(client));

            const back = await RigSession.open(target, WORKERS.handoff);
            try {
                let seen = '';
                const look = new AwayCheck({
                    remote: {
                        getSSHConnection: () => ({ exec: async command => {
                            const answer = await back.rawExec(command);
                            seen = answer.stdout;
                            return answer;
                        } }),
                        getTmuxCapability: () => ({ available: true, path: RIG_TMUX }),
                    },
                    takeLoss: () => undefined, enabled: () => true, show: async () => undefined, reveal: () => undefined, log: { trace: () => undefined },
                }).look();
                void look!.answered.then(() => back.rawExec(watchNow(client))).catch(() => undefined);

                await rigB.waitUntil('the mark is withdrawn', async () => await closedMarker(name) === 'none');
                expect(parseRunningTerminals(seen).terminals).toMatchObject([{ session: name, closedBy: { client }, programAtClose: 'bash' }]);
            } finally {
                await back.close();
            }
        });

        it('leaves the watch of another window of the same machine alone', async () => {
            const [machine] = new RigWindow(rigA, new MachineState(), CTX).clientId.split('-');
            const [one, other] = [`${machine}-00000001`, `${machine}-00000002`];
            void rigA.rawExec(watchNow(one)).catch(() => undefined);
            void rigA.rawExec(watchNow(other)).catch(() => undefined);
            await sleep(SETTLE_MS);
            expect([await watchers(one), await watchers(other)]).toEqual([1, 1]);
        });

        // The login shell runs the watch, and some stay around it: found by its text, a watch must
        // not take that shell, or itself, for an older one.
        it.each(SHELL_USERS)('ends the older one and only that with %s', async user => {
            const [first, second] = [await RigSession.open(target, user), await RigSession.open(target, user)];
            const client = `0123abcd-0000000${SHELL_USERS.indexOf(user)}`;
            const over: string[] = [];
            try {
                void first.rawExec(watchNow(client)).catch(() => undefined).then(() => over.push('first'));
                await sleep(SETTLE_MS);
                void second.rawExec(watchNow(client)).catch(() => undefined).then(() => over.push('second'));
                await sleep(SETTLE_MS);
                expect(await watchers(client)).toBe(1);
                expect(over).not.toContain('second');
            } finally {
                await first.close();
                await second.close();
            }
        });
    });

    it('client_activity moves on keystrokes, not on output', async () => {
        const name = 'code-000000000000-9';
        expect((await rigB.tmux('new-session', '-d', '-s', name, 'while :; do date; sleep 0.2; done')).code).toBe(0);
        const pty = await PtyClient.open(target, WORKERS.handoff, RIG_TMUX, ['attach-session', '-t', `=${name}`]);
        try {
            await rigB.waitUntil('client attached', async () => (await rigB.clientCount(name)) === 1);
            const activity = async (): Promise<number> =>
                parseListClients((await rigB.exec(buildListClientsCommand(RIG_TMUX))).stdout).clients.find(c => c.session === name)!.activity;
            const before = await activity();
            await sleep(2200); // output keeps flowing the whole time
            expect(await activity()).toBe(before);
            pty.write('x');
            await rigB.waitUntil('activity to move', async () => (await activity()) > before);
        } finally {
            pty.close();
        }
    });

    // The two inputs the decision trusts, read back from this tmux version.
    it('reports the owner tag and client activity this decision relies on', async () => {
        const windowA = new RigWindow(rigA, new MachineState(), CTX);
        await windowA.connect();
        const terminalA = await windowA.newTerminal();
        await rigB.waitUntil('A attached', () => rigB.heldClientAttached(terminalA.holderPid, terminalA.session));

        const sessions = parseListSessions((await rigB.exec(buildListSessions(RIG_TMUX))).stdout);
        expect(sessions.find(s => s.name === terminalA.session)?.owner).toBe(windowA.clientId);

        const { now, clients } = parseListClients((await rigB.exec(buildListClientsCommand(RIG_TMUX))).stdout);
        expect(now).toBeGreaterThan(1_700_000_000);
        const activity = clients.find(c => c.session === terminalA.session)?.activity;
        expect(activity).toBeGreaterThan(1_700_000_000);
        expect(now! - activity!).toBeLessThan(60);
    });

    // A terminal VS Code revived through its pty host carries no launch arguments; the provider
    // recognises it by its process, which is the tmux client (EDH row 11). The pid has to be the
    // one the terminal's process really has, on every tmux version the rig runs.
    it('reports each client\'s pid as the pid of the process that runs it', async () => {
        const windowA = new RigWindow(rigA, new MachineState(), CTX);
        await windowA.connect();
        const terminalA = await windowA.newTerminal();
        await rigB.waitUntil('A attached', () => rigB.heldClientAttached(terminalA.holderPid, terminalA.session));

        const { stdout, code } = await rigB.exec(buildListClientPidsCommand(RIG_TMUX));
        expect(code).toBe(0);
        const process = Number((await rigB.run(`pgrep -P ${terminalA.holderPid}`)).stdout.trim());
        expect(parseListClientPids(stdout).filter(c => c.session === terminalA.session).map(c => c.pid)).toEqual([process]);
    });

    // A window that recognises one of its tabs as a client of a session tagged for another
    // machine takes the tag, unless the session was taken over in the meantime: tag and all.
    describe('taking the owner tag for a recognised client', () => {
        const name = 'code-000000000000-0';
        const [MINE, THEIRS] = ['0123abcd-89ef4567', '99999999-88888888'];
        const owner = async (): Promise<string> =>
            (await rigB.tmux('display-message', '-p', '-t', `=${name}:`, '#{@orst_owner}')).stdout.trim();
        const attached = async (): Promise<number[]> => rigB.clientPids(name);

        /** Our client on the session, which carries the other machine's tag. */
        async function recognise(): Promise<number> {
            await rigB.spawnHeldClient(RIG_TMUX, ['new-session', '-A', '-s', name]);
            await rigB.waitUntil('our client', async () => (await attached()).length === 1);
            expect((await rigB.tmux('set-option', '-t', `=${name}:`, '@orst_owner', THEIRS)).code).toBe(0);
            return (await attached())[0];
        }

        /** tmux, except that before its first `command` another machine takes the session over
         * with `-D`, tag and all. The tag it writes is the one that is there already. */
        async function takenOverBefore(command: string): Promise<string> {
            const path = await rigB.ok('mkdir -p "$HOME/bin" && printf %s "$HOME/bin/racing-tmux"');
            await rigB.ok([
                `rm -f ${path}.done; cat > ${path} <<'SCRIPT'`,
                '#!/bin/sh',
                `if [ "$1" = ${command} ] && [ ! -e ${path}.done ]; then`,
                `  touch ${path}.done; mkfifo ${path}.$$; sleep 600 > ${path}.$$ 2>/dev/null </dev/null &`,
                `  TERM=xterm setsid script -qfc '${RIG_TMUX} attach-session -d -t =${name}' /dev/null < ${path}.$$ >/dev/null 2>&1 &`,
                `  n=0; while ${RIG_TMUX} list-clients -t =${name} -F '#{client_pid}' | grep -qx "$(cat ${path}.pid)"; do sleep 0.02; n=$((n+1)); [ $n -lt 200 ] || exit 9; done`,
                'fi',
                `exec ${RIG_TMUX} "$@"`,
                'SCRIPT',
                `chmod +x ${path}`,
            ].join('\n'));
            return path;
        }

        it('writes it when nothing happened in between', async () => {
            const pid = await recognise();

            expect((await rigB.exec(buildSetOwnerCommand(name, MINE, pid, RIG_TMUX))).code).toBe(0);

            expect(await owner()).toBe(MINE);
        });

        it('writes nothing for a client that is not on the session, or a session that is gone', async () => {
            const pid = await recognise();
            // A bystander on another session, whose tag and time must not stand in for ours.
            expect((await rigB.tmux('new-session', '-d', '-s', 'main')).code).toBe(0);

            await rigB.exec(buildSetOwnerCommand(name, MINE, pid + 1, RIG_TMUX));
            expect(await owner()).toBe(THEIRS);
            expect((await rigB.exec(buildSetOwnerCommand('code-000000000000-7', MINE, pid, RIG_TMUX))).code).not.toBe(0);
            expect(await owner()).toBe(THEIRS);
            expect((await rigB.tmux('show-options', '-t', '=main:')).stdout).not.toContain(MINE);
        });

        // Right after our client attached, so that all of it can fall into one second, which is
        // as fine as tmux's clock for the last attach goes.
        it.each(['list-clients', 'if-shell'])('writes nothing when the machine the tag names takes the session over just before %s', async command => {
            const tmux = await takenOverBefore(command);
            await sleep(1000 - Date.now() % 1000);
            const pid = await recognise();
            await rigB.ok(`echo ${pid} > ${tmux}.pid`);

            await rigB.exec(buildSetOwnerCommand(name, MINE, pid, tmux));

            expect(await rigB.ok(`ls ${tmux}.done`)).toBe(`${tmux}.done`); // the take-over did happen
            expect(await attached()).not.toContain(pid);
            expect(await owner()).toBe(THEIRS);
        });
    });
});
