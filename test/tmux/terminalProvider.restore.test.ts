import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeadlineError } from '../../src/common/deadline';
import { createRemoteExec } from '../../src/tmux/remoteExec';
import { SLOT_MAPPING_STATE_KEY } from '../../src/tmux/terminalProvider';
import { buildRenameSession, sessionName } from '../../src/tmux/tmuxSession';
import { CWD, deferred, type ExecResult, fakeExec, fakeState, hasReply, hasTargets, HOST, type LaunchOptions, makeProvider, ME, name, optionsOf, OTHER, owned, row, targetSession, useVirtualTime, WS } from './providerHarness';

// Reconcile: what a connect restores, adopts, prunes and keeps, and what it asks the remote. The rest of the
// provider's contract is in the sibling `terminalProvider.*.test.ts` files.

useVirtualTime();

describe('restore mapping (per client, on reload)', () => {
    it('re-attaches mapped slots whose session survives and prunes the dead', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '2': name(2) } });
        const exec = fakeExec({ existing: [name(0)] }); // has-session: 0 present, 2 gone
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]); // only slot 0 re-opened
        expect(provider.mappedSlots()).toEqual([0]);          // slot 2 pruned
        expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({ '0': name(0) });
    });

    // THE FIELD BUG (fixed): "attached" was read as "another machine holds this", so
    // restore was skipped and the user got a brand-new empty terminal while their real work
    // sat in a session they could no longer see. VS Code keeps a closed window's pty alive
    // for its reconnection grace (3h by default), so OUR OWN tmux client stays attached long
    // after the window is gone. The owner tag says so — reclaiming it with `-D` (which evicts
    // the stale client and leaves the pane's process running) is taking back what is ours.
    // Observed live as session `code-8282129a2247-0` running htop, orphan client stale by 158s.
    it('reclaims a slot our own (stale) client holds', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [owned(name(0), true, ME)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]); // re-attached, not abandoned
        expect(opened[0].shellArgs).toContain('-D');          // evicting the stale client
        expect(provider.mappedSlots()).toEqual([0]);
    });

    // The no-steal invariant, unchanged and now stated precisely: it is about sessions
    // this machine does NOT own. An attached session absent from our mapping belongs to
    // another client, and re-attaching would mirror keystrokes into their live terminal.
    it('never touches an attached session this client does not own (no steal)', async () => {
        const state = fakeState({}); // nothing mapped — this session is not ours
        const exec = fakeExec({ list: [row(name(0), true)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened });

        await provider.initialize();

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    // A plain restore must never carry `-D` — evicting a client is reserved for the
    // reclaim path, so an ordinary reattach can't kick a second machine off by accident.
    it('does not pass -D when re-attaching a detached session', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(opened[0].shellArgs).not.toContain('-D');
    });
});

describe('reconnect re-reconcile (initialize is idempotent, no duplicate tab)', () => {
    // A transient SSH reconnect re-fires resolve-success on the *same* extension
    // host, so extension.ts calls initialize() again ("refresh provider state"). A
    // slot already backing an open terminal in this window must not spawn a second,
    // mirrored tab: reopen() skips slots already in openSlots, so only genuinely-not-
    // open survivors/orphans are (re)opened on the second pass.
    it('does not re-open an already-open survivor when initialize() runs again', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened });

        await provider.initialize(); // first connect: restore slot 0 (opens once)
        await provider.initialize(); // reconnect: reconcile again — must not re-open

        expect(opened.map(targetSession)).toEqual([name(0)]); // opened exactly once
        expect(provider.mappedSlots()).toEqual([0]);
    });
});

