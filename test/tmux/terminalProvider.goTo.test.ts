import { describe, expect, it, vi } from 'vitest';
import { CLOSED_TABS_ENTRY } from '../../src/tmux/slotMapping';
import { SLOT_MAPPING_STATE_KEY } from '../../src/tmux/terminalProvider';
import { sessionName } from '../../src/tmux/tmuxSession';
import {
    CWD, deferred, FakeRemote, fakeState, flush, HOST, isKill, ME, name, optionsOf, OTHER, targetSession, terminalOn, USER_CLOSE,
    useVirtualTime, wait, windowOn, WS,
} from './providerHarness';

// "Go to this terminal": the one entry point through which the user, not a reconcile, picks a
// session. It must land on that session's tab, and must not be a way around any rule a reconcile
// keeps: one client per session, and nothing live on another machine without consent.

useVirtualTime();

const live = (remote: FakeRemote, slot = 0) => remote.add(name(slot), { owner: OTHER, clients: [remote.now] });

describe('goTo', () => {
    it('shows the tab that is open', async () => {
        const remote = new FakeRemote();
        const { provider, newTerminal, opened } = windowOn(remote);
        await newTerminal();
        const second = await newTerminal();
        const asked = remote.commands.length;

        expect(await provider.goTo(name(1))).toBe('shown');

        expect(second.show).toHaveBeenCalledTimes(1);
        expect(opened).toEqual([]);
        expect(remote.commands).toHaveLength(asked); // nothing to ask the remote
    });

    it('says it could not when VS Code refuses to show the tab', async () => {
        const { provider, newTerminal, log } = windowOn(new FakeRemote());
        vi.mocked((await newTerminal()).show).mockImplementation(() => { throw new Error('disposed'); });

        expect(await provider.goTo(name(0))).toBe('unreachable');
        expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('disposed'));
    });

    it('attaches a detached session of this folder in one new tab, and shows it when it opens', async () => {
        const remote = new FakeRemote();
        remote.add(name(4), { owner: OTHER });
        const { provider, opened, show, state } = windowOn(remote);

        expect(await provider.goTo(name(4))).toBe('opened');

        expect(opened.map(targetSession)).toEqual([name(4)]);
        expect(opened[0].shellArgs).not.toContain('-D');
        expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({ '4': name(4) });
        expect(show(terminalOn(name(4))).show).toHaveBeenCalledTimes(1);
    });

    it('shows it once: a later tab on that slot does not jump to the front', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER });
        const { provider, show, close, newTerminal } = windowOn(remote);
        await provider.goTo(name(0));
        close(show(terminalOn(name(0))), USER_CLOSE);
        await flush();

        expect((await newTerminal()).show).not.toHaveBeenCalled();
    });

    it('takes its own stale client\'s place, as a reconcile does', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME, clients: [remote.now] });
        const { provider, opened } = windowOn(remote);

        expect(await provider.goTo(name(0))).toBe('opened');

        expect(opened[0].shellArgs).toContain('-D');
    });

    it('finds it in a tab VS Code revived without its launch arguments', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME, clients: [remote.now] });
        const { provider, opened, show } = windowOn(remote);
        remote.intercept = command => { // the scan its opening starts is not answered in time
            if (command.includes('#{client_pid}')) {
                remote.intercept = () => undefined;
                throw new Error('channel closed');
            }
        };
        const revived = show({ creationOptions: {}, processId: Promise.resolve(42), exitStatus: undefined, show: vi.fn(), dispose: vi.fn() } as unknown as import('vscode').Terminal);
        await flush();
        remote.pids.set(42, name(0));
        await provider.initialize({ awaitRevive: false });

        expect(await provider.goTo(name(0))).toBe('shown');

        expect(revived.show).toHaveBeenCalledTimes(1);
        expect(opened).toEqual([]);
    });

    it.each([
        ['another folder', sessionName(HOST, '/srv/other', 0)],
        ['the user\'s own', 'main'],
        ['a name that is no session of ours', 'code-0123456789ab-007'],
    ])('leaves a session of %s alone', async (_whose, session) => {
        const remote = new FakeRemote();
        remote.add(session);
        const { provider, opened } = windowOn(remote);

        expect(await provider.goTo(session)).toBe('other-folder');

        expect(opened).toEqual([]);
        expect(remote.commands).toEqual([]);
    });

    it('says so when the session is gone, and creates nothing in its place', async () => {
        const remote = new FakeRemote();
        const { provider, opened } = windowOn(remote);

        expect(await provider.goTo(name(0))).toBe('gone');

        expect(opened).toEqual([]);
        expect(remote.sessions.size).toBe(0);
    });

    it('says so when the remote does not answer', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, opened } = windowOn(remote);
        remote.intercept = () => { throw new Error('SSH connection is not available'); };

        expect(await provider.goTo(name(0))).toBe('unreachable');

        expect(opened).toEqual([]);
    });

    it('does not come to the front later when its tab could not be created', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, show } = windowOn(remote, [], { openTerminal: () => { throw new Error('no process'); } });

        expect(await provider.goTo(name(0))).toBe('unreachable');

        expect(show(terminalOn(name(0))).show).not.toHaveBeenCalled();
    });
});

