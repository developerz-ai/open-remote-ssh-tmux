import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRemoteExec } from '../../src/tmux/remoteExec';
import { SLOT_MAPPING_STATE_KEY, TmuxTerminalProvider, UNREACHABLE_RETRY_MS } from '../../src/tmux/terminalProvider';
import { buildAttachOrCreateArgv } from '../../src/tmux/tmuxSession';
import {
    allEnded, claimTarget, closedBy, CWD, type ExecResult, fakeExec, FakeRemote, fakeState, flush, HOST, isKill,
    type LaunchOptions, makeProvider, ME, name, optionsOf, OTHER, owned, PROCESS_EXIT, row, targetSession, terminalOn, USER_CLOSE,
    useVirtualTime, WS,
} from './providerHarness';

// Which slot a terminal gets, how it is claimed, and the options it opens with. The rest of the
// provider's contract is in the sibling `terminalProvider.*.test.ts` files.

useVirtualTime();

describe('slot allocation', () => {
    it('gives a fresh window slot 0', async () => {
        const { provider } = makeProvider();
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    it('hands out 0, 1, 2 for three terminals opened in a row', async () => {
        const { provider } = makeProvider();
        const slots = [
            targetSession(optionsOf(await provider.provideTerminalProfile())),
            targetSession(optionsOf(await provider.provideTerminalProfile())),
            targetSession(optionsOf(await provider.provideTerminalProfile())),
        ];
        expect(slots).toEqual([name(0), name(1), name(2)]);
    });

    it('reuses the lowest freed slot after a terminal closes (close 1, open → 1)', async () => {
        const { provider } = makeProvider();
        const terminals = [];
        for (let i = 0; i < 3; i++) {
            const terminal = terminalOn(targetSession(optionsOf(await provider.provideTerminalProfile())));
            provider.handleTerminalOpened(terminal);
            terminals.push(terminal);
        }
        provider.handleTerminalClosed(closedBy(terminals[1], USER_CLOSE));
        await flush();
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
    });

    it('never steals a slot another client is attached to (second client → slot 2)', async () => {
        // PC is attached to slots 0 and 1; the laptop has an empty local mapping.
        const exec = fakeExec({ list: [row(name(0), true), row(name(1), true)] });
        const { provider } = makeProvider({ exec });
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(2));
    });
});

describe('atomic slot claim (05 l: two machines opening a terminal at the same moment)', () => {
    // The no-steal guard reads a `list-sessions` snapshot, but VS Code spawns the tmux
    // process only *after* provideTerminalProfile returns. Two machines pressing "New
    // Terminal" together both read "slot 0 is free" and both returned `new-session -A` on
    // it: the second spawn attached to the first one's brand-new session (reproduced on the
    // rig). The chosen slot is now created on the remote (`new-session -d`, refused when the
    // name exists) before it is handed out; a refused claim moves on to the next slot.

    /** A remote that refuses the claim of `taken` names as duplicates. */
    function claimExec(taken: string[] = [], opts: { throwOnClaim?: boolean } = {}) {
        return vi.fn(async (command: string): Promise<ExecResult> => {
            if (command.includes('\'new-session\' \'-d\'')) {
                if (opts.throwOnClaim) {
                    throw new Error('connection reset');
                }
                const claimed = taken.find(n => command.includes(`'${n}'`));
                return claimed ? { stdout: '', stderr: `duplicate session: ${claimed}`, code: 1 } : { stdout: '', stderr: '', code: 0 };
            }
            return { stdout: '', stderr: '', code: 0 };
        });
    }
    const claims = (exec: ReturnType<typeof claimExec>): string[] =>
        exec.mock.calls.map(call => call[0]).filter(command => command.includes('\'new-session\' \'-d\''));

    it('creates the chosen slot on the remote, then hands out an attach of it', async () => {
        const exec = claimExec();
        const { provider } = makeProvider({ exec });

        const options = optionsOf(await provider.provideTerminalProfile());

        expect(targetSession(options)).toBe(name(0));
        expect(claims(exec)).toHaveLength(1);
        expect(claims(exec)[0]).toContain(`'${name(0)}'`);
        expect(options.shellArgs).toContain('-A'); // the terminal attaches what the claim created
    });

    it('moves on to the next slot when another machine claimed this one first', async () => {
        const exec = claimExec([name(0), name(1)]);
        const { provider } = makeProvider({ exec });

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(2));
        expect(claims(exec)).toHaveLength(3);
    });

    it('hands out no slot it could not claim, however free the list shows it: tries once more, then a plain shell', async () => {
        const exec = claimExec([], { throwOnClaim: true });
        const { provider } = makeProvider({ exec });

        expect(optionsOf(await provider.provideTerminalProfile())).toEqual({});
        expect(claims(exec)).toHaveLength(2);
    });

    it('does not join a session another machine created after the claim was lost', async () => {
        const remote = new FakeRemote();
        const { provider } = makeProvider({ rawExec: remote.exec });
        let claimed = 0;
        remote.intercept = command => {
            if (claimTarget(command) !== undefined && ++claimed === 1) {
                throw new Error('connection reset');
            } else if (claimed === 2 && remote.sessions.size === 0) {
                remote.add(name(0), { owner: OTHER, created: remote.now }); // just before ours arrives
            }
        };

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
    });

    it('gives up on a remote that refuses every slot with a plain shell, never a guessed slot', async () => {
        const exec = vi.fn(async (command: string): Promise<ExecResult> => command.includes('\'new-session\' \'-d\'')
            ? { stdout: '', stderr: 'duplicate session: x', code: 1 }
            : { stdout: '', stderr: '', code: 0 });
        const { provider } = makeProvider({ exec });

        expect(optionsOf(await provider.provideTerminalProfile())).toEqual({});
        // ...and holds no slot for it.
        exec.mockImplementation(async () => ({ stdout: '', stderr: '', code: 0 }));
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });

    it('a restored session is not claimed (it exists already)', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const { provider } = makeProvider({ state, exec, reviveGraceMs: 30, reviveDeadlineMs: 300 });

        const init = provider.initialize();
        await provider.provideTerminalProfile();
        await init;

        expect(exec.mock.calls.some(call => call[0].includes('\'new-session\' \'-d\''))).toBe(false);
    });
});

