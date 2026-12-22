import { describe, expect, it, vi } from 'vitest';
import { DeadlineError } from '../../src/common/deadline';
import { SLOT_MAPPING_STATE_KEY } from '../../src/tmux/terminalProvider';
import {
    deferred, FakeRemote, flush, isKill, ME, name, optionsOf, OTHER, PROCESS_EXIT, targetSession, terminalOn, USER_CLOSE,
    useVirtualTime, wait, windowOn,
} from './providerHarness';

// Interleavings between this window, the remote, VS Code's revive and another machine, played out
// against a remote that keeps state. Each test ends on what the user is left with: which tabs,
// which sessions.

useVirtualTime();

describe('a session whose tab the user closed stays closed', () => {
    it('does not hand its queued restore to the next profile request while the kill travels', async () => {
        // Reload: slot 0 is queued, then its pty reconnects by itself and the user closes it, all
        // inside the revive wait. The queue entry used to outlive the tab.
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, opened, show, close } = windowOn(remote, [0]);
        const init = provider.initialize();
        await provider.initialized;
        const landed = deferred<void>();
        remote.intercept = command => isKill(command) ? landed.promise : undefined;

        close(show(terminalOn(name(0))), USER_CLOSE);
        const next = optionsOf(await provider.provideTerminalProfile());
        landed.resolve();
        await init;

        expect(targetSession(next)).toBe(name(1));
        expect(opened).toEqual([]);
        expect([...remote.sessions.keys()]).toEqual([name(1)]);
    });

    it('is not brought back by the reconnect that follows a kill the dead link never delivered', async () => {
        const remote = new FakeRemote();
        const { provider, opened, close, newTerminal } = windowOn(remote);
        const terminal = await newTerminal();
        remote.intercept = () => { throw new Error('SSH connection is not available'); };
        close(terminal, USER_CLOSE);
        remote.sessions.get(name(0))!.clients = [];
        await flush();

        remote.intercept = () => undefined; // reconnected
        await provider.initialize({ awaitRevive: false });
        await wait(1000);

        expect(opened).toEqual([]);
        expect([...remote.sessions.keys()]).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('does not finish such a kill on a session another machine has picked up since', async () => {
        const remote = new FakeRemote();
        const { provider, opened, close, newTerminal } = windowOn(remote);
        const terminal = await newTerminal();
        remote.intercept = () => { throw new Error('SSH connection is not available'); };
        close(terminal, USER_CLOSE);
        await flush();
        Object.assign(remote.sessions.get(name(0))!, { owner: OTHER, clients: [remote.now] });

        remote.intercept = () => undefined;
        await provider.initialize({ awaitRevive: false });
        await flush();

        expect(opened).toEqual([]);
        expect(remote.killed).toEqual([]);
    });

    it('kills the session of a tab whose slot was never in the mapping', async () => {
        const remote = new FakeRemote();
        remote.add(name(3), { owner: ME, clients: [remote.now] });
        const { show, close } = windowOn(remote);

        close(show(terminalOn(name(3))), USER_CLOSE);
        await wait(1000);

        expect(remote.killed).toEqual([name(3)]);
    });

    it('kills the session of a tab left over from the folder this window had open before', async () => {
        // The first folder was removed from a multi-root window: the tabs stay on screen, but their
        // sessions belong to an identity this window no longer lists, restores or cleans up.
        const remote = new FakeRemote();
        const previous = 'code-0123456789ab-0';
        remote.add(previous, { owner: ME, clients: [remote.now] });
        const { show, close } = windowOn(remote);

        close(show(terminalOn(previous)), PROCESS_EXIT);
        await flush();
        expect(remote.killed).toEqual([]);

        close(show(terminalOn(previous)), USER_CLOSE);
        await wait(1000);
        expect(remote.killed).toEqual([previous]);
    });

    it('never kills a session the user runs themselves, whatever closes', async () => {
        const remote = new FakeRemote();
        remote.add('main', { clients: [remote.now] });
        const { show, close } = windowOn(remote);

        close(show(terminalOn('main')), USER_CLOSE);
        await flush();

        expect(remote.killed).toEqual([]);
    });
});

describe('a session another machine is using is left alone', () => {
    it('is not killed when the user closes the frozen tab it was taken over from', async () => {
        // The laptop slept, the PC took the session over, the laptop wakes: its tab is still on
        // screen until VS Code replays the exit, and closing it must not end the PC's work.
        const remote = new FakeRemote();
        const { close, newTerminal, provider } = windowOn(remote);
        const terminal = await newTerminal();
        Object.assign(remote.sessions.get(name(0))!, { owner: OTHER, clients: [remote.now] });

        close(terminal, USER_CLOSE);
        await flush();

        expect(remote.killed).toEqual([]);
        expect([...remote.sessions.keys()]).toEqual([name(0)]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('is not evicted by a queued reclaim that a late revive asks for', async () => {
        const remote = new FakeRemote();
        const session = remote.add(name(0), { owner: ME, clients: [remote.now] }); // our stale client
        const { provider, opened } = windowOn(remote, [0]);
        const init = provider.initialize();
        await provider.initialized;
        await wait(4000);
        Object.assign(session, { owner: OTHER, clients: [remote.now] });

        const revived = optionsOf(await provider.provideTerminalProfile());
        await init;

        expect(targetSession(revived)).toBe(name(1));
        expect(revived.shellArgs).not.toContain('-D');
        expect(opened).toEqual([]);
    });

    it('is not mirrored by a queued restore that a late revive asks for', async () => {
        const remote = new FakeRemote();
        const session = remote.add(name(0), { owner: ME }); // detached
        const { provider, opened } = windowOn(remote, [0]);
        const init = provider.initialize();
        await provider.initialized;
        await wait(4000);
        Object.assign(session, { owner: OTHER, clients: [remote.now] });

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
        await init;
        expect(opened).toEqual([]);
    });

    it('is offered, not taken, when its idle user comes back before the take-over opens', async () => {
        const remote = new FakeRemote();
        const session = remote.add(name(0), { owner: OTHER, clients: [remote.now - 500] });
        const offerTakeOver = vi.fn(async () => false);
        const { provider, opened } = windowOn(remote, [], { offerTakeOver });
        const init = provider.initialize();
        await provider.initialized;
        expect(offerTakeOver).not.toHaveBeenCalled(); // planned as a silent take-over
        await wait(1000);
        session.clients = [remote.now]; // typing again

        await init;
        await flush();

        expect(opened).toEqual([]);
        expect(offerTakeOver).toHaveBeenCalledTimes(1);
    });

    it('is not taken when the check before a take-over gets no answer', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now - 500] });
        const { provider, opened } = windowOn(remote);
        const init = provider.initialize();
        await provider.initialized;
        remote.intercept = () => { throw new Error('channel closed'); };

        await init;

        expect(opened).toEqual([]);
    });

    it('is not adopted between another window claiming it and that window\'s terminal attaching', async () => {
        const remote = new FakeRemote();
        const claimed = remote.add(name(0), { owner: OTHER, created: remote.now });
        const { provider, opened } = windowOn(remote);

        const pass = provider.initialize({ awaitRevive: false });
        await wait(1000);
        claimed.clients = [remote.now]; // its terminal arrives
        await pass;

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('is not attached in that gap either when this window once had a session by that name', async () => {
        const remote = new FakeRemote();
        const claimed = remote.add(name(0), { owner: OTHER, created: remote.now });
        const { provider, opened } = windowOn(remote, [0]);

        const pass = provider.initialize({ awaitRevive: false });
        await wait(1000);
        claimed.clients = [remote.now];
        await pass;

        expect(opened).toEqual([]);
    });

    it('is not attached in that gap by a queued restore whose own session ended', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, opened } = windowOn(remote, [0]);
        const init = provider.initialize();
        await provider.initialized;
        await wait(9000);
        remote.add(name(0), { owner: OTHER, created: remote.now + 3 }); // the drain runs at 12.5 s
        await init;

        expect(opened).toEqual([]);
    });

    it('is not adopted when it is a newer one, claimed under the same number meanwhile', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, created: remote.now });
        const { provider, opened } = windowOn(remote);

        const pass = provider.initialize({ awaitRevive: false });
        await wait(4000);
        remote.sessions.delete(name(0)); // closed again at once, and the next terminal opened
        const next = remote.add(name(0), { owner: OTHER, created: remote.now });
        await wait(3000);
        next.clients = [remote.now];
        await pass;

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('is adopted all the same when the newer one was abandoned too', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, created: remote.now });
        const { provider, opened } = windowOn(remote);

        const pass = provider.initialize({ awaitRevive: false });
        await wait(4000);
        remote.sessions.delete(name(0));
        remote.add(name(0), { owner: OTHER, created: remote.now });
        await pass;

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('is adopted at once when that terminal came and went, however new the session is', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, created: remote.now, lastAttached: remote.now });
        const { provider, opened } = windowOn(remote);

        const pass = provider.initialize({ awaitRevive: false });
        await wait(1000);

        expect(opened.map(targetSession)).toEqual([name(0)]);
        await pass;
    });

    it('is adopted a moment later when that terminal never came', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, created: remote.now });
        const { provider, opened } = windowOn(remote);

        await provider.initialize({ awaitRevive: false });

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });
});