describe('goTo a session live on another machine', () => {
    it('asks, and takes it over on a yes', async () => {
        const remote = new FakeRemote();
        live(remote);
        const offerTakeOver = vi.fn(async () => true);
        const { provider, opened } = windowOn(remote, [], { offerTakeOver });

        expect(await provider.goTo(name(0))).toBe('opened');

        expect(offerTakeOver).toHaveBeenCalledTimes(1);
        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(opened[0].shellArgs).toContain('-D');
    });

    it('asks anew when another session has the name by the time of the yes', async () => {
        const remote = new FakeRemote();
        live(remote);
        const offerTakeOver = vi.fn(async () => {
            remote.sessions.delete(name(0));
            remote.add(name(0), { owner: OTHER, created: remote.now, clients: [remote.now] });
            return offerTakeOver.mock.calls.length === 1;
        });
        const { provider, opened } = windowOn(remote, [], { offerTakeOver });

        expect(await provider.goTo(name(0))).toBe('declined');

        expect(offerTakeOver).toHaveBeenCalledTimes(2);
        expect(opened).toEqual([]);
    });

    it('leaves it alone on a no', async () => {
        const remote = new FakeRemote();
        live(remote);
        const { provider, opened } = windowOn(remote, [], { offerTakeOver: async () => false });

        expect(await provider.goTo(name(0))).toBe('declined');

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('asks again although the automatic offer was declined, and keeps the automatic one quiet', async () => {
        const remote = new FakeRemote();
        const session = live(remote);
        const offerTakeOver = vi.fn(async () => false);
        const { provider } = windowOn(remote, [], { offerTakeOver });
        await provider.initialize({ awaitRevive: false });
        await flush();
        expect(offerTakeOver).toHaveBeenCalledTimes(1);

        expect(await provider.goTo(name(0))).toBe('declined');
        expect(await provider.goTo(name(0))).toBe('declined');
        expect(offerTakeOver).toHaveBeenCalledTimes(3);

        session.clients = [remote.now];
        await provider.initialize({ awaitRevive: false }); // a reconnect
        await flush();
        expect(offerTakeOver).toHaveBeenCalledTimes(3);
    });

    it('shares a question that is on screen already, instead of asking it twice at a window start', async () => {
        // A pick from another folder opens this window and is brought to the front here, while the
        // connect offers the same session.
        const remote = new FakeRemote();
        live(remote);
        const answer = deferred<boolean>();
        const offerTakeOver = vi.fn(() => answer.promise);
        const { provider, opened, show } = windowOn(remote, [], { offerTakeOver });
        void provider.initialize();
        const going = provider.goTo(name(0));
        await wait(100);
        expect(offerTakeOver).toHaveBeenCalledTimes(1);
        answer.resolve(true);

        expect(await going).toBe('opened');

        expect(offerTakeOver).toHaveBeenCalledTimes(1);
        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(show(terminalOn(name(0))).show).toHaveBeenCalledTimes(1);
    });

    it('asks anew when the earlier question has been ignored long enough to have left the screen', async () => {
        const remote = new FakeRemote();
        const session = live(remote);
        const offerTakeOver = vi.fn((): Promise<boolean> => new Promise(() => undefined));
        const { provider } = windowOn(remote, [], { offerTakeOver });
        await provider.initialize({ awaitRevive: false });
        await wait(60_000);
        session.clients = [remote.now];
        offerTakeOver.mockImplementation(async () => true);

        expect(await provider.goTo(name(0))).toBe('opened');

        expect(offerTakeOver).toHaveBeenCalledTimes(2);
    });

    it('re-reads the remote after the yes: one that ended meanwhile is not recreated', async () => {
        const remote = new FakeRemote();
        live(remote);
        const { provider, opened } = windowOn(remote, [], {
            offerTakeOver: async () => {
                remote.sessions.clear();
                return true;
            },
        });

        expect(await provider.goTo(name(0))).toBe('gone');

        expect(opened).toEqual([]);
    });

    it('asks nothing and takes nothing under handOff never', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now - 5000] });
        const offerTakeOver = vi.fn(async () => true);
        const { provider, opened } = windowOn(remote, [], { offerTakeOver, handOff: 'never' });

        expect(await provider.goTo(name(0))).toBe('busy-elsewhere');

        expect(offerTakeOver).not.toHaveBeenCalled();
        expect(opened).toEqual([]);
    });

    it('asks about an idle one too under handOff ask, and takes it silently under auto', async () => {
        for (const [handOff, questions] of [['ask', 1], ['auto', 0]] as const) {
            const remote = new FakeRemote();
            remote.add(name(0), { owner: OTHER, clients: [remote.now - 5000] });
            const offerTakeOver = vi.fn(async () => true);
            const { provider, opened } = windowOn(remote, [], { offerTakeOver, handOff });

            expect(await provider.goTo(name(0))).toBe('opened');

            expect(offerTakeOver).toHaveBeenCalledTimes(questions);
            expect(opened[0].shellArgs).toContain('-D');
        }
    });

    it('does not take a session another window created a moment ago', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, created: remote.now });
        const { provider, opened } = windowOn(remote);

        expect(await provider.goTo(name(0))).toBe('busy-elsewhere');

        expect(opened).toEqual([]);
    });
});