describe('no-steal guard under a probe failure', () => {
    // The claim IS the no-steal guard: tmux refuses a name that exists. When it gets no answer
    // the list has to say the slot is free, and when neither can be had the new terminal gets a
    // plain shell (this one terminal only) rather than a slot that might be someone else's.

    it('answers with a plain shell, not a guessed slot, when the remote cannot be asked', async () => {
        let listCalls = 0;
        const exec = vi.fn(async (command: string): Promise<ExecResult> => {
            if (command.includes('list-sessions') && listCalls++ === 0) {
                return { stdout: row(name(0), true), stderr: '' };
            }
            throw new Error('connection reset'); // the blip takes everything after that
        });
        const { provider, log } = makeProvider({ exec });

        await provider.initialize(); // learns that slot 0 is in use from the good snapshot
        const options = optionsOf(await provider.provideTerminalProfile());

        expect(options).toEqual({}); // VS Code's default shell
        expect(log.info).toHaveBeenCalledTimes(1);
        expect(String(log.info.mock.calls[0][0])).toMatch(/plain shell/);
    });

    it('needs no list when the claim itself is answered', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        const { provider } = makeProvider({ rawExec: remote.exec });
        await provider.initialize();
        remote.intercept = command => {
            if (command.includes('list-sessions')) {
                throw new Error('connection reset');
            }
        };

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
        expect(remote.sessions.has(name(1))).toBe(true);
    });

    it('treats a tmux that cannot run (non-zero exit, no "no server") as unreachable', async () => {
        const exec = vi.fn(async (): Promise<ExecResult> => ({ stdout: '', stderr: 'sh: 1: tmux: not found', code: 127 })) as unknown as ReturnType<typeof fakeExec>;
        const { provider } = makeProvider({ exec });

        expect(optionsOf(await provider.provideTerminalProfile())).toEqual({});
    });

    it('opens a persistent terminal all the same when one claim is refused', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: OTHER, clients: [remote.now] });
        const { provider } = makeProvider({ rawExec: remote.exec });
        let refused = false;
        remote.intercept = command => {
            if (claimTarget(command) !== undefined && !refused) {
                refused = true;
                throw new Error('connection reset');
            }
        };

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
    });
});