describe('a remote that did not answer is asked again', () => {
    it('about a session another window was only just opening, and never did', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, created: remote.now });
        const { provider, opened } = windowOn(remote);
        const pass = provider.initialize({ awaitRevive: false });
        await wait(1000);
        remote.intercept = () => { throw new Error('(SSH) Channel open failure: open failed'); };
        await pass;
        remote.intercept = () => undefined;
        expect(opened).toEqual([]);

        await wait(20_000);
        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('sends a kill again that one refused channel swallowed, without waiting for a reconnect', async () => {
        const remote = new FakeRemote();
        const { close, newTerminal, opened } = windowOn(remote);
        const terminal = await newTerminal();
        remote.sessions.get(name(0))!.clients = [];
        remote.intercept = () => { throw new Error('(SSH) Channel open failure: open failed'); };
        close(terminal, USER_CLOSE);
        await flush();
        remote.intercept = () => undefined;

        await wait(60_000);

        expect([...remote.sessions.keys()]).toEqual([]);
        expect(opened).toEqual([]);
    });

    it('ends a session whose creation went unanswered and that no terminal came for', async () => {
        const remote = new FakeRemote();
        const { provider, opened } = windowOn(remote);
        remote.intercept = command => {
            if (command.includes('\'new-session\' \'-d\'')) {
                remote.add(name(0), { owner: ME, created: remote.now }); // it landed all the same
                throw new DeadlineError('tmux command', 8000);
            }
        };
        expect(optionsOf(await provider.provideTerminalProfile())).toEqual({});
        remote.intercept = () => undefined;

        await wait(60_000);

        expect([...remote.sessions.keys()]).toEqual([]);
        expect(opened).toEqual([]);
    });

    it('restores the terminals once it answers, without waiting for a reconnect', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, opened } = windowOn(remote, [0]);
        remote.intercept = () => { throw new DeadlineError('tmux command', 8000); };
        await provider.initialize({ awaitRevive: false });
        expect(opened).toEqual([]);

        remote.intercept = () => undefined;
        await wait(60_000);

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('stops asking a remote that stays silent, and once disposed', async () => {
        const remote = new FakeRemote();
        const { provider } = windowOn(remote, [0]);
        remote.intercept = () => { throw new Error('channel closed'); };
        await provider.initialize({ awaitRevive: false });
        await wait(3600_000);
        const asked = remote.commands.length;
        expect(asked).toBeLessThan(10);
        await wait(3600_000);
        expect(remote.commands.length).toBe(asked);

        const second = windowOn(remote, [0]);
        await second.provider.initialize({ awaitRevive: false });
        const before = remote.commands.length;
        second.provider.dispose();
        await wait(3600_000);
        expect(remote.commands.length).toBe(before);
    });

    it('offers a take-over again when the accepted one could not reach the remote', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        const offerTakeOver = vi.fn(async () => {
            remote.intercept = () => { throw new Error('channel closed'); };
            return true;
        });
        const { provider, opened } = windowOn(remote, [], { offerTakeOver });
        await provider.initialize({ awaitRevive: false });
        await flush();
        expect(opened).toEqual([]);

        remote.intercept = () => undefined;
        offerTakeOver.mockImplementation(async () => true);
        remote.sessions.get(name(0))!.clients = [remote.now];
        await provider.initialize({ awaitRevive: false });
        await flush();

        expect(offerTakeOver).toHaveBeenCalledTimes(2);
        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('costs one deadline when the list answers and the client list does not', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now - 500] });
        const { provider, show } = windowOn(remote, [1]);
        remote.intercept = async command => {
            if (!command.includes('list-sessions')) {
                await wait(8000);
                throw new DeadlineError('tmux command', 8000);
            }
        };
        show({ creationOptions: {}, processId: Promise.resolve(42), exitStatus: undefined } as unknown as import('vscode').Terminal);

        const started = Date.now();
        void provider.initialize({ awaitRevive: false });
        await provider.initialized;

        expect(Date.now() - started).toBeLessThan(9000);
    });
});

