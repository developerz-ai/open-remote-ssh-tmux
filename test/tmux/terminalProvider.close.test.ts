import { describe, expect, it, vi } from 'vitest';
import { SLOT_MAPPING_STATE_KEY } from '../../src/tmux/terminalProvider';
import { buildEndSessionsCommand } from '../../src/tmux/endSessions';
import { allEnded, fakeExec, FakeRemote, fakeState, flush, type LaunchOptions, makeProvider, ME, name, optionsOf, row, targetSession, useVirtualTime, wait } from './providerHarness';

// What a closed terminal means for its session, and closes that race everything else. The rest of the
// provider's contract is in the sibling `terminalProvider.*.test.ts` files.

useVirtualTime();

describe('live terminal close wiring (onDidOpenTerminal / onDidCloseTerminal)', () => {
    // Regression coverage for a real 09-verify bug: freeing a slot was unit-tested, but
    // nothing ever did it on a real VS Code close event — extension.ts never wired
    // `vscode.window.onDidCloseTerminal`. So closing and reopening a terminal
    // within one window session never freed a slot: every "New Terminal" after a
    // close minted a brand-new, ever-growing session instead of reattaching the
    // one just detached (found live: 5 open/kill cycles -> 5 distinct sessions on
    // the remote, not 1 reused slot). The fix correlates a live `vscode.Terminal`
    // back to its slot via the session name baked into `shellArgs` at open time.
    it('handleTerminalOpened + handleTerminalClosed round-trip frees the slot for reuse', async () => {
        const { provider } = makeProvider();
        const profile = await provider.provideTerminalProfile(); // slot 0
        const fakeTerminal = { creationOptions: optionsOf(profile) } as unknown as import('vscode').Terminal;

        provider.handleTerminalOpened(fakeTerminal);
        provider.handleTerminalClosed(fakeTerminal);
        await flush(); // the remote confirms that its session ended too

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    it('ignores a terminal that is not one of ours (no shellArgs / foreign session)', () => {
        const { provider } = makeProvider();
        const foreign = { creationOptions: { shellPath: '/bin/bash' } } as unknown as import('vscode').Terminal;
        expect(() => provider.handleTerminalOpened(foreign)).not.toThrow();
        expect(() => provider.handleTerminalClosed(foreign)).not.toThrow();
    });

    it('closing an unopened/unknown terminal is a no-op (does not free an unrelated slot)', async () => {
        const { provider } = makeProvider();
        await provider.provideTerminalProfile(); // slot 0
        const unknown = { creationOptions: { shellPath: 'tmux', shellArgs: [] } } as unknown as import('vscode').Terminal;

        provider.handleTerminalClosed(unknown);

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1)); // 0 still open
    });
});

