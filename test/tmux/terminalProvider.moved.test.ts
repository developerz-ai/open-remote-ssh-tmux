import { describe, expect, it, vi } from 'vitest';
import { CLOSED_TABS_ENTRY, SLOT_MAPPING_STATE_KEY } from '../../src/tmux/slotMapping';
import {
    FakeRemote, fakeState, flush, isKill, ME, name, optionsOf, OTHER, targetSession, terminalOn, USER_CLOSE, useVirtualTime, wait,
    windowOn,
} from './providerHarness';

// "Terminal: Detach Session" and dragging a tab to another window reach the extension as a user's
// close, the reason that ends a session. What tells them apart is on the remote: the terminal's
// process, a tmux client, lives on.

useVirtualTime();

/** Longer than anything that follows a close. */
const SETTLED_MS = 20_000;

/** A terminal the pty host handed over: the extension sees a process id and no arguments. */
const handedOver = (pid: number): import('vscode').Terminal => ({
    creationOptions: {}, processId: Promise.resolve(pid), exitStatus: undefined, dispose: vi.fn(), show: vi.fn(),
}) as unknown as import('vscode').Terminal;

/** A window that had one terminal, whose tab has just been moved away. */
async function windowWithMovedTab(over: Parameters<typeof windowOn>[2] = {}) {
    const remote = new FakeRemote();
    const window = windowOn(remote, [], over);
    window.moveAway(await window.newTerminal());
    remote.pids.set(42, name(0));
    return { remote, ...window };
}

describe('a tab detached, or dragged to another window', () => {
    it('keeps its session', async () => {
        const { remote } = await windowWithMovedTab();
        await wait(SETTLED_MS);

        expect([...remote.sessions.keys()]).toEqual([name(0)]);
        expect(remote.sessions.get(name(0))!.clients).toHaveLength(1);
    });

    it('is not taken back by a reconnect', async () => {
        const { provider, opened } = await windowWithMovedTab();
        await wait(SETTLED_MS);

        await provider.initialize({ awaitRevive: false });

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it.each([
        ['long after', SETTLED_MS],
        ['while it is not clear yet whether the tab was closed or moved', 1000],
        ['at once', 0],
    ])('is not taken back by a reload %s', async (_when, ms) => {
        const { remote, provider, state } = await windowWithMovedTab();
        await wait(ms);
        provider.dispose();

        const reloaded = windowOn(remote, [], { state });
        await reloaded.provider.initialize();
        await wait(SETTLED_MS);
        await reloaded.provider.initialize({ awaitRevive: false });

        expect(reloaded.opened).toEqual([]);
        expect(remote.sessions.get(name(0))!.clients).toHaveLength(1);
    });

    it('does not lend its slot to a new terminal', async () => {
        const { provider } = await windowWithMovedTab();

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
        await wait(SETTLED_MS);
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(2));
    });

    it.each([['at once', 0], ['later', SETTLED_MS]])('is this window\'s again when it comes back %s, and closing it ends the session', async (_when, ms) => {
        const { remote, provider, show, close } = await windowWithMovedTab();
        await wait(ms);

        const back = show(handedOver(42));
        await wait(1000);
        expect(provider.mappedSlots()).toEqual([0]);
        await wait(SETTLED_MS);
        expect(provider.mappedSlots()).toEqual([0]);

        close(back, USER_CLOSE);
        remote.detach(name(0));
        await wait(SETTLED_MS);
        expect([...remote.sessions.keys()]).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('is this window\'s again also when it comes back while the remote is asked which session it was', async () => {
        const remote = new FakeRemote();
        remote.claimAnswer = ''; // did not say what it created
        const { provider, state, show, newTerminal, moveAway } = windowOn(remote);
        const tab = await newTerminal();
        remote.intercept = command => command.includes('list-sessions') ? wait(500) : undefined;
        moveAway(tab);
        await wait(100);
        show(terminalOn(name(0)));
        await wait(SETTLED_MS);

        expect(remote.commands.filter(isKill)).toEqual([]);
        expect(provider.mappedSlots()).toEqual([0]);
        expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({ 0: name(0) }); // and no note that it was closed
    });

    it('has its session ended when it comes back and is closed while the first close is still followed', async () => {
        const { remote, show, close, provider } = await windowWithMovedTab();
        await wait(3000);
        const back = show(handedOver(42));
        await wait(1000);

        close(back, USER_CLOSE);
        await wait(250);
        remote.detach(name(0));
        await wait(1000);

        expect([...remote.sessions.keys()]).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    it('reads a saved record it does not understand as nothing', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME, lastAttached: remote.now });
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { [CLOSED_TABS_ENTRY]: { '0': { state: 'gone' }, x: { state: 'closed' }, '-1': { state: 'moved' }, '1': null } } });
        const { provider, opened } = windowOn(remote, [], { state });

        await provider.initialize({ awaitRevive: false });
        await wait(SETTLED_MS);

        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(state.get(SLOT_MAPPING_STATE_KEY)).not.toHaveProperty(CLOSED_TABS_ENTRY);
    });

    it('comes back as a tab of this window once nobody shows it any more, so it cannot be lost', async () => {
        // The other window went away for good, or VS Code gave the detached process up.
        const { remote, provider, opened } = await windowWithMovedTab();
        await wait(SETTLED_MS);
        remote.detach(name(0));

        await provider.initialize({ awaitRevive: false });

        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(provider.mappedSlots()).toEqual([0]);
    });

    it('is not taken back when the remote was silent while that was looked into', async () => {
        const { remote, provider, opened } = await windowWithMovedTab();
        await wait(3000);
        remote.intercept = () => { throw new Error('(SSH) Channel open failure'); };
        await wait(SETTLED_MS);
        remote.intercept = () => undefined;
        await provider.initialize({ awaitRevive: false });
        await wait(SETTLED_MS);

        expect(opened).toEqual([]);
        expect(remote.killed).toEqual([]);
    });

    it('comes to this window when the user picks it', async () => {
        const { provider, opened } = await windowWithMovedTab();
        await wait(SETTLED_MS);

        expect(await provider.goTo(name(0))).toBe('opened');
        expect(opened.map(targetSession)).toEqual([name(0)]);
    });
});