describe('switching persistent terminals off mid-flight', () => {
    it('leaves the saved mapping to the provider that replaced this one', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider, state } = windowOn(remote, [0]);
        const answered = deferred<void>();
        remote.intercept = () => answered.promise;
        const pass = provider.initialize({ awaitRevive: false });
        await flush();
        provider.dispose();
        await state.update(SLOT_MAPPING_STATE_KEY, { '0': name(0), '1': name(1) }); // its successor's
        answered.resolve();
        await pass;
        await flush();

        expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({ '0': name(0), '1': name(1) });
        expect(remote.sent('rename-session')).toEqual([]);
    });

    it('answers a request whose mapping is still being saved with a plain shell', async () => {
        const remote = new FakeRemote();
        const { provider, state } = windowOn(remote);
        const saved = deferred<void>();
        vi.spyOn(state, 'update').mockImplementation(() => saved.promise);
        const pending = provider.provideTerminalProfile();
        await wait(10);
        provider.dispose();
        saved.resolve();

        expect(optionsOf(await pending)).toEqual({});
        await flush();
        expect([...remote.sessions.keys()]).toEqual([]);
    });

    it('leaves no session behind for a New Terminal it overtook', async () => {
        const remote = new FakeRemote();
        const { provider } = windowOn(remote);
        const claimed = deferred<void>();
        remote.intercept = command => command.includes('\'new-session\' \'-d\'') ? claimed.promise : undefined;
        const pending = provider.provideTerminalProfile();
        await flush();
        provider.dispose();
        claimed.resolve();

        expect(optionsOf(await pending)).toEqual({});
        await flush();
        expect([...remote.sessions.keys()]).toEqual([]);
    });
});