describe('init race (no duplicate/mirrored tab on a slot being restored or adopted)', () => {
    // extension.ts kicks off initialize() fire-and-forget, then registers the
    // profile provider. A "New Terminal" (or the auto-terminal VS Code opens on
    // connect) could call provideTerminalProfile() *before* initialize() finished
    // restoring/adopting — and allocateSlot, ignoring the persisted mapping and the
    // pending restore, handed out slot 0 too. Two terminals on one tmux session →
    // shared view, mirrored keystrokes. Two complementary guards close it: mapped
    // slots are reserved synchronously (before initialize()'s first await), and
    // provideTerminalProfile awaits `initialized` so adoption (remote-discovered,
    // not yet in the mapping) also completes first.

    it('reserves a mapped survivor slot so a new terminal never collides with it', async () => {
        // A survivor mapping from a previous window: slot 0 is spoken for. Even
        // before initialize() runs, a brand-new terminal must skip it → slot 1.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const { provider } = makeProvider({ state });
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
    });

    it('awaits initialize() so a terminal created mid-restore does not collide with an adopted orphan', async () => {
        // Force the race a near-synchronous fake exec would hide: hold initialize()'s
        // list-sessions probe open. There is a detached orphan on slot 0 that no client
        // holds and this client has not mapped (hand-off) — initialize() will adopt it.
        // Without the gate, provideTerminalProfile races ahead and allocates the very
        // slot 0 that adoption is about to claim (mirrored tab). The gate must keep it
        // pending until initialize() settles, then hand out slot 1.
        let releaseList!: () => void;
        const listGate = new Promise<void>(res => { releaseList = res; });
        let firstList = true;
        const exec = vi.fn(async (command: string) => {
            if (command.includes('list-sessions')) {
                if (firstList) {
                    firstList = false;
                    await listGate; // only initialize()'s probe blocks
                }
                return { stdout: row(name(0), false), stderr: '' };
            }
            return { stdout: '', stderr: '' };
        });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ exec, opened });

        const initP = provider.initialize(); // fire-and-forget, exactly like extension.ts
        let profile: { options: unknown } | undefined;
        const profileP = provider.provideTerminalProfile().then(p => { profile = p; });

        // Drain every pending microtask; without the gate, allocation would have run.
        await new Promise<void>(res => setTimeout(res, 0));
        expect(profile).toBeUndefined(); // still gated on initialize()

        releaseList();
        await initP;
        await profileP;

        // The gate held, so nothing was allocated behind adoption's back. What the caller
        // then receives is the adopted session itself, not a second one beside it: with the
        // restore queue, a profile request during connect is answered from the queue. That
        // is the only correct answer when the caller is VS Code reviving a persisted
        // terminal — indistinguishable from a user's "New Terminal", since the API passes no
        // context — and it is a reasonable one either way, because the alternative is
        // handing someone a fresh empty session while their own sits unclaimed.
        expect(targetSession(optionsOf(profile!))).toBe(name(0)); // the adopted orphan
        expect(opened).toEqual([]);                               // nothing opened behind it
    });

    it('drains reservations after initialize so a closed-then-reopened slot is reusable', async () => {
        // Reservation must be a connect-time guard, not permanent: once initialize()
        // has resolved every survivor into an open terminal, closing one and opening a
        // new terminal must reuse that slot.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const { provider } = makeProvider({ state, rawExec: remote.exec });

        await provider.initialize(); // restores slot 0 into an open terminal
        const terminal = terminalOn(name(0));
        provider.handleTerminalOpened(terminal);
        remote.sessions.delete(name(0)); // the user types `exit`
        provider.handleTerminalClosed(closedBy(terminal, PROCESS_EXIT));
        await flush();

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });
});