describe('goTo while something else is going on', () => {
    it('during the restore: leaves the session to VS Code\'s revive and shows the tab it gets', async () => {
        const remote = new FakeRemote();
        [0, 1].forEach(slot => remote.add(name(slot), { owner: ME }));
        const { provider, opened, show } = windowOn(remote, [0, 1]);
        const init = provider.initialize();

        expect(await provider.goTo(name(1))).toBe('opened');
        expect(opened).toEqual([]); // the revive restores the split it was in

        const first = show(terminalOn(targetSession(optionsOf(await provider.provideTerminalProfile()))));
        const second = show(terminalOn(targetSession(optionsOf(await provider.provideTerminalProfile()))));
        await init;

        expect(first.show).not.toHaveBeenCalled();
        expect(second.show).toHaveBeenCalledTimes(1);
        expect(opened).toEqual([]);
    });

    it('during the restore: shows the tab the drain opens when no revive comes', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, opened, show } = windowOn(remote, [0]);
        const init = provider.initialize();
        expect(await provider.goTo(name(0))).toBe('opened');

        await init;

        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(show(terminalOn(name(0))).show).toHaveBeenCalledTimes(1);
    });

    it('forgets the wish when the restore finds the session gone', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, newTerminal, opened } = windowOn(remote, [0]);
        const init = provider.initialize();
        await provider.goTo(name(0));
        remote.sessions.clear();
        await init;
        expect(opened).toEqual([]);

        const later = await newTerminal();

        expect(targetSession(later.creationOptions as { shellArgs: string[] })).toBe(name(0));
        expect(later.show).not.toHaveBeenCalled();
    });

    it('racing a reconcile that wants the same session: one tab', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER });
        const { provider, opened } = windowOn(remote);

        const [first, , second] = await Promise.all([
            provider.goTo(name(0)),
            provider.initialize({ awaitRevive: false }),
            provider.goTo(name(0)),
        ]);

        expect([first, second]).toEqual(['opened', 'opened']);
        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('racing the kill of the tab the user just closed: does not bring it back', async () => {
        const remote = new FakeRemote();
        const { provider, newTerminal, close, opened } = windowOn(remote);
        const terminal = await newTerminal();
        const landed = deferred<void>();
        remote.intercept = command => isKill(command) ? landed.promise : undefined;
        close(terminal, USER_CLOSE);

        const during = await provider.goTo(name(0));
        landed.resolve();
        await wait(1000);

        expect(during).toBe('gone');
        expect(await provider.goTo(name(0))).toBe('gone');
        expect(opened).toEqual([]);
        expect(remote.sessions.size).toBe(0);
    });

    it('racing a user close that lands while the remote is read: does not bring it back', async () => {
        const remote = new FakeRemote();
        const answer = deferred<void>();
        let lists = 0;
        const { provider, newTerminal, show, close, opened } = windowOn(remote, [], {
            rawExec: async command => {
                const result = await remote.exec(command);
                if (command.includes('list-sessions') && lists++ === 0) {
                    await answer.promise; // it still shows the session, whatever happens now
                }
                return result;
            },
        });
        await newTerminal(); // slot 0
        remote.add(name(1), { owner: ME, clients: [remote.now] });

        const going = provider.goTo(name(1));
        await flush();
        const revived = show(terminalOn(name(1))); // comes back by itself, and is closed at once
        close(revived, USER_CLOSE);
        await wait(1000);
        expect(remote.killed).toEqual([name(1)]);
        answer.resolve();

        expect(await going).toBe('gone');
        expect(opened).toEqual([]);
    });

    it('racing a dispose: opens nothing', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, opened } = windowOn(remote);
        const answer = deferred<void>();
        remote.intercept = () => answer.promise;
        const going = provider.goTo(name(0));
        await flush();
        provider.dispose();
        answer.resolve();

        expect(await going).toBe('unreachable');
        expect(await provider.goTo(name(0))).toBe('unreachable');
        expect(opened).toEqual([]);
    });

    it('racing a dispose while the question is up: a late yes takes nothing', async () => {
        const remote = new FakeRemote();
        live(remote);
        const answer = deferred<boolean>();
        const { provider, opened } = windowOn(remote, [], { offerTakeOver: () => answer.promise });
        const going = provider.goTo(name(0));
        await wait(100);
        provider.dispose();
        answer.resolve(true);

        expect(await going).toBe('unreachable');
        expect(opened).toEqual([]);
    });
});

