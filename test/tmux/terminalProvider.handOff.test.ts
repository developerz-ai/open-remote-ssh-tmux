import { describe, expect, it, vi } from 'vitest';
import { SLOT_MAPPING_STATE_KEY } from '../../src/tmux/terminalProvider';
import { buildClearClosedCommand } from '../../src/tmux/tmuxSession';
import {
    deferred, type ExecResult, fakeExec, FakeRemote, fakeState, flush, type LaunchOptions, makeProvider, ME, name, optionsOf, OTHER,
    owned, row, targetSession, terminalOn, USER_CLOSE, useVirtualTime, wait, windowOn,
} from './providerHarness';

// One workspace, several machines: ownership, staleness, offers and take-overs. The rest of the
// provider's contract is in the sibling `terminalProvider.*.test.ts` files.

useVirtualTime();

describe('hand-off across machines (PC -> laptop -> PC)', () => {
    // The scenario this fork exists for, end to end: start two things on the PC, move to the
    // laptop and start two more, close the laptop, stop the PC, come back to the PC — all
    // four should still be there. The PC restores the two it owns (they are in ITS
    // client-local mapping) and *adopts* the two the laptop left behind (unmapped here, but
    // unheld on the remote, and in this workspace's namespace).

    it('lands a second machine on fresh slots instead of stealing the first machine\'s', async () => {
        // Laptop connecting while the PC holds slots 0 and 1: no mapping of its own, and both
        // remote sessions attached. Re-attaching either would mirror keystrokes into the PC.
        const exec = fakeExec({ list: [row(name(0), true), row(name(1), true)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ exec, opened, reviveGraceMs: 0 });

        await provider.initialize();
        const first = await provider.provideTerminalProfile();
        const second = await provider.provideTerminalProfile();

        expect(opened).toEqual([]); // nothing adopted — both are held
        expect([targetSession(optionsOf(first)), targetSession(optionsOf(second))])
            .toEqual([name(2), name(3)]);
    });

    it('restores its own two and adopts the other machine\'s two on return', async () => {
        // Back at the PC: it maps 0 and 1; the laptop's 2 and 3 are detached on the remote.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const exec = fakeExec({
            list: [row(name(0), false), row(name(1), false), row(name(2), false), row(name(3), false)],
            existing: [name(0), name(1), name(2), name(3)],
        });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 0 });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0), name(1), name(2), name(3)]);
        expect(provider.mappedSlots()).toEqual([0, 1, 2, 3]);
    });

    // Closing a laptop LID does not close its window: the remote pty (and the tmux client
    // inside it) survives for VSCODE_RECONNECTION_GRACE_TIME, 3h by default, so those
    // sessions still read as attached. While their clients are live (typed into within the
    // staleness threshold) they are not taken — only offered; see the ownership suite below
    // for the idle case.
    it('leaves the other machine\'s sessions alone while its clients are still attached', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const exec = fakeExec({
            list: [row(name(0), false), row(name(1), false), row(name(2), true), row(name(3), true)],
            existing: [name(0), name(1)],
        });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 0 });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0), name(1)]);
        expect(provider.mappedSlots()).toEqual([0, 1]);
    });

    it('adopts them on a later connect, once those clients are gone', async () => {
        // Same machine, same state, one connect later: the laptop's grace has expired.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const exec = fakeExec({
            list: [row(name(0), false), row(name(1), false), row(name(2), false), row(name(3), false)],
            existing: [name(0), name(1), name(2), name(3)],
        });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 0 });

        await provider.initialize();

        expect(opened.map(targetSession)).toContain(name(2));
        expect(opened.map(targetSession)).toContain(name(3));
    });
});

