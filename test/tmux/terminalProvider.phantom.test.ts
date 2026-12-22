import { describe, expect, it } from 'vitest';
import {
    FakeRemote, flush, ME, name, optionsOf, PROCESS_EXIT, targetSession, terminalOn, USER_CLOSE, useVirtualTime, wait, windowOn,
} from './providerHarness';

// A terminal tab dragged to another window: this window's tab is gone and its program runs on, but
// VS Code tells the extension nothing, and its API goes on listing the terminal. "Go to Running
// Terminal" is the way back to it, and has to notice.

useVirtualTime();

const SETTLED_MS = 20_000;

/** A window with `count` terminals. Their clients stay on the remote when a tab is dragged away. */
async function windowWith(count: number) {
    const remote = new FakeRemote();
    const window = windowOn(remote);
    const terminals = [];
    for (let i = 0; i < count; i++) {
        terminals.push(await window.newTerminal());
    }
    terminals.forEach(terminal => terminal.show());
    await wait(100);
    return { remote, terminals, ...window };
}

/** VS Code starts the re-attached terminal: with `-D`, so the client before it is evicted. */
function attached(remote: FakeRemote, slot: number) {
    remote.sessions.get(name(slot))!.clients = [remote.now];
    return terminalOn(name(slot));
}

describe('goTo a terminal whose tab was dragged away', () => {
    it.each<[string, number, 'split' | 'editor' | undefined]>([
        ['the only one', 1, undefined],
        ['the active one of several', 2, undefined],
        ['the active one, out of a split pane', 2, 'split'],
        ['the active one, out of the editor area', 2, 'editor'],
        ['the only one, out of the editor area', 1, 'editor'],
    ])('brings it back in one new tab: %s', async (_what, count, staleIn) => {
        const { remote, terminals, provider, opened, tabs, show } = await windowWith(count);
        const slot = count - 1;
        tabs.draggedAway(terminals[slot], staleIn);

        expect(await provider.goTo(name(slot))).toBe('opened');

        expect(opened.map(targetSession)).toEqual([name(slot)]);
        expect(opened[0].shellArgs).toContain('-D'); // the client VS Code still keeps gives way
        const back = show(attached(remote, slot));
        expect(back.show).toHaveBeenCalledTimes(1);
        await wait(SETTLED_MS);
        expect(await provider.goTo(name(slot))).toBe('shown');
        expect(opened).toHaveLength(1);
        expect(remote.killed).toEqual([]);
    });

    it('brings it back when another terminal was the active one', async () => {
        const { terminals, provider, opened, tabs } = await windowWith(2);
        tabs.draggedAway(terminals[0]);

        expect(await provider.goTo(name(0))).toBe('opened');
        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    // From here on the old terminal is in window.terminals all the while, naming the session.
    it('gives the slot back when the user closes the new tab, whatever VS Code still lists', async () => {
        const { remote, terminals, provider, opened, tabs, show, close } = await windowWith(1);
        tabs.draggedAway(terminals[0]);
        await provider.goTo(name(0));

        close(show(attached(remote, 0)), USER_CLOSE);
        await wait(SETTLED_MS);
        expect(remote.killed).toEqual([name(0)]);

        await provider.initialize({ awaitRevive: false });
        expect(opened).toHaveLength(1);
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    it.each([
        ['this layer', false],
        ['the one a changed setting put in its place', true],
    ])('brings the terminal back on a reconnect when the new tab lost it: %s', async (_what, replaced) => {
        const { remote, state, terminals, provider, opened, tabs, show, close } = await windowWith(1);
        tabs.draggedAway(terminals[0]);
        await provider.goTo(name(0));
        remote.detach(name(0));
        close(show(terminalOn(name(0))), PROCESS_EXIT);
        await wait(100);

        if (replaced) {
            provider.dispose();
            const next = windowOn(remote, undefined, { state, listTerminals: () => terminals.slice(0, 1) });
            await next.provider.initialize({ awaitRevive: false });
            expect(next.opened.map(targetSession)).toEqual([name(0)]);
        } else {
            await provider.initialize({ awaitRevive: false });
            expect(opened.map(targetSession)).toEqual([name(0), name(0)]);
        }
    });

    it.each([['before', false], ['after', true]])('does not end the session when a close of the old one is reported after all, %s the new tab is there', async (_when, there) => {
        const { remote, terminals, provider, tabs, show, close } = await windowWith(1);
        tabs.draggedAway(terminals[0]);
        await provider.goTo(name(0));
        if (there) {
            show(attached(remote, 0));
        }

        close(terminals[0], USER_CLOSE);
        await wait(SETTLED_MS);

        expect(remote.killed).toEqual([]);
        expect(provider.mappedSlots()).toEqual([0]);
        expect([...provider.openSessionNames()]).toEqual([name(0)]);
    });

    it('opens one tab for two picks at once', async () => {
        const { terminals, provider, opened, tabs } = await windowWith(1);
        tabs.draggedAway(terminals[0]);

        expect(await Promise.all([provider.goTo(name(0)), provider.goTo(name(0))])).toEqual(['opened', 'opened']);
        expect(opened).toHaveLength(1);
    });

    it('says that the terminal is gone when it ended meanwhile, and frees its slot', async () => {
        const { remote, terminals, provider, opened, tabs } = await windowWith(1);
        tabs.draggedAway(terminals[0]);
        remote.sessions.delete(name(0));

        expect(await provider.goTo(name(0))).toBe('gone');
        expect(opened).toEqual([]);
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    it('can be tried again when the remote did not answer', async () => {
        const { remote, terminals, provider, opened, tabs } = await windowWith(1);
        tabs.draggedAway(terminals[0]);
        remote.intercept = () => { throw new Error('(SSH) Channel open failure'); };
        expect(await provider.goTo(name(0))).toBe('unreachable');

        remote.intercept = () => undefined;
        expect(await provider.goTo(name(0))).toBe('opened');
        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('opens nothing once persistent terminals are switched off', async () => {
        const { terminals, provider, opened, tabs } = await windowWith(1);
        tabs.draggedAway(terminals[0]);

        const pick = provider.goTo(name(0));
        await wait(100);
        provider.dispose();

        expect(await pick).toBe('unreachable');
        expect(opened).toEqual([]);
    });
});

describe('goTo a terminal whose tab is there', () => {
    it.each([['at once', 5], ['late', 900]])('shows it, when VS Code answers %s', async (_when, latencyMs) => {
        const { remote, provider, opened, tabs } = await windowWith(2);
        tabs.latencyMs = latencyMs;
        const asked = remote.commands.length;

        expect(await provider.goTo(name(0))).toBe('shown');

        expect(opened).toEqual([]);
        expect(remote.commands).toHaveLength(asked);
    });

    // The panel may be hidden, or it is simply in front already.
    it('shows it without a wait when it is the active one', async () => {
        const { provider, opened } = await windowWith(1);
        const before = Date.now();

        expect(await provider.goTo(name(0))).toBe('shown');

        expect(Date.now() - before).toBeLessThan(50);
        expect(opened).toEqual([]);
    });

    it.each<[string, () => Promise<unknown>]>([
        ['fails for another reason', () => Promise.reject(new Error('command \'workbench.action.terminal.focus\' not found'))],
        ['does not come back', () => new Promise(() => undefined)],
    ])('shows it all the same when the look whether it is there %s', async (_what, focusInstead) => {
        const { provider, opened, tabs } = await windowWith(1);
        tabs.focusInstead = focusInstead;

        expect(await provider.goTo(name(0))).toBe('shown');
        expect(opened).toEqual([]);
    });

    it('ends up with one tab, and the session unharmed, when VS Code was too slow to tell', async () => {
        const { remote, terminals, provider, opened, tabs, show, close } = await windowWith(2);
        tabs.latencyMs = 5000;

        expect(await provider.goTo(name(0))).toBe('opened');
        expect(opened[0].shellArgs).toContain('-D');
        expect(terminals[0].dispose).toHaveBeenCalledTimes(1);
        close(terminals[0], USER_CLOSE); // as VS Code may report a dispose
        show(attached(remote, 0));
        await wait(SETTLED_MS);
        await provider.initialize({ awaitRevive: false });

        expect(opened).toHaveLength(1);
        expect(remote.killed).toEqual([]);
        expect(provider.mappedSlots()).toEqual([0, 1]);
    });

    it('still ends the session with that tab when the replacement could not be opened', async () => {
        const { remote, terminals, provider, tabs, close } = await windowWith(2);
        tabs.latencyMs = 5000;
        remote.intercept = () => { throw new Error('(SSH) Channel open failure'); };
        expect(await provider.goTo(name(0))).toBe('unreachable');
        remote.intercept = () => undefined;

        close(terminals[0], USER_CLOSE);
        await wait(SETTLED_MS);

        expect(remote.killed).toEqual([name(0)]);
    });

    it('does not bring it back when the user closes it during the look', async () => {
        const { remote, terminals, provider, opened, tabs, close } = await windowWith(2);
        tabs.latencyMs = 5000;

        const pick = provider.goTo(name(0));
        await wait(300);
        close(terminals[0], USER_CLOSE);

        expect(await pick).toBe('gone');
        await flush();
        await wait(SETTLED_MS);
        expect(opened).toEqual([]);
        expect(remote.killed).toEqual([name(0)]);
        expect(remote.sessions.get(name(1))!.owner).toBe(ME);
    });
});