describe('explicit close kills the session (no invisible leftovers)', () => {
    // A terminal the user explicitly closes must leave nothing behind. The previous
    // design "tombstoned" the slot instead: the slot was excluded from restore AND
    // adoption while its tmux session went on running on the remote forever — reachable
    // by nothing, visible to no one, surviving every reload. That is precisely the zombie
    // this fork promises never to create, and it shipped. Observed in the field:
    //
    //   tmux slot 2: mapped=yes tombstoned=yes open=no attached=no windows=1
    //       -> skip (user-closed (tombstoned))
    //
    // with `code-bcb9aa492263-2` still alive in `tmux ls`, holding a live shell the user
    // could not get back — reported as "1 lost". Close now means kill, which is also what
    // closing a terminal means in stock open-remote-ssh; nothing survives to be skipped,
    // so the tombstone concept is gone entirely.

    /** Every `kill-session` command the provider issued. */
    const kills = (exec: ReturnType<typeof fakeExec>): string[] =>
        exec.mock.calls.map(c => c[0]).filter(c => c.includes('kill-session'));

    /** Open slot 0 and hand back a `Terminal` double closed for `reason`. */
    async function openThenClose(reason: number | undefined, over: Parameters<typeof makeProvider>[0] = {}) {
        const made = makeProvider(over);
        const profile = await made.provider.provideTerminalProfile(); // slot 0
        const term = {
            creationOptions: optionsOf(profile),
            exitStatus: reason === undefined ? undefined : { code: undefined, reason },
        } as unknown as import('vscode').Terminal;
        made.provider.handleTerminalOpened(term);
        made.provider.handleTerminalClosed(term);
        await flush();
        return made;
    }

    it('kills the tmux session when the user closes the terminal (reason 3)', async () => {
        const { exec, provider, state } = await openThenClose(3);

        expect(kills(exec)).toEqual([buildEndSessionsCommand([{ name: name(0), owner: ME }])]);
        // The mapping goes with it: leaving it would make the next reload try to restore a
        // session that no longer exists, costing a pointless has-session round-trip.
        expect(provider.mappedSlots()).toEqual([]);
        expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({});
    });

    // `onDidCloseTerminal` fires on *disposal*, for four distinct reasons — the
    // `TerminalExitReason` enum (upstream VS Code 1.71+): Unknown=0, Shutdown=1
    // "the window closed/reloaded", Process=2 "the shell process exited", User=3.
    // Only User is the user closing the terminal. Killing on Shutdown would destroy a
    // running Claude Code task every time the window closes — the exact opposite of what
    // this fork is for.
    it.each([
        [1, 'window shutdown/reload'],
        [2, 'shell process exit'],
        [0, 'unknown'],
    ])('never kills when the terminal closed for reason %i (%s)', async (reason) => {
        // The session is still there afterwards (only the user's close may end it).
        const remote = new FakeRemote();
        const { provider } = await openThenClose(reason, { rawExec: remote.exec });

        expect(remote.killed).toEqual([]);
        expect([...remote.sessions.keys()]).toEqual([name(0)]);
        expect(provider.mappedSlots()).toEqual([0]); // still restorable on the next connect
    });

    // engines.vscode is ^1.70.2 and `exitStatus.reason` only exists from 1.71. On an older
    // host the close reason is unknowable, and the two possible mistakes are not
    // symmetric: wrongly keeping a session costs one stale terminal that the next reload
    // re-attaches, wrongly killing one destroys work that cannot be recovered. Keep it.
    it('never kills when the host reports no exit status at all (VS Code < 1.71)', async () => {
        const remote = new FakeRemote();
        const { provider } = await openThenClose(undefined, { rawExec: remote.exec });

        expect(remote.killed).toEqual([]);
        expect([...remote.sessions.keys()]).toEqual([name(0)]);
        expect(provider.mappedSlots()).toEqual([0]);
    });

    it('frees the slot for reuse after an explicit close', async () => {
        const { provider } = await openThenClose(3);
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    it('survives a kill that fails on the remote without breaking the close path', async () => {
        // The session outliving a failed kill is the acceptable outcome: reconcile has no
        // tombstone to consult any more, so the next reload simply re-attaches it and the
        // user can see (and close) it again. Silently swallowing the failure is what must
        // not happen to the rest of the close handling.
        const exec = vi.fn(async (command: string) => {
            if (command.includes('kill-session')) {
                throw new Error('channel closed');
            }
            return { stdout: '', stderr: '' };
        }) as unknown as ReturnType<typeof fakeExec>;
        const { provider } = await openThenClose(3, { exec });

        expect(provider.mappedSlots()).toEqual([]);
    });

    it('restores a mapped detached slot on reload even after an earlier user close', async () => {
        // The regression this whole change exists to prevent: a slot the user once closed
        // must never become permanently unreachable while its session is still alive.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(provider.mappedSlots()).toEqual([0]);
    });

    it('adopts a live detached orphan left behind by a previous version\'s tombstone', async () => {
        // Upgrade path for anyone already carrying the shipped bug: 1.0.5 persisted
        // `tmux.tombstonedSlots.v1`, and those slots are exactly the sessions stranded on
        // the remote. Reading the key at all would keep them stranded, so it is gone —
        // the orphan is adopted like any other, and the stale key is cleared on persist.
        const state = fakeState({ 'tmux.tombstonedSlots.v1': [1] });
        const exec = fakeExec({ list: [row(name(1), false)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(1)]);
        expect(provider.mappedSlots()).toEqual([1]);
        expect(state.get('tmux.tombstonedSlots.v1')).toBeUndefined();
    });
});

describe('races', () => {
    // R1. VS Code reviving several terminals asks for several profiles at once. Allocation
    // read the free slot, then AWAITED a remote probe before recording the claim — so two
    // concurrent calls both read "0 is free", both awaited, and both took slot 0. Two
    // terminals on one tmux session: shared view, mirrored keystrokes. The window between
    // choosing a slot and claiming it has to contain no await at all.
    it('gives concurrent profile requests distinct slots', async () => {
        const { provider } = makeProvider();

        const profiles = await Promise.all([
            provider.provideTerminalProfile(),
            provider.provideTerminalProfile(),
            provider.provideTerminalProfile(),
        ]);

        const slots = profiles.map(p => targetSession(optionsOf(p)));
        expect(new Set(slots).size).toBe(3);
        expect(slots.sort()).toEqual([name(0), name(1), name(2)].sort());
    });

    it('gives concurrent revive requests distinct queued sessions', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const exec = fakeExec({ list: [row(name(0), false), row(name(1), false)], existing: [name(0), name(1)] });
        const { provider } = makeProvider({ state, exec, reviveGraceMs: 50 });

        const init = provider.initialize();
        const profiles = await Promise.all([
            provider.provideTerminalProfile(),
            provider.provideTerminalProfile(),
        ]);
        await init;

        expect(new Set(profiles.map(p => targetSession(optionsOf(p)))).size).toBe(2);
    });

    // R2. Closing a terminal kills its session, but the close handler is synchronous so the
    // kill is in flight when it returns — and the slot is free again immediately. Open a new
    // terminal fast enough and `new-session -A` on the reused name races the `kill-session`
    // still travelling to the remote. Lose that race and the brand-new terminal's session is
    // destroyed under it. A slot with a kill in flight is not free yet.
    it('does not reuse a slot whose kill is still in flight', async () => {
        let releaseKill!: () => void;
        const killGate = new Promise<void>(res => { releaseKill = res; });
        const exec = vi.fn(async (command: string) => {
            if (command.includes('kill-session')) {
                await killGate;
            }
            return { stdout: '', stderr: '' };
        }) as unknown as ReturnType<typeof fakeExec>;
        const { provider } = makeProvider({ exec });

        const profile = await provider.provideTerminalProfile(); // slot 0
        const term = {
            creationOptions: optionsOf(profile),
            exitStatus: { code: undefined, reason: 3 },
        } as unknown as import('vscode').Terminal;
        provider.handleTerminalOpened(term);
        provider.handleTerminalClosed(term); // kill starts, does not finish
        await flush();

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));

        releaseKill();
        await flush();
    });

    it('does not re-open a session the user just closed while its kill is in flight', async () => {
        // A reconnect (or settings change) re-plans while the kill is still travelling: the
        // list still shows the session, detached and unmapped, which reads as an orphan to
        // adopt. Re-opening it brings back the tab the user closed — empty, if `-A` lands
        // after the kill.
        let releaseKill!: () => void;
        const killGate = new Promise<void>(res => { releaseKill = res; });
        const remote = new FakeRemote();
        remote.intercept = command => command.includes('kill-session') ? killGate : undefined;
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ rawExec: remote.exec, opened });

        const profile = await provider.provideTerminalProfile(); // slot 0
        const term = {
            creationOptions: optionsOf(profile),
            exitStatus: { code: undefined, reason: 3 },
        } as unknown as import('vscode').Terminal;
        provider.handleTerminalOpened(term);
        provider.handleTerminalClosed(term); // kill starts, does not finish
        await provider.initialize({ awaitRevive: false });

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);

        releaseKill();
        await flush();
    });

    it('frees the slot again once the kill has landed', async () => {
        // The guard must be temporary: a slot held forever by a completed kill would push
        // every later terminal to a higher number for the life of the window.
        const { provider } = makeProvider();
        const profile = await provider.provideTerminalProfile(); // slot 0
        const term = {
            creationOptions: optionsOf(profile),
            exitStatus: { code: undefined, reason: 3 },
        } as unknown as import('vscode').Terminal;
        provider.handleTerminalOpened(term);
        provider.handleTerminalClosed(term);
        await flush();

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    it('keeps the slot of a session it could not end to itself, and frees it once that worked', async () => {
        let failing = true;
        const exec = vi.fn(async (command: string) => {
            if (command.includes('kill-session')) {
                if (failing) {
                    throw new Error('channel closed');
                }
                return { stdout: allEnded(command), stderr: '' };
            }
            return { stdout: '', stderr: '' };
        }) as unknown as ReturnType<typeof fakeExec>;
        const { provider } = makeProvider({ exec });
        const profile = await provider.provideTerminalProfile();
        const term = {
            creationOptions: optionsOf(profile),
            exitStatus: { code: undefined, reason: 3 },
        } as unknown as import('vscode').Terminal;
        provider.handleTerminalOpened(term);
        provider.handleTerminalClosed(term);
        await flush();

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
        failing = false;
        await wait(5100); // when the kill is sent again
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    // R3. Every mutation persists the whole derived record. Two overlapping writes can land
    // out of order, leaving workspaceState holding the older snapshot — and that record is
    // the only thing telling the next window which session belongs to which slot.
    it('persists slot state in order under concurrent writes', async () => {
        const writes: Array<Record<string, string>> = [];
        const state = {
            keys: (): string[] => [],
            get: (_key: string, def?: unknown): unknown => def,
            update: async (key: string, value: unknown): Promise<void> => {
                if (key === SLOT_MAPPING_STATE_KEY) {
                    // Invert the natural completion order: an unserialised implementation
                    // lets the earlier, smaller snapshot land last.
                    const delay = 20 - writes.length * 10;
                    await new Promise(res => setTimeout(res, Math.max(delay, 0)));
                    writes.push(value as Record<string, string>);
                }
            },
        };
        const { provider } = makeProvider({ state });

        await Promise.all([
            provider.provideTerminalProfile(),
            provider.provideTerminalProfile(),
        ]);
        await flush();

        expect(Object.keys(writes[writes.length - 1])).toHaveLength(2); // newest snapshot wins
    });
});

describe('close without a user reason (05 g)', () => {
    async function openThenClose(reason: number | undefined, list: string[]) {
        const exec = fakeExec();
        const made = makeProvider({ exec });
        const profile = await made.provider.provideTerminalProfile(); // slot 0, list empty
        exec.mockImplementation(async (command: string) => command.includes('list-sessions')
            ? { stdout: list.join('\n'), stderr: '', code: 0 }
            : { stdout: '', stderr: '', code: 0 });
        const term = {
            creationOptions: optionsOf(profile),
            exitStatus: reason === undefined ? undefined : { code: 0, reason },
        } as unknown as import('vscode').Terminal;
        made.provider.handleTerminalOpened(term);
        made.provider.handleTerminalClosed(term);
        await flush();
        await flush();
        return { ...made, exec };
    }

    it('an absent reason (VS Code < 1.71) never kills, and is logged as unknown', async () => {
        const { exec, log } = await openThenClose(undefined, [row(name(0), false)]);

        expect(exec.mock.calls.some(call => call[0].includes('kill-session'))).toBe(false);
        expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('slot 0 closed (unknown)'));
    });

    it('says the session was kept only when it is still there', async () => {
        const { log, provider } = await openThenClose(2, [row(name(0), false)]);

        expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('session kept'));
        expect(provider.mappedSlots()).toEqual([0]);
    });

    it('says the session ended — and forgets it — when the shell exit took it down', async () => {
        const { log, provider } = await openThenClose(2, []);

        expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('session ended'));
        expect(log.trace).not.toHaveBeenCalledWith(expect.stringContaining('session kept'));
        expect(provider.mappedSlots()).toEqual([]);
    });
});

describe('dispose (05 b: the layer is switched off at runtime)', () => {
    it('opens nothing after dispose, even with a restore still queued', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 30, reviveDeadlineMs: 60 });

        const init = provider.initialize();
        await provider.initialized;
        provider.dispose();
        await init;

        expect(opened).toEqual([]);
    });

    it('a profile requested after dispose is a plain shell', async () => {
        const { provider } = makeProvider();
        provider.dispose();

        expect(optionsOf(await provider.provideTerminalProfile())).toEqual({});
    });
});