describe('openSessionNames', () => {
    it('names the sessions with a tab in this window, one still opening included', async () => {
        const remote = new FakeRemote();
        remote.add(name(7), { owner: OTHER, clients: [remote.now] });
        const { provider, newTerminal, close } = windowOn(remote);
        const first = await newTerminal();
        await provider.provideTerminalProfile(); // handed out, not on screen yet

        expect(provider.openSessionNames()).toEqual(new Set([name(0), name(1)]));

        close(first, USER_CLOSE);
        expect(provider.openSessionNames()).toEqual(new Set([name(1)]));
    });
});

describe('tab titles', () => {
    it('names the first terminal after the folder and numbers the others by slot', async () => {
        const remote = new FakeRemote();
        const { provider } = windowOn(remote);

        const titles = [];
        for (let i = 0; i < 3; i++) {
            titles.push(optionsOf(await provider.provideTerminalProfile()).name);
        }

        expect(titles).toEqual(['proj', 'proj 2', 'proj 3']);
    });

    it('gives a terminal the same number on another machine', async () => {
        const remote = new FakeRemote();
        remote.add(name(2), { owner: OTHER });
        const { provider, opened } = windowOn(remote);

        await provider.initialize({ awaitRevive: false });

        expect(opened.map(options => options.name)).toEqual(['proj 3']);
    });

    it('recognises a terminal by its session, whatever title 1.5.1 or the user gave it', async () => {
        const remote = new FakeRemote();
        [0, 1].forEach(slot => remote.add(name(slot), { owner: ME, clients: [remote.now] }));
        const { provider, opened, show, close } = windowOn(remote, [0, 1]);
        // Both persisted by 1.5.1, which titled every tab after the folder.
        const [, second] = [0, 1].map(slot => {
            const terminal = terminalOn(name(slot));
            return show(Object.assign(terminal, { name: 'proj', creationOptions: { ...terminal.creationOptions, name: 'proj' } }));
        });

        await provider.initialize();

        expect(opened).toEqual([]);
        close(second, USER_CLOSE);
        await wait(1000);
        expect(remote.killed).toEqual([name(1)]);
    });
});