describe('adoption (hand-off / reconciliation)', () => {
    it('re-attaches mapped, adopts detached-unmapped, leaves another client\'s attached', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({
            list: [row(name(0), false), row(name(1), false), row(name(2), true)],
            existing: [name(0)], // mapped slot 0's session still exists
        });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened });

        await provider.initialize();

        const openedSessions = opened.map(targetSession);
        expect(openedSessions).toContain(name(0)); // slot 0 re-attached (mapped)
        expect(openedSessions).toContain(name(1)); // slot 1 adopted (detached, unmapped)
        expect(openedSessions).not.toContain(name(2)); // slot 2 left (attached elsewhere)
        expect(provider.mappedSlots()).toEqual([0, 1]);
    });

    // Previously asserted that a zero-window session is left to the reaper. That input
    // cannot occur: tmux destroys a session when its last window closes, so `list-sessions`
    // never reports `#{session_windows}` below 1 — verified against real tmux 3.4 across
    // every session state reproducible on a live server, including sessions whose shell had
    // exited. The old expectation therefore pinned behaviour for an impossible input while
    // reading as though it covered a real corpse case. Adoption is the correct handling of
    // the input regardless: attaching an (impossible) empty session is harmless, whereas the
    // guard re-imported a predicate already proven dead once in the reap decision.
    it('adopts a detached session regardless of window count (zero-window cannot occur)', async () => {
        const exec = fakeExec({ list: [row(name(1), false, 0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ exec, opened });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(1)]);
        expect(provider.mappedSlots()).toEqual([1]);
    });
});

describe('readMapping (malformed persisted state, defensive parsing)', () => {
    // The constructor loads the persisted slot->sessionName mapping through
    // `readMapping`, which must tolerate a hand-edited or corrupted
    // workspaceState blob (bad key, bad value) by dropping just the bad entry
    // rather than throwing or resurrecting garbage slots.
    it('drops a non-numeric key, a negative slot, a non-integer slot, and a non-string value; keeps the valid entry', async () => {
        const state = fakeState({
            [SLOT_MAPPING_STATE_KEY]: {
                'x': name(9),
                '-1': name(9),
                '1.5': name(9),
                '0': 42,
                '3': name(3),
            },
        });
        const exec = fakeExec({ existing: [name(3)] });
        const { provider } = makeProvider({ state, exec });

        await provider.initialize();

        expect(provider.mappedSlots()).toEqual([3]);
    });

    it('treats a completely empty/missing persisted mapping as no survivors, without throwing', async () => {
        const { provider } = makeProvider({ state: fakeState({}) });
        expect(() => provider.mappedSlots()).not.toThrow();
        expect(provider.mappedSlots()).toEqual([]);
    });
});

describe('has-session verdicts (prune only on a confirmed absence)', () => {
    // Existence is read from tmux's exit status AND message (`classifyTmuxFailure`). Every
    // phrasing tmux actually uses for "not there" must prune the mapping; anything that only
    // says "could not ask" — or that client and server disagree — must keep it, because the
    // mapping is the only client-local record of which session belongs to which slot.
    const mappedState = () => fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
    const answering = (code: number, message: string) => vi.fn(async (command: string): Promise<ExecResult> =>
        command.includes('has-session')
            ? hasReply(command, () => ({ code, message }))
            : { stdout: '', stderr: '' });

    it.each([
        `can't find session: placeholder`,
        `no server running on /tmp/tmux-1000/default`,
        `error connecting to /tmp/tmux-1000/default (No such file or directory)`,
    ])('prunes a mapped slot whose has-session reports: %s', async (message) => {
        const { provider } = makeProvider({ state: mappedState(), exec: answering(1, message) });

        await provider.initialize();

        expect(provider.mappedSlots()).toEqual([]); // pruned, not kept as a false survivor
    });

    it.each([
        ['unreachable', `error connecting to /tmp/tmux-1000/default (Permission denied)`],
        ['unreachable', ''],
        ['incompatible', 'protocol version mismatch (client 8, server 7)'],
    ])('keeps the mapping (and opens nothing) on an %s answer: %j', async (_verdict, message) => {
        const state = mappedState();
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, opened, exec: answering(1, message) });

        await provider.initialize();

        expect(provider.mappedSlots()).toEqual([0]);
        expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({ '0': name(0) });
        expect(opened).toEqual([]);
    });

    it('keeps the mapping when a slot\'s answer line never came back', async () => {
        const exec = vi.fn(async (command: string): Promise<ExecResult> =>
            command.includes('has-session') ? { stdout: 'banner only\n', stderr: '' } : { stdout: '', stderr: '' });
        const { provider } = makeProvider({ state: mappedState(), exec });

        await provider.initialize();

        expect(provider.mappedSlots()).toEqual([0]);
    });
});

