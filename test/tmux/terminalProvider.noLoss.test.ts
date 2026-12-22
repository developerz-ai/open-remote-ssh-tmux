import { describe, expect, it, vi } from 'vitest';
import { DeadlineError } from '../../src/common/deadline';
import { CLOSED_TABS_STATE_KEY } from '../../src/tmux/slotMapping';
import { SLOT_MAPPING_STATE_KEY } from '../../src/tmux/terminalProvider';
import { sessionName } from '../../src/tmux/tmuxSession';
import {
    closedBy, CWD, type ExecResult, FakeRemote, fakeState, flush, HOST, ME, name, optionsOf, OTHER, PROCESS_EXIT, targetSession, terminalOn,
    USER_CLOSE, useVirtualTime, wait, windowOn, WS,
} from './providerHarness';

// The rule above all others: no session is ended that no user closed. The only two grounds for
// ending one are a tab the user closed, and tmux's own word that nobody was ever attached to a
// session this window created. A question that got no answer is neither.

useVirtualTime();

/** Longer than anything that follows a close. */
const SETTLED_MS = 20_000;

const refuse = (): never => { throw new Error('(SSH) Channel open failure: open failed'); };
const hang = (): never => { throw new DeadlineError('tmux command', 8000); };
const isClaim = (command: string): boolean => command.includes('\'new-session\' \'-d\'');

/** A terminal VS Code brought back by its process: no launch arguments. */
const byProcess = (pid: number): import('vscode').Terminal => ({
    creationOptions: {}, processId: Promise.resolve(pid), exitStatus: undefined, dispose: vi.fn(), show: vi.fn(),
}) as unknown as import('vscode').Terminal;

describe('a remote that does not answer costs no session', () => {
    it('keeps every running session over a reload whose first second is refused', async () => {
        const remote = new FakeRemote();
        [0, 1, 2].forEach(slot => remote.add(name(slot), { owner: ME }));
        const { provider, opened } = windowOn(remote, [0, 1, 2]);
        remote.intercept = refuse;
        void provider.initialize();
        const revived = await Promise.all([0, 1, 2].map(() => provider.provideTerminalProfile())); // VS Code's own revive
        remote.intercept = () => undefined;
        await provider.initialize({ awaitRevive: false }); // the link is back
        await wait(200_000);

        expect(revived.map(optionsOf)).toEqual([{}, {}, {}]); // three plain shells, for now
        expect(remote.killed).toEqual([]);
        expect(opened.map(targetSession)).toEqual([name(0), name(1), name(2)]);
        expect(provider.mappedSlots()).toEqual([0, 1, 2]);
    });

    it.each([
        ['hangs', hang, 5500], // past the time in which a new terminal does not even ask
        ['refuses', refuse, 500],
    ])('keeps the session of a window whose remote %s, and whose user then opens a terminal', async (_what, fail, pause) => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, opened } = windowOn(remote, [0]);
        remote.intercept = fail;
        void provider.initialize();
        await provider.initialized;
        await wait(pause);
        expect(optionsOf(await provider.provideTerminalProfile())).toEqual({});
        remote.intercept = () => undefined;
        await wait(200_000);

        expect(remote.killed).toEqual([]);
        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('never claims a slot this window has a session on record for', async () => {
        const remote = new FakeRemote();
        const { provider } = windowOn(remote, [0, 2]);
        remote.intercept = refuse;
        void provider.initialize();
        await provider.provideTerminalProfile();

        expect(remote.commands.filter(isClaim).map(command => /'-s' '([^']*)'/.exec(command)?.[1])).toEqual([name(1)]);
    });

    it('keeps the session when the layer is switched off while a claim is out', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider } = windowOn(remote, [0]);
        remote.intercept = refuse;
        void provider.initialize();
        await provider.initialized;
        remote.intercept = async command => {
            if (isClaim(command)) {
                await wait(100);
                refuse();
            }
        };
        const pending = provider.provideTerminalProfile();
        await wait(50);
        provider.dispose();
        await pending;
        await wait(200_000);

        expect(remote.killed).toEqual([]);
    });

    it('does not end, or show as new, a session that was there before an unanswered claim', async () => {
        const remote = new FakeRemote();
        const { provider } = windowOn(remote);
        await provider.initialize({ awaitRevive: false });
        // This window's from long ago, and in no record it still has.
        remote.intercept = command => {
            if (isClaim(command) && command.includes(name(0))) {
                remote.add(name(0), { owner: ME, lastAttached: remote.now - 3000 });
                refuse();
            }
        };
        const profile = optionsOf(await provider.provideTerminalProfile());
        await wait(200_000);

        expect(targetSession(profile)).toBe(name(1));
        expect(remote.killed).toEqual([]);
    });

    it('does not share a session another window created while the claim\'s answer was lost', async () => {
        const remote = new FakeRemote();
        const { provider } = windowOn(remote);
        await provider.initialize({ awaitRevive: false });
        remote.intercept = command => {
            if (isClaim(command) && command.includes(name(0))) {
                remote.add(name(0), { owner: OTHER, created: remote.now });
                refuse();
            }
        };

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
    });

    it('uses the session its claim did create when only the answer was lost', async () => {
        const remote = new FakeRemote();
        const { provider } = windowOn(remote);
        remote.intercept = command => {
            if (isClaim(command) && !remote.sessions.has(name(0))) {
                remote.add(name(0), { owner: ME, created: remote.now });
                refuse();
            }
        };

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });
});