describe('goTo a session whose tab the user once closed', () => {
    it.each([
        ['while tmux is attaching', 300],
        ['long after', 20_000],
    ])('voids that close: a reconnect %s does not end the session just picked', async (_when, ms) => {
        // The kill was refused and the window reloaded: the close is only known from its note, and
        // the note is not reviewed yet either, as the first list got no answer.
        const remote = new FakeRemote();
        const session = remote.add(name(0), { owner: ME, lastAttached: remote.now - 60 });
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { [CLOSED_TABS_ENTRY]: { 0: { state: 'closed', created: session.created } } } });
        const { provider, show } = windowOn(remote, [], { state });
        remote.intercept = () => { throw new Error('(SSH) Channel open failure'); };
        await provider.initialize({ awaitRevive: false });
        remote.intercept = () => undefined;

        expect(await provider.goTo(name(0))).toBe('opened');
        setTimeout(() => {
            session.clients = [remote.now]; // a terminal's process takes its time to start
            show(terminalOn(name(0)));
        }, 800);
        await wait(ms);
        await provider.initialize({ awaitRevive: false });
        await wait(20_000);

        expect(remote.killed).toEqual([]);
        expect(provider.mappedSlots()).toEqual([0]);
        expect(state.get(SLOT_MAPPING_STATE_KEY)).not.toHaveProperty(CLOSED_TABS_ENTRY);
    });
});

describe('goTo a session by the name an older version gave it', () => {
    const legacy = { hostKey: 'alias', workspaceKey: WS };
    const old = (slot: number): string => sessionName(legacy.hostKey, legacy.workspaceKey, slot);
    const upgraded = { ctx: { hostKey: HOST, workspaceKey: WS, cwd: CWD, legacy: [legacy] } };

    it('attaches it when the window is only just starting, and has yet to adopt it', async () => {
        const remote = new FakeRemote();
        remote.add(old(0), { owner: OTHER });
        const { provider, opened } = windowOn(remote, [], upgraded);

        void provider.initialize();
        expect(await provider.goTo(old(0))).toBe('opened');
        await wait(20_000);

        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect([...remote.sessions.keys()]).toEqual([name(0)]);
    });

    it('says that it is in use on another machine when it is', async () => {
        const remote = new FakeRemote();
        remote.add(old(0), { owner: OTHER, clients: [remote.now] });
        const { provider, opened } = windowOn(remote, [], upgraded);
        await provider.initialize({ awaitRevive: false });

        expect(await provider.goTo(old(0))).toBe('busy-elsewhere');
        expect(opened).toEqual([]);
        expect([...remote.sessions.keys()]).toEqual([old(0)]);
    });

    it('attaches it when that machine has left it since', async () => {
        const remote = new FakeRemote();
        remote.add(old(0), { owner: OTHER, clients: [remote.now] });
        const { provider, opened } = windowOn(remote, [], upgraded);
        await provider.initialize({ awaitRevive: false });
        remote.detach(old(0));

        expect(await provider.goTo(old(0))).toBe('opened');
        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('says that it is gone when it is', async () => {
        const { provider } = windowOn(new FakeRemote(), [], upgraded);
        await provider.initialize({ awaitRevive: false });

        expect(await provider.goTo(old(0))).toBe('gone');
    });

    it.each(['list-sessions', 'rename-session'])('says that the remote cannot be reached when %s gets no answer', async silent => {
        const remote = new FakeRemote();
        remote.add(old(0), { owner: OTHER, clients: [remote.now] });
        const { provider } = windowOn(remote, [], upgraded);
        await provider.initialize({ awaitRevive: false });
        remote.detach(old(0));
        remote.intercept = command => { if (command.includes(silent)) { throw new Error('(SSH) Channel open failure'); } };

        expect(await provider.goTo(old(0))).toBe('unreachable');
    });
});