describe('reconcile cost (two remote round-trips at most, however many slots)', () => {
    it('asks about every mapped slot the list does not show in ONE batched has-session call', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1), '2': name(2), '3': name(3) } });
        const exec = fakeExec({
            list: [0, 1].map(slot => row(name(slot), false)),
            existing: [name(0), name(1), name(3)],
        });
        const { provider } = makeProvider({ state, exec });

        await provider.initialize();

        const commands = exec.mock.calls.map(c => c[0]);
        expect(commands.filter(c => c.includes('has-session'))).toHaveLength(1);
        expect(hasTargets(commands.find(c => c.includes('has-session'))!)).toEqual([name(2), name(3)]);
        expect(commands).toHaveLength(2); // list + batched has
        expect(provider.mappedSlots()).toEqual([0, 1, 3]); // only the confirmed-absent slot pruned
    });

    it('skips the has-session round-trip entirely when nothing needs confirming', async () => {
        const exec = fakeExec();
        const { provider } = makeProvider({ exec });

        await provider.initialize();

        expect(exec.mock.calls.map(c => c[0]).filter(c => c.includes('has-session'))).toEqual([]);
    });
});

describe('probe failures must not be read as "the session is gone"', () => {
    // `refreshRemote` already refuses to treat an empty list-sessions as proof of absence,
    // because the probe degrades to "no sessions" when the channel fails — one blip would
    // otherwise wipe every mapping. The narrower `has-session` probe that settles existence
    // had the opposite habit: it caught the exec rejection and reported "gone", so the exact
    // blip the first guard was written to survive still pruned the whole mapping one slot at
    // a time. A mapping is client-local and is the only record of which session belongs to
    // which slot; losing it strands live work behind an adoption that may never happen.

    it('keeps the mapping when the existence probe cannot be delivered', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = vi.fn(async (command: string): Promise<ExecResult> => {
            if (command.includes('has-session')) {
                throw new Error('channel closed');
            }
            return { stdout: '', stderr: '' }; // list-sessions degrades to "saw nothing"
        }) as unknown as ReturnType<typeof fakeExec>;
        const { provider } = makeProvider({ state, exec, reviveGraceMs: 0 });

        await provider.initialize();

        expect(provider.mappedSlots()).toEqual([0]);
        expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({ '0': name(0) });
    });

    it('still prunes when the probe is delivered and answers "no such session"', async () => {
        // The distinction has to cut both ways, or a genuinely dead mapping lives forever and
        // every reconnect spawns a terminal onto nothing.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [], existing: [] }); // reachable, session absent
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 0 });

        await provider.initialize();

        expect(provider.mappedSlots()).toEqual([]);
        expect(opened).toEqual([]);
    });

    it('does not queue a restore for a slot whose existence is unknown', async () => {
        // Keeping the mapping is right; opening a terminal onto a session we could not
        // confirm is not — `-A` would silently create an empty new one under that name.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = vi.fn(async (command: string) => {
            if (command.includes('has-session')) {
                throw new Error('channel closed');
            }
            return { stdout: '', stderr: '' };
        }) as unknown as ReturnType<typeof fakeExec>;
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 0 });

        await provider.initialize();

        expect(opened).toEqual([]);
    });
});