describe('a late revive, answered from a plan that is seconds old', () => {
    it('reads the remote again once for a whole burst', async () => {
        const remote = new FakeRemote();
        [0, 1, 2].forEach(slot => remote.add(name(slot), { owner: ME }));
        const { provider } = windowOn(remote, [0, 1, 2]);
        const init = provider.initialize();
        await provider.initialized;
        await wait(5000);
        const before = remote.commands.length;

        const profiles = await Promise.all([0, 1, 2].map(() => provider.provideTerminalProfile()));

        expect(profiles.map(profile => targetSession(optionsOf(profile)))).toEqual([name(0), name(1), name(2)]);
        expect(remote.commands).toHaveLength(before + 1);
        await init;
    });

    it('moves on when the session\'s own tab came back during that read', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME, clients: [remote.now] }); // held by our previous pty
        remote.add(name(1), { owner: ME });
        const { provider, opened, show } = windowOn(remote, [0, 1]);
        const init = provider.initialize();
        await provider.initialized;
        await wait(5000);
        const answer = deferred<void>();
        remote.intercept = () => answer.promise;
        const pending = provider.provideTerminalProfile();
        await flush();
        const reconnected = show(terminalOn(name(0)));
        remote.intercept = () => undefined;
        answer.resolve();

        expect(targetSession(optionsOf(await pending))).toBe(name(1));
        await init;
        expect(reconnected.dispose).not.toHaveBeenCalled();
        expect(opened).toEqual([]);
    });

    it('still gives this window its own session back when the remote does not answer', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider } = windowOn(remote, [0]);
        const init = provider.initialize();
        await provider.initialized;
        await wait(5000);
        remote.intercept = () => { throw new DeadlineError('tmux command', 8000); };

        const revived = optionsOf(await provider.provideTerminalProfile());
        await init;

        expect(targetSession(revived)).toBe(name(0));
    });

    it('evicts the client on its own session only once the remote says that it still may', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME, clients: [remote.now] });
        const { provider, opened } = windowOn(remote, [0]);
        void provider.initialize();
        await provider.initialized;
        await wait(5000);
        remote.intercept = () => { throw new DeadlineError('tmux command', 8000); };

        // For all this window knows, another machine has taken the session over by now.
        expect(optionsOf(await provider.provideTerminalProfile())).toEqual({});
        await wait(1000);
        expect(opened).toEqual([]);

        remote.intercept = () => undefined;
        await wait(60_000);
        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(opened[0].shellArgs).toContain('-D');
    });

    it('does not take a slow answer for a fresh one', async () => {
        const remote = new FakeRemote();
        [0, 1].forEach(slot => remote.add(name(slot), { owner: ME }));
        let slow = false;
        const { provider } = windowOn(remote, [0, 1], {
            rawExec: async command => {
                const result = await remote.exec(command);
                await wait(slow ? 3000 : 0);
                return result;
            },
        });
        void provider.initialize();
        await provider.initialized;
        await wait(5000);
        slow = true;
        const first = provider.provideTerminalProfile();
        await wait(1000);
        Object.assign(remote.sessions.get(name(1))!, { owner: OTHER, clients: [remote.now] }); // the list left before that

        expect(targetSession(optionsOf(await first))).toBe(name(0));
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(2));
    });

    it('keeps the slot of a tab that came back during that read, whatever the read says', async () => {
        const remote = new FakeRemote();
        const session = remote.add(name(0), { owner: ME });
        let comesBack = false;
        const { provider, show } = windowOn(remote, [0], {
            rawExec: async command => {
                if (!comesBack || !command.includes('list-sessions')) {
                    return remote.exec(command);
                }
                comesBack = false;
                remote.sessions.delete(name(0));
                const result = await remote.exec(command);
                remote.sessions.set(name(0), session);
                show(terminalOn(name(0)));
                return result;
            },
        });
        void provider.initialize();
        await provider.initialized;
        await wait(5000);
        comesBack = true;
        await provider.provideTerminalProfile();

        expect(provider.mappedSlots()).toContain(0);
    });
});