describe('a kill nobody answers', () => {
    it.each([
        ['is refused', refuse],
        ['misses its deadline', async (): Promise<void> => { await wait(8000); hang(); }],
    ])('is sent a bounded number of times when it %s and lists are answered', async (_what, fail) => {
        const remote = new FakeRemote();
        const { newTerminal, close } = windowOn(remote);
        const terminal = await newTerminal();
        remote.intercept = command => command.includes('kill-session') ? fail() : undefined;
        close(terminal, USER_CLOSE);
        await wait(3_600_000);

        expect(remote.sent('kill-session').length).toBeLessThanOrEqual(5);
        expect(remote.commands.length).toBeLessThan(20);
    });

    it('is sent again when the link comes back, however long that took', async () => {
        const remote = new FakeRemote();
        const { provider, opened, newTerminal, close } = windowOn(remote);
        const terminal = await newTerminal();
        remote.intercept = refuse;
        close(terminal, USER_CLOSE);
        await wait(3_600_000);
        remote.intercept = () => undefined;
        await provider.initialize({ awaitRevive: false });
        await wait(1000);

        expect(remote.killed).toEqual([name(0)]);
        expect(opened).toEqual([]);
    });
});

describe('a note about a closed tab, saved for the next window', () => {
    const CREATED = 1_700_000_000;

    /** The next window, finding `note` about slot 0 and the session there. */
    async function nextWindow(note: unknown, session: { created: number; owner?: string }, mapped: Record<string, string> = {}) {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME, lastAttached: remote.now - 10, ...session });
        const state = fakeState({ [CLOSED_TABS_STATE_KEY]: { 0: note }, [SLOT_MAPPING_STATE_KEY]: mapped });
        const window = windowOn(remote, [], { state });
        await window.provider.initialize();
        await wait(200_000);
        return { remote, ...window };
    }

    it('ends the very session the user closed', async () => {
        const { remote, opened } = await nextWindow({ state: 'closed', created: CREATED }, { created: CREATED });

        expect(remote.killed).toEqual([name(0)]);
        expect(opened).toEqual([]);
    });

    it.each([
        ['a newer session in the same slot', { state: 'closed', created: CREATED }, { created: CREATED + 1 }, {}],
        ['a session of unknown age', { state: 'closed' }, { created: CREATED }, {}],
        // 1.5.1 ran in between: it knows no such note, brought the tab back and recorded it.
        ['a session an older version has brought back since', { state: 'closed', created: CREATED }, { created: CREATED }, { 0: name(0) }],
        ['a newer session where a moved tab was', { state: 'moved', created: CREATED }, { created: CREATED + 1 }, {}],
        ['anything, when the note is not understood', 'closed', { created: CREATED }, {}],
    ])('never ends %s, and shows it', async (_what, note, session, mapped) => {
        const { remote, opened, state } = await nextWindow(note, session, mapped);

        expect(remote.killed).toEqual([]);
        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(state.keys()).not.toContain(CLOSED_TABS_STATE_KEY);
    });

    it('leaves alone a session another machine has taken over', async () => {
        const { remote } = await nextWindow({ state: 'closed', created: CREATED }, { created: CREATED, owner: OTHER });

        expect(remote.killed).toEqual([]);
    });
});