// Bug D. Every remote call is bounded by one deadline, but a reconcile against a hung remote
// used to make three of them in a row (legacy list, list, has-session) and New Terminal waited
// behind all three and then made a fourth: a plain shell after 32 s (EDH row 24).
describe('a hung remote costs one deadline, not one per call', () => {
    const DEADLINE_MS = 8000;
    const LEGACY = { hostKey: 'myvps', workspaceKey: '/home/user/proj/' };
    const ctx = { hostKey: HOST, workspaceKey: WS, cwd: CWD, legacy: [LEGACY] };
    const hung = () => createRemoteExec(() => new Promise(() => { /* never settles */ }), DEADLINE_MS);

    afterEach(() => {
        vi.useRealTimers();
    });

    it('a reconcile gives up after the first deadline, keeping every mapping', async () => {
        vi.useFakeTimers();
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const { provider } = makeProvider({ ctx, state, rawExec: hung() });

        let settled = false;
        void provider.initialize().then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(DEADLINE_MS + 100);

        expect(settled).toBe(true);
        expect(provider.mappedSlots()).toEqual([0]);
    });

    it('New Terminal during that reconcile is a plain shell after one deadline', async () => {
        vi.useFakeTimers();
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const { provider, log } = makeProvider({ ctx, state, rawExec: hung() });

        void provider.initialize();
        let answer: LaunchOptions | undefined;
        void provider.provideTerminalProfile().then(profile => { answer = optionsOf(profile); });
        await vi.advanceTimersByTimeAsync(DEADLINE_MS + 100);

        expect(answer).toEqual({});
        expect(log.info.mock.calls.some(([line]) => /did not answer in time/.test(String(line)))).toBe(true);
    });

    it('lists the remote once per reconcile when there is nothing legacy to rename', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const { provider } = makeProvider({ ctx, state, exec });

        await provider.initialize({ awaitRevive: false });

        expect(exec.mock.calls.filter(([command]) => command.includes('list-sessions'))).toHaveLength(1);
    });
});

describe('overlapping reconciles (05 d: a reconnect inside the revive window)', () => {
    // A reconnect re-plans while the first pass is still holding its restore queue open for
    // VS Code's revive (up to ~12 s). Running the two passes concurrently let the second
    // plan() clear the first's queue — so a revive arriving next found nothing and minted a
    // NEW session (the 1.0.8/1.0.9 duplicate) — and let the first pass's cleanup wipe the
    // reservations the second had just made. Passes now run one after the other.

    it('keeps the restore queue intact and mints no slot twice', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const exec = fakeExec({ list: [row(name(0), false), row(name(1), false)], existing: [name(0), name(1)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 30, reviveDeadlineMs: 300, reviveQuietMs: 30 });

        const first = provider.initialize();
        await provider.initialized;
        const second = provider.initialize({ awaitRevive: false }); // the reconnect
        const revivedProfile = await provider.provideTerminalProfile(); // VS Code's revive, late
        await Promise.all([first, second]);

        expect(targetSession(optionsOf(revivedProfile))).toBe(name(0));
        // Slot 1 opened once, by whichever pass drained it — never twice, never a new slot.
        expect(opened.map(targetSession)).toEqual([name(1)]);
        expect(provider.mappedSlots()).toEqual([0, 1]);
    });

    it('does not let a reconnect\'s pass run while the first is still planning (deferred exec)', async () => {
        const gate = deferred<void>();
        const lists: number[] = [];
        let calls = 0;
        const rawExec = async (command: string) => {
            if (command.includes('list-sessions')) {
                lists.push(++calls);
                if (calls === 1) {
                    await gate.promise; // the first plan is stuck on the remote
                }
                return { stdout: row(name(0), false), stderr: '', code: 0 };
            }
            if (command.includes('has-session')) {
                return { ...hasReply(command, () => ({ code: 0 })), code: 0 };
            }
            return { stdout: '', stderr: '', code: 0 };
        };
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, rawExec, opened });

        const first = provider.initialize({ awaitRevive: false });
        const second = provider.initialize({ awaitRevive: false });
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(lists).toEqual([1]); // the second pass waits its turn
        gate.resolve();
        await Promise.all([first, second]);

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('coalesces a storm of reconnects into one follow-up pass', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const { provider } = makeProvider({ state, exec, reviveGraceMs: 20 });

        const passes = [provider.initialize(), provider.initialize({ awaitRevive: false }), provider.initialize({ awaitRevive: false }), provider.initialize({ awaitRevive: false })];
        await Promise.all(passes);

        // The first pass's plan and its pre-drain re-read (it waited on a revive), then ONE
        // follow-up plan; the reconnects' passes do not wait, so they do not re-read.
        const lists = exec.mock.calls.filter(call => call[0].includes('list-sessions')).length;
        expect(lists).toBe(3);
    });

    it('a pass that fails does not wedge the next one', async () => {
        let fail = true;
        const rawExec = async (command: string) => {
            if (command.includes('list-sessions') && fail) {
                fail = false;
                throw new Error('channel closed');
            }
            return { stdout: '', stderr: '', code: 0 };
        };
        const { provider } = makeProvider({ rawExec });

        await provider.initialize({ awaitRevive: false });
        await expect(provider.initialize({ awaitRevive: false })).resolves.toBeUndefined();
    });
});