describe('profile options (invisible + argv, no injection surface)', () => {
    it('returns tmux shellPath, the 02 argv builder output, and cwd', async () => {
        const { provider } = makeProvider({ historyLimit: 50000 });
        const options = optionsOf(await provider.provideTerminalProfile());
        expect(options.shellPath).toBe('tmux');
        expect(options.shellArgs).toEqual(
            buildAttachOrCreateArgv(name(0), CWD, undefined, { historyLimit: 50000, owner: ME }),
        );
        expect(options.cwd).toBe(CWD);
    });

    // `isTransient: true` opted these terminals out of VS Code's terminal persistence, on
    // the reasoning that tmux owns lifetime so VS Code should keep its hands off. That is
    // true of the *session* but not of the *window*: the same persistence layer is what
    // restores split and group layout, so opting out silently threw away every split the
    // user had made. They came back as separate tabs on every reload — reported twice from
    // the field. VS Code reviving a terminal is harmless here anyway: it relaunches the
    // same `new-session -A` argv, which re-attaches the very session it left.
    it('does not opt out of VS Code terminal persistence (that is what restores splits)', async () => {
        const { provider } = makeProvider();
        expect(optionsOf(await provider.provideTerminalProfile()).isTransient).toBeUndefined();
    });

    it('falls back to a bare `tmux` on PATH when the probe resolved no path', async () => {
        const { provider } = makeProvider(); // no tmuxPath
        const options = optionsOf(await provider.provideTerminalProfile());
        expect(options.shellPath).toBe('tmux');
    });

    it('launches tmux by the probe-resolved absolute path (nix / ~/.local/bin, not on the non-login PATH)', async () => {
        // VS Code spawns shellPath directly, not through a login shell, so a bare
        // `tmux` misses installs off the default PATH (nix profile, ~/.local/bin).
        // The bootstrap probe already resolved the absolute path via `command -v`;
        // the provider must launch that path.
        const tmuxPath = '/home/user/.nix-profile/bin/tmux';
        const { provider } = makeProvider({ tmuxPath });
        const options = optionsOf(await provider.provideTerminalProfile());
        expect(options.shellPath).toBe(tmuxPath);
    });

    it('uses the resolved tmux path for restored/adopted terminals too (reopen path)', async () => {
        // buildOptions backs both provideTerminalProfile *and* reopen; a restored
        // survivor must launch by the same absolute path, not a bare `tmux`.
        const tmuxPath = '/home/user/.local/bin/tmux';
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, tmuxPath });

        await provider.initialize();

        expect(opened[0]?.shellPath).toBe(tmuxPath);
    });

    it('hands the probed path and version to the argv builder', async () => {
        const tmuxPath = '/opt/tmux/bin/tmux';
        const { provider } = makeProvider({ tmuxPath, tmuxVersion: '3.4', historyLimit: 777 });
        const options = optionsOf(await provider.provideTerminalProfile());
        expect(options.shellArgs).toEqual(
            buildAttachOrCreateArgv(name(0), CWD, undefined, { historyLimit: 777, tmuxPath, tmuxVersion: '3.4', owner: ME }),
        );
    });

    // A pty that inherits `TMUX` from the server environment makes tmux refuse to start
    // ("sessions should be nested with care") when it points at the same server; null
    // deletes the variable from the terminal's environment.
    it('unsets TMUX / TMUX_PANE in the launched terminal environment', async () => {
        const { provider } = makeProvider();
        expect(optionsOf(await provider.provideTerminalProfile()).env).toMatchObject({ TMUX: null, TMUX_PANE: null });
    });

    // tmux picks its server from TMUX_TMPDIR. VS Code gives a terminal the login shell's
    // environment, our own commands do not have it: a value set in ~/.profile put the visible
    // terminal on one server while claims, lists and kills went to another, and closing the tab
    // left its session running for good. The terminal is pinned to the commands' server.
    it.each([
        ['the directory our commands see', '/run/user/1000', '/run/user/1000'],
        ['none, when our commands see none', undefined, null],
    ])('puts the terminal on the server our commands talk to: %s', async (_what, tmuxTmpdir, expected) => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, rawExec: remote.exec, opened, tmuxTmpdir: () => tmuxTmpdir });

        await provider.initialize(); // a restored terminal...
        const created = optionsOf(await provider.provideTerminalProfile()); // ...and a new one

        expect([opened[0].env, created.env].map(env => env?.TMUX_TMPDIR)).toEqual([expected, expected]);
    });

    it('asks for that directory again for each terminal: a reconnect can find another one', async () => {
        let tmpdir = '/run/user/1000';
        const { provider } = makeProvider({ rawExec: new FakeRemote().exec, tmuxTmpdir: () => tmpdir });
        const first = optionsOf(await provider.provideTerminalProfile());
        tmpdir = '/tmp/other';
        const second = optionsOf(await provider.provideTerminalProfile());

        expect([first, second].map(({ env }) => env?.TMUX_TMPDIR)).toEqual(['/run/user/1000', '/tmp/other']);
    });

    it('leaves the environment of a plain-shell fallback alone', async () => {
        const remote = new FakeRemote();
        remote.intercept = () => { throw new Error('SSH connection is not available'); };
        const { provider } = makeProvider({ rawExec: remote.exec, tmuxTmpdir: () => '/run/user/1000' });

        expect(optionsOf(await provider.provideTerminalProfile())).toEqual({});
    });

    // The pty runs the probed binary; the exec-side list/has/kill must address the same one.
    it('runs list/has/kill through the probed tmux path', async () => {
        const tmuxPath = '/opt/tmux/bin/tmux';
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const { provider } = makeProvider({ state, exec, tmuxPath });

        await provider.initialize();

        const commands = exec.mock.calls.map(call => call[0] as string);
        expect(commands.length).toBeGreaterThan(0);
        for (const command of commands) {
            expect(command).not.toMatch(/(^|[$(]|; )'?tmux'? /);
            expect(command).toContain(`'${tmuxPath}'`);
        }
    });

    it('defaults the history limit through to the 02 builder when unset', async () => {
        const { provider } = makeProvider();
        const options = optionsOf(await provider.provideTerminalProfile());
        expect(options.shellArgs).toEqual(buildAttachOrCreateArgv(name(0), CWD, undefined, { owner: ME }));
    });

    it('titles the tab like a shell (workspace folder), never "tmux" (invisible UX)', async () => {
        const { provider } = makeProvider();
        const options = optionsOf(await provider.provideTerminalProfile());
        expect(options.name).toBe('proj');
        expect(options.name).not.toContain('tmux');
    });

    it('persists the new slot→session mapping in workspaceState', async () => {
        const { provider, state } = makeProvider();
        await provider.provideTerminalProfile();
        expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({ '0': name(0) });
        expect(provider.mappedSlots()).toEqual([0]);
    });
});