describe('the window the tab was dragged to', () => {
    const elsewhere = { ctx: { hostKey: 'example.com', workspaceKey: '/home/user/other', cwd: '/home/user/other' } };
    const FIRST_WINDOW = '1a2b3c4d-99999999';

    async function windowWithGuest() {
        const remote = new FakeRemote();
        const session = remote.add(name(0), { owner: FIRST_WINDOW, clients: [remote.now] });
        remote.pids.set(42, name(0));
        const window = windowOn(remote, [], elsewhere);
        const guest = window.show(handedOver(42));
        await wait(1000);
        return { remote, session, guest, ...window };
    }

    it('ends the session when the tab is closed there', async () => {
        const { remote, guest, close, provider } = await windowWithGuest();

        close(guest, USER_CLOSE);
        await wait(250);
        remote.detach(name(0));
        await wait(1000);

        expect([...remote.sessions.keys()]).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('ends it also when the tab is closed before the remote has said whose the session is', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: FIRST_WINDOW, clients: [remote.now] });
        remote.pids.set(42, name(0));
        const { show, close } = windowOn(remote, [], elsewhere);
        remote.intercept = command => command.includes('list-sessions') ? wait(200) : undefined;
        const guest = show(handedOver(42));
        await wait(100);
        expect(remote.commands.at(-1)).toContain('list-sessions');

        close(guest, USER_CLOSE);
        await wait(250);
        remote.detach(name(0));
        await wait(2000);

        expect([...remote.sessions.keys()]).toEqual([]);
    });

    it('leaves it alone when the tab moves on', async () => {
        const { remote, guest, moveAway } = await windowWithGuest();

        moveAway(guest);
        await wait(SETTLED_MS);

        expect([...remote.sessions.keys()]).toEqual([name(0)]);
    });

    it('leaves it alone when another machine takes it over before the remote has said whose it is', async () => {
        const remote = new FakeRemote();
        const session = remote.add(name(0), { owner: FIRST_WINDOW, clients: [remote.now] });
        remote.pids.set(42, name(0));
        const { show, close } = windowOn(remote, [], elsewhere);
        remote.intercept = command => command.includes('list-sessions') ? wait(200) : undefined;
        const guest = show(handedOver(42));
        await wait(100);
        remote.pids.delete(42); // its client was evicted, which VS Code is slow to notice
        Object.assign(session, { owner: OTHER, clients: [remote.now] });
        await wait(1000);

        close(guest, USER_CLOSE);
        await wait(3000);
        remote.detach(name(0)); // the other machine's window closes
        await wait(SETTLED_MS);

        expect(remote.killed).toEqual([]);
    });

    it('leaves it alone when another machine has taken it over since', async () => {
        const { remote, session, guest, moveAway } = await windowWithGuest();
        Object.assign(session, { owner: OTHER, clients: [] });

        moveAway(guest);
        await wait(SETTLED_MS);

        expect([...remote.sessions.keys()]).toEqual([name(0)]);
    });
});

// Its folder was removed from the window, whose tabs stay.
describe('a tab of the folder this window had before', () => {
    const now = { ctx: { hostKey: 'example.com', workspaceKey: '/home/user/other', cwd: '/home/user/other' } };

    it.each([['this window\'s', ME, true], ['another machine\'s by now', OTHER, false]])('ends its session with the tab when that is %s', async (_what, owner, ended) => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner, lastAttached: remote.now });
        const { show, close } = windowOn(remote, [], now);

        close(show(terminalOn(name(0))), USER_CLOSE);
        await wait(SETTLED_MS);

        expect(remote.killed).toEqual(ended ? [name(0)] : []);
    });
});