describe('hand-off ownership (03: owner tag, staleness, offer)', () => {
    const NOW = 1_800_000_000;
    /** `list-clients` output: the remote clock, then one `<session> <activity>` per client. */
    const clients = (...rows: Array<[string, number]>): string =>
        [`__now ${NOW}`, ...rows.map(([session, activity]) => `${session} ${activity}`)].join('\n');
    const anyTakeOver = (exec: ReturnType<typeof fakeExec>, opened: LaunchOptions[]): boolean =>
        opened.some(o => (o.shellArgs ?? []).includes('-D'))
        || exec.mock.calls.some(([command]) => command.includes('detach-client'));

    // THE REGRESSION. PC mapped slot 0; the laptop adopted it and is typing in it. PC's
    // reconnect used to read "mapped + attached" as its own stale pty and evict the laptop.
    it('never evicts a live client of another machine from a session we once mapped', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [owned(name(0), true, OTHER)], existing: [name(0)], clients: clients([name(0), NOW - 5]) });
        const opened: LaunchOptions[] = [];
        const offerTakeOver = vi.fn(async () => false);
        const { provider } = makeProvider({ state, exec, opened, offerTakeOver });

        await provider.initialize();
        await flush();

        expect(opened).toEqual([]);
        expect(anyTakeOver(exec, opened)).toBe(false);
        expect(offerTakeOver).toHaveBeenCalledTimes(1);
        // Mapping hygiene: the session is the laptop's now.
        expect(provider.mappedSlots()).toEqual([]);
        expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({});
    });

    it('takes the session over with -D once the user accepts the offer', async () => {
        const exec = fakeExec({ list: [owned(name(0), true, OTHER)], existing: [name(0)], clients: clients([name(0), NOW - 5]) });
        const opened: LaunchOptions[] = [];
        const { provider, log } = makeProvider({ exec, opened, offerTakeOver: async () => true });

        await provider.initialize();
        await flush();

        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(opened[0].shellArgs).toContain('-D');
        expect(provider.mappedSlots()).toEqual([0]);
        expect(log.info.mock.calls.map(c => String(c[0])).some(line => /took over 1 session/.test(line))).toBe(true);
    });

    it('re-reads the remote after the answer: a session that went away is not recreated', async () => {
        let lists = 0;
        const exec = vi.fn(async (command: string): Promise<ExecResult> => {
            if (command.includes('list-sessions')) {
                lists++;
                return { stdout: lists === 1 ? owned(name(0), true, OTHER) : '', stderr: '', code: 0 };
            }
            if (command.includes('list-clients')) {
                return { stdout: clients([name(0), NOW - 5]), stderr: '', code: 0 };
            }
            return { stdout: '', stderr: '', code: 0 };
        });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ exec, opened, offerTakeOver: async () => true });

        await provider.initialize();
        await flush();

        expect(opened).toEqual([]);
    });

    it('does not ask again on a reconnect after the user said not now', async () => {
        const exec = fakeExec({ list: [owned(name(0), true, OTHER)], existing: [name(0)], clients: clients([name(0), NOW - 5]) });
        const offerTakeOver = vi.fn(async () => false);
        const { provider } = makeProvider({ exec, offerTakeOver });

        await provider.initialize();
        await provider.initialize({ awaitRevive: false });
        await flush();

        expect(offerTakeOver).toHaveBeenCalledTimes(1);
    });

    it('takes a question that cannot be shown for a no', async () => {
        const exec = fakeExec({ list: [owned(name(0), true, OTHER)], existing: [name(0)], clients: clients([name(0), NOW - 5]) });
        const opened: LaunchOptions[] = [];
        const { provider, log } = makeProvider({ exec, opened, offerTakeOver: async () => { throw new Error('no window'); } });

        await provider.initialize();
        await flush();

        expect(opened).toEqual([]);
        expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('take-over offer failed: no window'));
    });

    // A SIGKILLed VS Code / a sleeping laptop leaves its client attached for 3h. Once it has
    // been idle past the threshold, `auto` hands the session over with no question asked.
    it('takes over an idle foreign client silently under auto', async () => {
        const exec = fakeExec({ list: [owned(name(0), true, OTHER)], clients: clients([name(0), NOW - 500]) });
        const opened: LaunchOptions[] = [];
        const offerTakeOver = vi.fn(async () => true);
        const { provider } = makeProvider({ exec, opened, offerTakeOver });

        await provider.initialize();
        await flush();

        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(opened[0].shellArgs).toContain('-D');
        expect(offerTakeOver).not.toHaveBeenCalled();
        expect(provider.mappedSlots()).toEqual([0]);
    });

    it('honours the injected staleness threshold', async () => {
        const exec = fakeExec({ list: [owned(name(0), true, OTHER)], clients: clients([name(0), NOW - 5]) });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ exec, opened, staleClientSeconds: 3 });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('treats an untagged (pre-upgrade) session held by an idle client as handed off', async () => {
        const exec = fakeExec({ list: [row(name(0), true)], clients: clients([name(0), NOW - 500]) });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ exec, opened });

        await provider.initialize();

        expect(opened[0].shellArgs).toContain('-D');
    });

    it('only offers an idle foreign client under ask', async () => {
        const exec = fakeExec({ list: [owned(name(0), true, OTHER)], clients: clients([name(0), NOW - 500]) });
        const opened: LaunchOptions[] = [];
        const offerTakeOver = vi.fn(async () => false);
        const { provider } = makeProvider({ exec, opened, offerTakeOver, handOff: 'ask' });

        await provider.initialize();
        await flush();

        expect(opened).toEqual([]);
        expect(offerTakeOver).toHaveBeenCalledTimes(1);
    });

    it('neither takes nor offers under never', async () => {
        const exec = fakeExec({ list: [owned(name(0), true, OTHER)], clients: clients([name(0), NOW - 500]) });
        const opened: LaunchOptions[] = [];
        const offerTakeOver = vi.fn(async () => true);
        const { provider } = makeProvider({ exec, opened, offerTakeOver, handOff: 'never' });

        await provider.initialize();
        await flush();

        expect(opened).toEqual([]);
        expect(offerTakeOver).not.toHaveBeenCalled();
    });

    it.each([
        ['list-clients rejects', (): Promise<ExecResult> => Promise.reject(new Error('channel'))],
        ['list-clients exits non-zero', async (): Promise<ExecResult> => ({ stdout: '', stderr: 'boom', code: 1 })],
        ['no remote clock', async (): Promise<ExecResult> => ({ stdout: `${name(0)} 1`, stderr: '', code: 0 })],
    ])('reads every client as live when the evidence is missing (%s)', async (_label, answer) => {
        const exec = vi.fn(async (command: string): Promise<ExecResult> => {
            if (command.includes('list-sessions')) {
                return { stdout: owned(name(0), true, OTHER), stderr: '', code: 0 };
            }
            if (command.includes('list-clients')) {
                return answer();
            }
            return { stdout: '', stderr: '', code: 0 };
        });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ exec, opened });

        await provider.initialize();

        expect(opened).toEqual([]);
    });

    it('skips the list-clients round-trip when no session is held by someone else', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [owned(name(0), true, ME), row(name(1), false)], existing: [name(0)] });
        const { provider } = makeProvider({ state, exec });

        await provider.initialize();

        expect(exec.mock.calls.some(([command]) => command.includes('list-clients'))).toBe(false);
    });

    it('reclaims a session tagged with our id even when the mapping lost it', async () => {
        const exec = fakeExec({ list: [owned(name(0), true, ME)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ exec, opened });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(opened[0].shellArgs).toContain('-D');
        expect(provider.mappedSlots()).toEqual([0]);
    });

    it('tags every attach with this window\'s client id', async () => {
        const { provider } = makeProvider();
        const args = optionsOf(await provider.provideTerminalProfile()).shellArgs ?? [];
        expect(args[args.indexOf('@orst_owner') + 1]).toBe(ME);
    });

    describe('the evicted side (another machine took our session)', () => {
        /** Open slot 0, then close it for `reason` while the remote reports `after`. */
        async function evict(reason: number, after: string) {
            let closed = false;
            const exec = vi.fn(async (command: string): Promise<ExecResult> => {
                if (command.includes('list-sessions')) {
                    return { stdout: closed ? after : '', stderr: '', code: 0 };
                }
                return { stdout: '', stderr: '', code: 0 };
            });
            const opened: LaunchOptions[] = [];
            const made = makeProvider({ exec, opened });
            const profile = await made.provider.provideTerminalProfile();
            const term = { creationOptions: optionsOf(profile), exitStatus: { code: 0, reason } } as unknown as import('vscode').Terminal;
            made.provider.handleTerminalOpened(term);
            closed = true;
            made.provider.handleTerminalClosed(term);
            await flush();
            await flush();
            return { ...made, exec, opened };
        }

        // `-D` from the other machine detaches our client, which exits 0: VS Code reports a
        // process exit. Killing would destroy the other machine's work; re-attaching would
        // evict it right back (ping-pong).
        it('keeps the session, forgets the slot, does not re-attach, logs one info line', async () => {
            const { exec, opened, provider, log } = await evict(2, owned(name(0), true, OTHER));

            expect(exec.mock.calls.some(([command]) => command.includes('kill-session'))).toBe(false);
            expect(opened).toEqual([]);
            expect(provider.mappedSlots()).toEqual([]);
            const lines = log.info.mock.calls.map(c => String(c[0])).filter(line => /another machine/.test(line));
            expect(lines).toHaveLength(1);
        });

        // 05 (g): the session is gone, so the mapping goes too — keeping it only cost the
        // next reconcile a has-session round-trip to find that out.
        it('forgets the slot quietly when the shell simply exited (session gone)', async () => {
            const { provider, log } = await evict(2, '');

            expect(provider.mappedSlots()).toEqual([]);
            expect(log.info).not.toHaveBeenCalled();
        });

        it('does not probe on a window shutdown', async () => {
            const { exec, provider } = await evict(1, owned(name(0), true, OTHER));

            expect(exec.mock.calls.filter(([command]) => command.includes('list-sessions'))).toEqual([]);
            expect(provider.mappedSlots()).toEqual([0]);
        });
    });

    // Bug A. A window that closes cannot detach its tmux clients (VS Code kills the
    // extension host within milliseconds); what reaches the remote instead is its connection
    // dropping, on which the close watch marks the sessions it owned (`buildCloseWatchCommand`).
    describe('a window that went away (close marker)', () => {
        const closedBy = (client: string, at: number): string => ` c:${client}:${at}`;

        it('takes the session over at once, without asking, when its owner\'s window closed', async () => {
            // Typed 5 s ago — live by the idle rule — but the window it typed into is gone.
            const exec = fakeExec({ list: [owned(name(0), true, OTHER) + closedBy(OTHER, NOW - 2)], clients: clients([name(0), NOW - 5]) });
            const opened: LaunchOptions[] = [];
            const offerTakeOver = vi.fn(async () => true);
            const { provider } = makeProvider({ exec, opened, offerTakeOver });

            await provider.initialize();
            await flush();

            expect(opened.map(targetSession)).toEqual([name(0)]);
            expect(opened[0].shellArgs).toContain('-D');
            expect(offerTakeOver).not.toHaveBeenCalled();
        });

        // The marker is about the window that left it. Once another machine has taken the
        // session over, the client on it is that machine's, and live.
        it('ignores a marker left by a previous owner', async () => {
            const THIRD = '0badc0de-12345678';
            const exec = fakeExec({ list: [owned(name(0), true, OTHER) + closedBy(THIRD, NOW - 2)], clients: clients([name(0), NOW - 5]) });
            const opened: LaunchOptions[] = [];
            const offerTakeOver = vi.fn(async () => false);
            const { provider } = makeProvider({ exec, opened, offerTakeOver });

            await provider.initialize();
            await flush();

            expect(opened).toEqual([]);
            expect(offerTakeOver).toHaveBeenCalledTimes(1);
        });

        // Input after the close means the owner came back (a reload): never take it.
        it('ignores a marker the owner has typed past', async () => {
            const exec = fakeExec({ list: [owned(name(0), true, OTHER) + closedBy(OTHER, NOW - 10)], clients: clients([name(0), NOW - 5]) });
            const opened: LaunchOptions[] = [];
            const { provider } = makeProvider({ exec, opened, offerTakeOver: async () => false });

            await provider.initialize();
            await flush();

            expect(opened).toEqual([]);
        });

        // A reload drops the connection too, so the watch marks this window's own sessions
        // on the way out. The reloaded window is the same client: the marker is withdrawn on
        // its first reconcile, so no other machine reads a live window as gone.
        it('withdraws its own markers on reconcile, in one round-trip', async () => {
            const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
            const exec = fakeExec({
                list: [owned(name(0), true, ME) + closedBy(ME, NOW - 2), owned(name(1), false, ME) + closedBy(ME, NOW - 2), owned(name(2), true, OTHER) + closedBy(OTHER, NOW)],
                existing: [name(0), name(1)],
                clients: clients([name(2), NOW - 5]),
            });
            const { provider } = makeProvider({ state, exec, offerTakeOver: async () => false });

            await provider.initialize();
            await flush();

            const clears = exec.mock.calls.map(([command]) => command).filter(command => command.includes('set-option'));
            expect(clears).toEqual([buildClearClosedCommand([name(0), name(1)])]);
        });

        it('makes no extra round-trip when no marker names it', async () => {
            const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
            const exec = fakeExec({ list: [owned(name(0), true, ME)], existing: [name(0)] });
            const { provider } = makeProvider({ state, exec });

            await provider.initialize();

            expect(exec.mock.calls.some(([command]) => command.includes('set-option'))).toBe(false);
        });

        // Nothing is sent at close time any more: the window's own requests cannot outrun
        // VS Code killing the extension host, so a close is the watch's business alone.
        it('sends nothing to the remote when its terminals close for a window shutdown', async () => {
            const exec = fakeExec();
            const { provider } = makeProvider({ exec });
            const profile = await provider.provideTerminalProfile();
            const term = { creationOptions: optionsOf(profile), exitStatus: { code: undefined, reason: 1 } } as unknown as import('vscode').Terminal;
            provider.handleTerminalOpened(term);
            const before = exec.mock.calls.length;

            provider.handleTerminalClosed(term);
            await flush();

            expect(exec.mock.calls.length).toBe(before);
        });
    });

    // Bug C. One vscode-server serves both machines, and it keeps each workspace's terminal
    // layout. The machine that went away left its terminal in that layout with its pty still
    // running; the window that takes over relaunches it — and with our profile as the default,
    // VS Code relaunches it by asking this provider for a profile (EDH row 23: "new slot 1"
    // 1.7 s after the take-over, no key pressed). That request IS the taken-over terminal.
    describe('a take-over waits for VS Code to relaunch the other machine\'s terminal', () => {
        it('hands the relaunch the taken-over session instead of minting a new one', async () => {
            const exec = fakeExec({ list: [owned(name(0), true, OTHER)], clients: clients([name(0), NOW - 500]) });
            const opened: LaunchOptions[] = [];
            const { provider } = makeProvider({ exec, opened, reviveGraceMs: 20, reviveDeadlineMs: 2000, reviveQuietMs: 20 });

            const init = provider.initialize();
            await new Promise(res => setTimeout(res, 60)); // the relaunch lands after the grace
            const relaunched = optionsOf(await provider.provideTerminalProfile());
            await init;

            expect(targetSession(relaunched)).toBe(name(0));
            expect(relaunched.shellArgs).toContain('-D');
            expect(opened).toEqual([]);
        });

        it('still opens it itself when no relaunch comes', async () => {
            const exec = fakeExec({ list: [owned(name(0), true, OTHER)], clients: clients([name(0), NOW - 500]) });
            const opened: LaunchOptions[] = [];
            const { provider } = makeProvider({ exec, opened, reviveGraceMs: 5, reviveDeadlineMs: 40 });

            await provider.initialize();

            expect(opened.map(targetSession)).toEqual([name(0)]);
            expect(opened[0].shellArgs).toContain('-D');
        });
    });
});

describe('a take-over question answered late', () => {
    it('does not bring back a tab the user has closed since', async () => {
        const remote = new FakeRemote();
        const session = remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        const first = deferred<boolean>();
        const answers = [first.promise, Promise.resolve(true)];
        const { provider, opened, show, close } = windowOn(remote, [], { offerTakeOver: () => answers.shift()! });
        await provider.initialize({ awaitRevive: false }); // asks, and nobody answers
        await wait(20_000);
        await provider.goTo(name(0)); // the user picks it instead, and agrees there
        Object.assign(session, { owner: ME, clients: [remote.now] });
        close(show(terminalOn(name(0))), USER_CLOSE, 5000);
        await wait(1000);

        first.resolve(true); // the notification that was still up
        await wait(20_000);

        expect(opened).toHaveLength(1);
        expect(remote.killed).toEqual([name(0)]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('does not join a terminal another window is only just opening under that number', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        const answer = deferred<boolean>();
        const { provider, opened } = windowOn(remote, [], { offerTakeOver: () => answer.promise });
        await provider.initialize({ awaitRevive: false });
        remote.sessions.delete(name(0));
        remote.add(name(0), { owner: OTHER, created: remote.now });

        answer.resolve(true);
        await wait(1000);

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });
});