describe('legacy identity adoption (05 c: alias-keyed sessions move to the canonical name)', () => {
    // Before 05 the session hash was keyed on the alias as typed and the raw folder path.
    // The canonical identity hashes differently, so without adoption an upgrade would leave
    // every running session under a name nothing looks up any more.
    const LEGACY = { hostKey: 'myvps', workspaceKey: '/home/user/proj/' };
    const legacy = (slot: number): string => sessionName(LEGACY.hostKey, LEGACY.workspaceKey, slot);
    const ctx = { hostKey: HOST, workspaceKey: WS, cwd: CWD, legacy: [LEGACY] };

    /** A fake remote whose sessions really get renamed, so a second pass sees the result. */
    function renamingExec(initial: string[]) {
        const rows = new Map(initial.map(line => [line.split(' ')[0], line]));
        return vi.fn(async (command: string): Promise<ExecResult> => {
            if (command.includes('list-sessions')) {
                return { stdout: [...rows.values()].join('\n'), stderr: '', code: 0 };
            }
            const rename = /rename-session -t ='([^']*)' '([^']*)'/.exec(command);
            if (rename) {
                const line = rows.get(rename[1]);
                if (!line) {
                    return { stdout: '', stderr: `can't find session: ${rename[1]}`, code: 1 };
                }
                rows.delete(rename[1]);
                rows.set(rename[2], line.replace(rename[1], rename[2]));
                return { stdout: '', stderr: '', code: 0 };
            }
            if (command.includes('has-session')) {
                return hasReply(command, target => rows.has(target) ? { code: 0 } : { code: 1, message: `can't find session: ${target}` });
            }
            return { stdout: '', stderr: '', code: 0 };
        });
    }
    const renames = (exec: ReturnType<typeof renamingExec>): string[] =>
        exec.mock.calls.map(call => call[0]).filter(command => command.includes('rename-session'));

    it('renames a detached legacy session to the same canonical slot and restores it', async () => {
        const exec = renamingExec([row(legacy(0), false)]);
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': legacy(0) } });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ ctx, exec, state, opened });

        await provider.initialize({ awaitRevive: false });

        expect(renames(exec)).toEqual([buildRenameSession(legacy(0), name(0))]);
        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({ '0': name(0) });
    });

    it('adopts once: a later pass renames nothing', async () => {
        const exec = renamingExec([row(legacy(0), false)]);
        const { provider } = makeProvider({ ctx, exec });

        await provider.initialize({ awaitRevive: false });
        await provider.initialize({ awaitRevive: false });

        expect(renames(exec)).toHaveLength(1);
    });

    it('moves to the next free canonical slot when the same slot is already taken', async () => {
        const exec = renamingExec([row(name(0), false), row(legacy(0), false)]);
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ ctx, exec, opened });

        await provider.initialize({ awaitRevive: false });

        expect(renames(exec)).toEqual([buildRenameSession(legacy(0), name(1))]);
        expect(opened.map(targetSession).sort()).toEqual([name(0), name(1)]);
    });

    it('never touches a legacy session another machine\'s client is on — and retries later', async () => {
        const exec = renamingExec([owned(legacy(0), true, OTHER)]);
        const { provider } = makeProvider({ ctx, exec });

        await provider.initialize({ awaitRevive: false });
        expect(renames(exec)).toEqual([]);

        // The other machine let go; the next pass adopts it.
        exec.mockClear();
        const free = renamingExec([owned(legacy(0), false, OTHER)]);
        exec.mockImplementation(free);
        await provider.initialize({ awaitRevive: false });
        expect(renames(exec)).toEqual([buildRenameSession(legacy(0), name(0))]);
    });

    it('adopts our own still-attached legacy session (the reload reconnected its pty) without a second tab', async () => {
        const exec = renamingExec([owned(legacy(0), true, ME)]);
        const opened: LaunchOptions[] = [];
        // The reconnected pty still carries the legacy name in its argv.
        const legacyTerminal = { creationOptions: { shellArgs: ['new-session', '-A', '-s', legacy(0)] }, dispose: vi.fn() } as unknown as import('vscode').Terminal;
        const { provider } = makeProvider({ ctx, exec, opened, listTerminals: () => [legacyTerminal] });

        await provider.initialize({ awaitRevive: false });

        expect(renames(exec)).toEqual([buildRenameSession(legacy(0), name(0))]);
        expect(opened).toEqual([]); // that tab IS slot 0 now
        expect(provider.mappedSlots()).toEqual([0]);
        // And it is recognised when VS Code reports it opening.
        provider.handleTerminalOpened(legacyTerminal);
        expect(legacyTerminal.dispose).not.toHaveBeenCalled();
    });

    it('retries a rename tmux refused, and spends one deadline on a remote that hangs, not one per session', async () => {
        const rows = [row(legacy(0), false), row(legacy(1), false), row(legacy(2), false)];
        const exec = renamingExec(rows);
        const { provider, opened } = makeProvider({ ctx, exec });
        const answer = exec.getMockImplementation()!;
        exec.mockImplementation(async command => command.includes('rename-session')
            ? { stdout: '', stderr: 'protocol version mismatch (client 8, server 7)', code: 1 }
            : answer(command));
        await provider.initialize({ awaitRevive: false });
        expect(renames(exec)).toHaveLength(3);
        expect(opened).toEqual([]);

        exec.mockClear();
        exec.mockImplementation(async command => {
            if (command.includes('rename-session')) {
                await new Promise(res => setTimeout(res, 8000));
                throw new DeadlineError('tmux command', 8000);
            }
            return answer(command);
        });
        await provider.initialize({ awaitRevive: false });
        expect(renames(exec)).toHaveLength(1);

        exec.mockClear();
        exec.mockImplementation(answer);
        await provider.initialize({ awaitRevive: false });
        expect(renames(exec)).toHaveLength(3);
        expect(opened.map(targetSession)).toEqual([name(0), name(1), name(2)]);
    });

    it('a legacy session that vanished before the rename is not recreated', async () => {
        const exec = renamingExec([row(legacy(0), false)]);
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': legacy(0) } });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ ctx, exec, state, opened });
        exec.mockImplementation(async (command: string) => {
            if (command.includes('list-sessions')) {
                return { stdout: command.includes('rename') ? '' : row(legacy(0), false), stderr: '', code: 0 };
            }
            if (command.includes('rename-session')) {
                return { stdout: '', stderr: `can't find session: ${legacy(0)}`, code: 1 };
            }
            if (command.includes('has-session')) {
                return hasReply(command, target => ({ code: 1, message: `can't find session: ${target}` }));
            }
            return { stdout: '', stderr: '', code: 0 };
        });

        await provider.initialize({ awaitRevive: false });

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });
});