describe('a tab the user closed is ended even so', () => {
    it('when the window reloads 200 ms later over a slow link', async () => {
        const remote = new FakeRemote();
        let gone = false;
        const never = (): Promise<never> => new Promise(() => undefined);
        /** 150 ms each way, until the window's connection is gone. */
        const rawExec = async (command: string): Promise<ExecResult & { code: number }> => {
            await (gone ? never() : wait(150));
            const result = await remote.exec(command);
            await (gone ? never() : wait(150));
            return result;
        };
        const { newTerminal, close } = windowOn(remote, [], { rawExec });
        close(await newTerminal(), USER_CLOSE);
        await wait(200);
        gone = true;
        await wait(1000);

        const next = windowOn(remote); // not even its notes were saved
        await next.provider.initialize();

        expect(remote.killed).toEqual([name(0)]);
        expect(next.opened).toEqual([]);
    });

    it('when nothing has recorded the tab yet, as its arguments say what it showed', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME, clients: [remote.now] });
        const { provider, opened } = windowOn(remote, [0]); // persistent terminals were just switched on
        const terminal = terminalOn(name(0));

        provider.handleTerminalClosed(closedBy(terminal, USER_CLOSE));
        remote.detach(name(0));
        await provider.initialize({ awaitRevive: false });
        await wait(1000);

        expect(remote.killed).toEqual([name(0)]);
        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('but not by closing a second tab that names the session of the one still open', async () => {
        const remote = new FakeRemote();
        const { provider, newTerminal } = windowOn(remote);
        await newTerminal();

        provider.handleTerminalClosed(closedBy(terminalOn(name(0)), USER_CLOSE));
        remote.detach(name(0));
        await wait(SETTLED_MS);

        expect(remote.killed).toEqual([]);
        expect(provider.mappedSlots()).toEqual([0]);
    });

    it('when its process came from another machine\'s window and carried that owner tag', async () => {
        // The PC's window closed; VS Code's server kept its terminal and gives it to the laptop.
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now - 5], closed: `${OTHER}:${remote.now}` });
        remote.pids.set(4242, name(0));
        const { provider, opened, show, close } = windowOn(remote);
        const terminal = show(byProcess(4242));
        await provider.initialize();
        await wait(1000);
        expect(remote.sessions.get(name(0))!.owner).toBe(ME); // the PC, back, must not reclaim it

        close(terminal, USER_CLOSE);
        remote.detach(name(0));
        await wait(1000);
        await provider.initialize({ awaitRevive: false });

        expect(remote.killed).toEqual([name(0)]);
        expect(opened).toEqual([]);
    });
});

describe('a tab that still names its session as 1.5.1 did', () => {
    it('is recognised in every later window, not only the first, and is not evicted', async () => {
        const legacy = { hostKey: 'alias', workspaceKey: WS };
        const old = sessionName(legacy.hostKey, WS, 0);
        const remote = new FakeRemote();
        remote.add(old, { owner: ME, clients: [remote.now] });
        remote.pids.set(7, old);
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { 0: old } });
        for (let windows = 1; windows <= 3; windows++) {
            const { provider, opened, show } = windowOn(remote, [], {
                state, ctx: { hostKey: HOST, workspaceKey: WS, cwd: CWD, legacy: [legacy] },
            });
            show(Object.assign(terminalOn(old), { processId: Promise.resolve(7) })); // same process, same arguments
            await provider.initialize();
            await wait(20_000);

            expect(opened).toEqual([]);
            expect([...remote.sessions.keys()]).toEqual([name(0)]);
            expect(provider.mappedSlots()).toEqual([0]);
            provider.dispose();
        }
    });
});