describe('round trips', () => {
    it('opens a new terminal in one', async () => {
        const remote = new FakeRemote();
        const { provider } = windowOn(remote);

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));

        expect(remote.commands).toHaveLength(1);
    });

    it('goes straight past slots it learned are taken', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        remote.add(name(1), { owner: OTHER, clients: [remote.now] });
        const { provider } = windowOn(remote);

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(2));

        expect(remote.commands).toHaveLength(3); // refused on 0, the list, claimed 2
    });

    it('reconciles a window whose sessions are all there in one', async () => {
        const remote = new FakeRemote();
        [0, 1, 2].forEach(slot => remote.add(name(slot), { owner: ME }));
        const { provider, opened } = windowOn(remote, [0, 1, 2]);

        await provider.initialize({ awaitRevive: false });

        expect(opened.map(targetSession)).toEqual([name(0), name(1), name(2)]);
        expect(remote.commands).toHaveLength(1);
    });

    it('does not ask how idle another machine is when the setting makes no use of it', async () => {
        for (const handOff of ['ask', 'never'] as const) {
            const remote = new FakeRemote();
            remote.add(name(0), { owner: OTHER, clients: [remote.now - 500] });
            const { provider } = windowOn(remote, [], { handOff });

            await provider.initialize({ awaitRevive: false });

            expect(remote.sent('list-clients')).toEqual([]);
        }
    });

    it('asks nothing about a terminal that runs some other program', async () => {
        const remote = new FakeRemote();
        const { show } = windowOn(remote);

        show({ creationOptions: { shellPath: '/bin/bash' }, processId: Promise.resolve(42), exitStatus: undefined } as unknown as import('vscode').Terminal);
        await wait(5000);

        expect(remote.commands).toEqual([]);
    });
});

describe('a revived terminal whose process id comes late', () => {
    it('is recognised whenever it comes, and closing it ends its session', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME, clients: [remote.now] });
        remote.pids.set(42, name(0));
        const { provider, opened, show, close } = windowOn(remote, [0]);
        const pid = deferred<number>();
        const init = provider.initialize();
        await provider.initialized;
        const revived = show({ creationOptions: {}, processId: pid.promise, exitStatus: undefined, dispose: vi.fn() } as unknown as import('vscode').Terminal);
        await wait(5000);
        pid.resolve(42);
        await init;

        expect(opened).toEqual([]); // no second client on it, no -D under it
        close(revived, USER_CLOSE);
        remote.detach(name(0));
        await flush();
        expect(remote.killed).toEqual([name(0)]);
    });
});