describe('a tab that really closed', () => {
    it('has its session ended within a second, without a kill under the process that is still there', async () => {
        const remote = new FakeRemote();
        const { close, newTerminal } = windowOn(remote);
        close(await newTerminal(), USER_CLOSE);

        await wait(1000);

        expect([...remote.sessions.keys()]).toEqual([]);
    });

    it('frees its slot for the next terminal as soon as the session is gone', async () => {
        const remote = new FakeRemote();
        const { close, newTerminal, provider } = windowOn(remote);
        close(await newTerminal(), USER_CLOSE);
        await wait(1000);

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    it('has its session ended too when it keeps printing, which makes VS Code wait up to 5 s', async () => {
        const remote = new FakeRemote();
        const { close, newTerminal, provider, opened } = windowOn(remote);
        close(await newTerminal(), USER_CLOSE, 5000);
        await wait(3000);
        await provider.initialize({ awaitRevive: false }); // the link drops and comes back meanwhile
        await wait(SETTLED_MS);

        expect([...remote.sessions.keys()]).toEqual([]);
        expect(opened).toEqual([]);
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    it.each([0, 1000, 3000])('stays closed over a reload %i ms later, before its process is gone', async ms => {
        const remote = new FakeRemote();
        const { close, newTerminal, provider, state } = windowOn(remote);
        close(await newTerminal(), USER_CLOSE, 5000);
        await wait(ms);
        provider.dispose();

        const reloaded = windowOn(remote, [], { state });
        await reloaded.provider.initialize();
        await wait(SETTLED_MS);

        expect([...remote.sessions.keys()]).toEqual([]);
        expect(reloaded.opened).toEqual([]);
        await reloaded.provider.initialize({ awaitRevive: false });
        expect(targetSession(optionsOf(await reloaded.provider.provideTerminalProfile()))).toBe(name(0));
    });

    it('has its session ended by the next window when the link was down and this window closed', async () => {
        const remote = new FakeRemote();
        const { close, newTerminal, provider, state } = windowOn(remote);
        const terminal = await newTerminal(); // no list has shown it since: the claim said what it created
        remote.intercept = () => { throw new Error('SSH connection is not available'); };
        close(terminal, USER_CLOSE);
        await flush();
        provider.dispose();
        remote.intercept = () => undefined;

        const reloaded = windowOn(remote, [], { state });
        await reloaded.provider.initialize();
        await wait(SETTLED_MS);

        expect([...remote.sessions.keys()]).toEqual([]);
        expect(reloaded.opened).toEqual([]);
    });

    it.each(['', 'motd', '12 34', '1.5'])('keeps the session when the link was down and the claim had answered %j: which one it was is not known', async answer => {
        const remote = new FakeRemote();
        remote.claimAnswer = answer;
        const { close, newTerminal, provider, state } = windowOn(remote);
        const terminal = await newTerminal(); // opened all the same
        remote.intercept = () => { throw new Error('SSH connection is not available'); };
        close(terminal, USER_CLOSE);
        await flush();
        provider.dispose();
        remote.intercept = () => undefined;
        await wait(1000);

        const reloaded = windowOn(remote, [], { state });
        await reloaded.provider.initialize();
        await wait(SETTLED_MS);

        expect(remote.killed).toEqual([]);
        expect(reloaded.opened.map(targetSession)).toEqual([name(0)]);
    });

    // VS Code gives the process of a closed tab 5 s. One that was there for longer and then left was
    // that of a tab which had moved.
    it.each([[5000, true], [8500, false]])('has its session ended if its process leaves within that time: after %i ms', async (ms, ended) => {
        const remote = new FakeRemote();
        const { provider, close, newTerminal, opened } = windowOn(remote);
        close(await newTerminal(), USER_CLOSE, ms);
        await wait(SETTLED_MS);
        await provider.initialize({ awaitRevive: false });

        expect(remote.killed).toEqual(ended ? [name(0)] : []);
        expect(opened.map(targetSession)).toEqual(ended ? [] : [name(0)]);
    });

    // Every attach writes the tag, so this takes a terminal still open from years ago.
    it('comes back when its session has no owner tag: it is not known to be this window\'s', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { clients: [remote.now] });
        const { show, close, provider, opened } = windowOn(remote, [0]);
        close(show(terminalOn(name(0))), USER_CLOSE);
        await wait(SETTLED_MS);
        await provider.initialize({ awaitRevive: false });

        expect(remote.killed).toEqual([]);
        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('comes back when its process never ends: the session cannot be told from one that moved', async () => {
        const remote = new FakeRemote();
        const { close, newTerminal, provider, opened } = windowOn(remote);
        close(await newTerminal(), USER_CLOSE, 60_000);
        await wait(50_000);
        await provider.initialize({ awaitRevive: false });
        expect(opened).toEqual([]);

        await wait(SETTLED_MS);
        await provider.initialize({ awaitRevive: false });
        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('costs two round trips for five closed at once', async () => {
        const remote = new FakeRemote();
        const { provider, show, close } = windowOn(remote);
        const terminals = [0, 1, 2, 3, 4].map(slot => {
            remote.add(name(slot), { owner: ME, clients: [remote.now] });
            return show(terminalOn(name(slot)));
        });
        await provider.initialize({ awaitRevive: false });
        remote.commands.length = 0;

        terminals.forEach(terminal => close(terminal, USER_CLOSE));
        await wait(SETTLED_MS);

        expect([...remote.sessions.keys()]).toEqual([]);
        expect(remote.commands).toHaveLength(2);
    });
});