describe('a tab whose process dies while a reconnect reads the remote', () => {
    it('is attached again', async () => {
        const remote = new FakeRemote();
        const { provider, newTerminal, close, opened } = windowOn(remote);
        const terminal = await newTerminal();
        remote.intercept = async command => { if (command.includes('list-sessions')) { await wait(100); } };
        const pass = provider.initialize({ awaitRevive: false });
        await wait(50);
        remote.detach(name(0));
        close(terminal, PROCESS_EXIT);
        await pass;
        await wait(5000);

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('is not re-created when its session ended with it', async () => {
        const remote = new FakeRemote();
        const { provider, newTerminal, close, opened } = windowOn(remote);
        const terminal = await newTerminal();
        remote.intercept = async command => { if (command.includes('list-sessions')) { await wait(100); } };
        const pass = provider.initialize({ awaitRevive: false });
        await wait(50);
        remote.sessions.delete(name(0)); // the user typed `exit`
        close(terminal, PROCESS_EXIT);
        await pass;
        await wait(5000);

        expect(opened).toEqual([]);
        await flush();
        expect(provider.mappedSlots()).toEqual([]);
    });
});

describe('a tab whose process could not be asked about', () => {
    it('is recognised once the remote answers, without waiting for a reconnect', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        remote.pids.set(4242, name(0));
        const { provider, show } = windowOn(remote);
        remote.intercept = refuse;
        show(byProcess(4242));
        await wait(4000);
        expect(provider.mappedSlots()).toEqual([]);
        remote.intercept = () => undefined;
        await wait(10_000);

        expect(provider.mappedSlots()).toEqual([0]);
        expect(remote.sessions.get(name(0))!.owner).toBe(ME);
    });

    it('is asked about a bounded number of times', async () => {
        const remote = new FakeRemote();
        const { provider, show } = windowOn(remote);
        remote.intercept = refuse;
        show(byProcess(4242));
        await wait(3_600_000);
        expect(remote.commands.length).toBeLessThan(8);

        provider.dispose();
    });

    it('is not asked about any more once it is closed', async () => {
        const remote = new FakeRemote();
        const { show, close } = windowOn(remote);
        remote.intercept = refuse;
        const terminal = show(byProcess(4242));
        await flush();
        close(terminal, PROCESS_EXIT);
        const asked = remote.commands.length;
        await wait(3_600_000);

        expect(remote.commands).toHaveLength(asked);
    });
});

describe('the owner tag of a tab that came from another machine', () => {
    /** The laptop is given the PC's terminal, and its link refuses the tag command. */
    async function untagged() {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        remote.pids.set(4242, name(0));
        const window = windowOn(remote);
        remote.intercept = command => command.includes('grep -qx') ? refuse() : undefined;
        const terminal = window.show(byProcess(4242));
        await wait(1000);
        expect(window.provider.mappedSlots()).toEqual([0]);
        return { remote, terminal, ...window };
    }

    it('is written again when the link refused it', async () => {
        const { remote } = await untagged();
        remote.intercept = () => undefined;
        await wait(10_000);

        expect(remote.sessions.get(name(0))!.owner).toBe(ME);
    });

    it('is written by the next connect when that did not help either, whatever VS Code told us about the tab', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        remote.pids.set(4242, name(0));
        const { provider, show } = windowOn(remote);
        show(Object.assign(terminalOn(name(0)), { processId: Promise.resolve(4242) }));
        await provider.initialize({ awaitRevive: false });
        await wait(2000);

        expect(remote.sessions.get(name(0))!.owner).toBe(ME);
    });

    it('is left alone when the tab on screen is one the other machine has taken over from', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        remote.pids.set(77, name(0)); // the other machine's client; ours is gone, the tab still there
        const { provider, show } = windowOn(remote);
        show(Object.assign(terminalOn(name(0)), { processId: Promise.resolve(4242) }));
        await provider.initialize({ awaitRevive: false });
        await wait(200_000);

        expect(remote.sessions.get(name(0))!.owner).toBe(OTHER);
    });

    it('is left to a machine that takes the session back while it is being written', async () => {
        const remote = new FakeRemote();
        const session = remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        remote.pids.set(4242, name(0));
        const { provider, show, close, opened } = windowOn(remote);
        const terminal = show(byProcess(4242));
        await flush();
        await wait(500);
        expect(remote.sent('grep -qx')).toHaveLength(1);
        // The PC is back and attaches with -D. The tag has named it all along.
        remote.pids.clear();
        remote.pids.set(77, name(0));
        Object.assign(session, { clients: [remote.now], lastAttached: remote.now });
        await wait(SETTLED_MS);
        expect(session.owner).toBe(OTHER);

        // The laptop slept through it: its tab is still there, and the user closes it now.
        close(terminal, USER_CLOSE);
        remote.detach(name(0)); // and the PC's lid closes
        await wait(SETTLED_MS);
        await provider.initialize({ awaitRevive: false });

        expect(remote.killed).toEqual([]);
        expect(opened.map(targetSession)).toEqual([name(0)]); // a hand-off, like any other
    });

    it.each<[string, (window: Awaited<ReturnType<typeof untagged>>) => void]>([
        ['closed', ({ terminal, close }) => close(terminal, PROCESS_EXIT)],
        ['switched off', ({ provider }) => provider.dispose()],
    ])('is not written any more once the tab is %s', async (_how, goAway) => {
        const window = await untagged();
        const { remote } = window;
        goAway(window);
        const asked = remote.sent('grep -qx').length;
        await wait(200_000);

        expect(remote.sent('grep -qx')).toHaveLength(asked);
    });

    it('is written a bounded number of times', async () => {
        const { remote } = await untagged();
        await wait(3_600_000);

        expect(remote.sent('grep -qx')).toHaveLength(5);
    });
});

describe('a refused channel during the revive wait', () => {
    it('is not asked for again at every look at the window', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, show } = windowOn(remote, [0]);
        show(byProcess(99)); // a plain shell, as far as anyone can tell
        remote.intercept = command => command.includes('#{client_pid}') ? refuse() : undefined;
        await provider.initialize();

        expect(remote.sent('#{client_pid}').length).toBeLessThan(10);
    });
});