describe('folderName (tab title from a remote cwd, edge inputs)', () => {
    // folderName titles the tab after the workspace folder — must degrade
    // sanely for edge-case remote paths instead of producing an empty title.
    it.each([
        ['/home/user/proj/', 'proj'],       // trailing slash
        ['/', '/'],                          // root: no segment after stripping the slash
        ['', ''],                            // empty cwd: falls back to the whole (empty) path
        ['/home/user//proj///', 'proj'],     // multiple trailing slashes
    ])('titles cwd %s as %s', async (cwd, expected) => {
        const provider = new TmuxTerminalProvider({
            ctx: { hostKey: HOST, workspaceKey: WS, cwd },
            exec: async (command: string) => ({ code: 0, ...await fakeExec()(command) }),
            state: fakeState(),
            openTerminal: () => { /* not exercised */ },
            log: { info: vi.fn(), trace: vi.fn() },
            clientId: ME,
        });
        const options = optionsOf(await provider.provideTerminalProfile());
        expect(options.name).toBe(expected);
    });
});

describe('slotFromCreationOptions (defensive parsing of shellArgs)', () => {
    // handleTerminalOpened parses the slot back out of `-s <name>` in
    // shellArgs. A malformed/foreign options object (here: "-s" present but as
    // the very last element, with no name following it) must resolve to
    // "not ours" rather than throwing or indexing past the array.
    it('does not throw when "-s" is the last shellArgs element with no value after it', () => {
        const { provider } = makeProvider();
        const dangling = { creationOptions: { shellPath: 'tmux', shellArgs: ['new-session', '-s'] } } as unknown as import('vscode').Terminal;

        expect(() => provider.handleTerminalOpened(dangling)).not.toThrow();
        // Not recognised as one of ours, so closing it must not free any slot.
        expect(() => provider.handleTerminalClosed(dangling)).not.toThrow();
    });
});

describe('slot claim survives a failed persist (05 e)', () => {
    /** workspaceState whose writes reject (storage failure). */
    function brokenState(initial: Record<string, unknown> = {}) {
        const state = fakeState(initial);
        return { ...state, update: async (): Promise<void> => { throw new Error('storage failure'); } };
    }

    it('still resolves a usable terminal when the mapping cannot be saved', async () => {
        const { provider, log } = makeProvider({ state: brokenState() });

        const profile = await provider.provideTerminalProfile();

        expect(targetSession(optionsOf(profile))).toBe(name(0));
        expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('storage failure'));
        // The slot is held by that terminal, so the next one gets its own.
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
    });

    it('serves a queued restore even when the mapping cannot be saved', async () => {
        const state = brokenState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const { provider } = makeProvider({ state, exec, reviveGraceMs: 30, reviveDeadlineMs: 300 });

        const init = provider.initialize().catch(() => undefined);
        const profile = await provider.provideTerminalProfile();
        await init;

        expect(targetSession(optionsOf(profile))).toBe(name(0));
    });

    it('frees the slot and answers with a plain shell when building the terminal fails', async () => {
        const { provider } = makeProvider({ tmuxVersion: '3.4' });
        // A programming error past the claim (here: an owner id tmux would refuse).
        (provider as unknown as { clientId: string }).clientId = 'not an id; kill-server';

        const profile = await provider.provideTerminalProfile();

        expect(optionsOf(profile)).toEqual({});
        (provider as unknown as { clientId: string }).clientId = ME;
        await flush(); // the session claimed for it is ended first
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(0));
    });
});

describe('configure (05 b: settings changed without a reload)', () => {
    it('new terminals use the new scrollback limit', async () => {
        const { provider } = makeProvider({ historyLimit: 1000, tmuxVersion: '3.8' });
        provider.configure({ historyLimit: 2000, handOff: 'auto' });

        const args = optionsOf(await provider.provideTerminalProfile()).shellArgs ?? [];

        expect(args.join(' ')).toContain('history-limit 2000');
    });

    it('the next reconcile applies the new hand-off policy', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [owned(name(0), true, OTHER)], existing: [name(0)] });
        const offer = vi.fn(async () => false);
        const { provider } = makeProvider({ state, exec, offerTakeOver: offer, handOff: 'never' });
        provider.configure({ historyLimit: 50000, handOff: 'ask' });

        await provider.initialize({ awaitRevive: false });

        expect(offer).toHaveBeenCalledTimes(1);
    });
});

describe('a remote that never answers (deadline-bounded)', () => {
    // The production exec is `createRemoteExec(lazyExec, …)`: a half-dead link never closes
    // the stream, so without a deadline "New Terminal" would spin forever.
    const DEADLINE_MS = 8000;
    const hung = () => createRemoteExec(() => new Promise(() => { /* never settles */ }), DEADLINE_MS);

    afterEach(() => {
        vi.useRealTimers();
    });

    it('settles initialize() and keeps every mapping', async () => {
        vi.useFakeTimers();
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const { provider } = makeProvider({ state, rawExec: hung() });

        let settled = false;
        void provider.initialize().then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(2 * DEADLINE_MS);

        expect(settled).toBe(true);
        expect(provider.mappedSlots()).toEqual([0]);
    });

    it('settles provideTerminalProfile() with a plain shell and one info line', async () => {
        vi.useFakeTimers();
        const { provider, log } = makeProvider({ rawExec: hung() });

        const pending = provider.provideTerminalProfile();
        await vi.advanceTimersByTimeAsync(DEADLINE_MS);

        expect(optionsOf(await pending)).toEqual({});
        expect(log.info).toHaveBeenCalledTimes(1);
        expect(String(log.info.mock.calls[0][0])).not.toMatch(/tmux/i);
    });

    it('frees the slot of a claim that got no answer once the remote has said what became of it', async () => {
        vi.useFakeTimers();
        let alive = false;
        const rawExec = createRemoteExec(
            command => alive
                ? Promise.resolve({ stdout: `${isKill(command) ? allEnded(command) : ''}\n__rc=0\n`, stderr: '' })
                : new Promise(() => { /* hung */ }),
            DEADLINE_MS,
        );
        const { provider } = makeProvider({ rawExec });

        const first = provider.provideTerminalProfile();
        await vi.advanceTimersByTimeAsync(DEADLINE_MS);
        expect(optionsOf(await first)).toEqual({});

        // Right after a failure the remote is not asked again (bug D: one deadline, not one
        // per call); once it has had time to recover, the next terminal asks. Slot 0 is not
        // touched before a list has shown whether the lost claim created something there.
        alive = true;
        expect(optionsOf(await provider.provideTerminalProfile())).toEqual({});
        await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_MS);
        const second = provider.provideTerminalProfile();
        await vi.advanceTimersByTimeAsync(0);
        expect(targetSession(optionsOf(await second))).toBe(name(1));

        await vi.advanceTimersByTimeAsync(2 * DEADLINE_MS);
        const third = provider.provideTerminalProfile();
        await vi.advanceTimersByTimeAsync(0);
        expect(targetSession(optionsOf(await third))).toBe(name(0));
    });
});

describe('mappedSessionNames (05 a: what housekeeping must never age out)', () => {
    it('lists the sessions this window maps', async () => {
        const { provider } = makeProvider();
        await provider.provideTerminalProfile();
        await provider.provideTerminalProfile();

        expect(provider.mappedSessionNames()).toEqual([name(0), name(1)]);
    });
});
