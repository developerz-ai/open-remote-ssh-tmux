import { describe, expect, it, vi } from 'vitest';
import { REVIVE_DEADLINE_MS, REVIVE_GRACE_MS, REVIVE_QUIET_MS, SLOT_MAPPING_STATE_KEY } from '../../src/tmux/terminalProvider';
import { buildEndSessionsCommand } from '../../src/tmux/endSessions';
import { buildAttachOrCreateArgv } from '../../src/tmux/tmuxSession';
import {
    closedBy, CREATED, CWD, type ExecResult, fakeExec, FakeRemote, fakeState, flush, isKill, type LaunchOptions, makeProvider, ME, name,
    optionsOf, OTHER, owned, row, targetSession, terminalOn, USER_CLOSE, useVirtualTime, wait, windowOn,
} from './providerHarness';

// VS Code reviving its own persisted terminals while reconcile decides about the same sessions. The rest of the
// provider's contract is in the sibling `terminalProvider.*.test.ts` files.

useVirtualTime();

describe('coexisting with VS Code terminal persistence (the cost of restoring splits)', () => {
    // Dropping `isTransient` hands restore-on-reload back to VS Code, which is the only way
    // to get split layout back — but it means two things now restore the same slot: VS Code
    // reviving its persisted terminal, and this provider's reconcile. Both land on the same
    // `new-session -A`, so a duplicate is not a lost session — it is two tmux clients on one
    // session, mirroring each other's keystrokes and clamping the window to the smaller of
    // the two. Neither side can be made to win the race (VS Code revives a remote terminal
    // once the server connection is up, which is exactly when reconcile runs), so the
    // provider is written to be correct whichever arrives first.

    /** A `Terminal` double whose creationOptions name `slot`'s session. */
    const revived = (slot: number, dispose = vi.fn()) => ({
        creationOptions: { shellArgs: ['new-session', '-A', '-s', name(slot)] },
        dispose,
    } as unknown as import('vscode').Terminal);

    it('skips a slot VS Code has already revived', async () => {
        // VS Code won the race: its revived terminal is live before reconcile decides.
        // Re-attaching would put a second client on the same session.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), true)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, listTerminals: () => [revived(0)] });

        await provider.initialize();

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([0]); // still ours, just already on screen
    });

    // The real argv opens with the tmux client's own flags (`-u`, `-T …`) and, on old
    // versions, a guarded `terminal-overrides` write ahead of `new-session`. The slot is read
    // back as the element after the first `-s`, so nothing ahead of it may look like one.
    it.each(['2.6', '3.0a', '3.4', '3.8', undefined])('recognises a revived terminal carrying the real argv (tmux %s)', async tmuxVersion => {
        const shellArgs = buildAttachOrCreateArgv(name(0), CWD, undefined, { tmuxVersion, owner: ME, takeOver: true });
        expect(shellArgs[0]).toBe('-u');
        const terminal = { creationOptions: { shellArgs }, dispose: vi.fn() } as unknown as import('vscode').Terminal;
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), true)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, listTerminals: () => [terminal] });

        await provider.initialize();

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([0]);
    });

    // The environment is not part of what identifies a terminal: one persisted by 1.5.1 has no
    // TMUX_TMPDIR entry, and one from another connect may carry a different directory.
    it.each([
        ['as 1.5.1 persisted it', { TMUX: null, TMUX_PANE: null }],
        ['with this connect\'s', { TMUX: null, TMUX_PANE: null, TMUX_TMPDIR: '/run/user/1000' }],
        ['with another directory', { TMUX: null, TMUX_PANE: null, TMUX_TMPDIR: null }],
        ['with none at all', undefined],
    ])('recognises a revived terminal whatever its environment: %s', async (_what, env) => {
        const terminal = revived(0);
        Object.assign(terminal.creationOptions, { env });
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [owned(name(0), true, ME)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, listTerminals: () => [terminal], tmuxTmpdir: () => '/run/user/1000' });

        await provider.initialize();

        expect(opened).toEqual([]);
        expect(provider.openSessionNames()).toEqual(new Set([name(0)]));
    });

    it('still restores the slots VS Code did not revive', async () => {
        // Partial revive is the normal case: VS Code only persists terminals from ITS last
        // window, so a hand-off (or a slot it dropped) still needs reconcile.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const exec = fakeExec({ list: [row(name(0), true), row(name(1), false)], existing: [name(0), name(1)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, listTerminals: () => [revived(0)] });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(1)]);
    });

    it('ignores foreign terminals when seeding from the window', async () => {
        // A plain shell, or another workspace's session, must not reserve one of our slots.
        const foreign = { creationOptions: { shellArgs: ['-l'] } } as unknown as import('vscode').Terminal;
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, listTerminals: () => [foreign] });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('disposes a revived terminal that arrives after reconcile already restored its slot', async () => {
        // Reconcile won the race, then VS Code's revive lands anyway. Left alone this is the
        // duplicate: two tabs, two tmux clients, one session, mirrored keystrokes.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened });
        await provider.initialize();
        provider.handleTerminalOpened(revived(0)); // the terminal reconcile opened

        const dispose = vi.fn();
        provider.handleTerminalOpened(revived(0, dispose)); // the late duplicate

        expect(dispose).toHaveBeenCalled();
    });

    // The dangerous interaction: disposing a terminal fires onDidCloseTerminal, and VS Code
    // may well report that as a user close — which now KILLS the session. Discarding a
    // duplicate tab must never take the session down with it.
    it('discards the second of two tabs VS Code has revived on one session, and keeps the session', async () => {
        const remote = new FakeRemote();
        remote.add(name(0), { owner: ME, clients: [remote.now, remote.now] });
        const revivedTabs = [terminalOn(name(0)), terminalOn(name(0))];
        const { provider, opened } = windowOn(remote, [0], { listTerminals: () => revivedTabs });

        await provider.initialize({ awaitRevive: false });
        provider.handleTerminalClosed(closedBy(revivedTabs[1], USER_CLOSE));
        await wait(20_000);

        expect(revivedTabs[0].dispose).not.toHaveBeenCalled();
        expect(revivedTabs[1].dispose).toHaveBeenCalledTimes(1);
        expect(remote.killed).toEqual([]);
        expect(opened).toEqual([]);
    });

    it('never kills the session when discarding a duplicate', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const { provider } = makeProvider({ state, exec });
        await provider.initialize();
        provider.handleTerminalOpened(revived(0));

        const duplicate = {
            creationOptions: { shellArgs: ['new-session', '-A', '-s', name(0)] },
            exitStatus: { code: undefined, reason: 3 }, // VS Code reports it as a user close
            dispose: vi.fn(),
        } as unknown as import('vscode').Terminal;
        provider.handleTerminalOpened(duplicate);
        provider.handleTerminalClosed(duplicate);
        await new Promise(res => setTimeout(res, 0));

        expect(exec.mock.calls.map(c => c[0]).filter(c => isKill(c))).toEqual([]);
        expect(provider.mappedSlots()).toEqual([0]); // the surviving terminal keeps the slot
    });

    it('lets a genuinely new terminal on a freed slot through', async () => {
        // The duplicate guard keys off a slot that is currently held. Once the holder
        // closes, the same slot must be openable again — otherwise close-then-reopen breaks.
        const { provider } = makeProvider();
        await provider.provideTerminalProfile(); // slot 0
        const first = revived(0);
        provider.handleTerminalOpened(first);
        provider.handleTerminalClosed(first);

        const dispose = vi.fn();
        provider.handleTerminalOpened(revived(0, dispose));

        expect(dispose).not.toHaveBeenCalled();
    });
});

describe('revive grace (letting VS Code go first, deterministically)', () => {
    // Seeding from the window only helps if VS Code's revive has actually landed by the
    // time reconcile looks. It has not, reliably: a remote terminal revives once the server
    // connection is up, which is the same moment reconcile starts. Losing that race is not
    // merely untidy now that `restore-takeover` passes tmux `-D` — reconcile would evict the
    // client VS Code just reconnected, leaving the user staring at a detached tab. So
    // reconcile waits a beat first, and the wait is a real (injectable) parameter rather
    // than an accident of scheduling.

    const revived = (slot: number) => ({
        creationOptions: { shellArgs: ['new-session', '-A', '-s', name(slot)] },
        dispose: vi.fn(),
    } as unknown as import('vscode').Terminal);

    it('waits for the grace period before reading the window', async () => {
        // The terminal is not there when initialize() is called; it appears during the wait,
        // exactly as a real revive does. Reconcile must see it and leave that slot alone.
        const terminals: import('vscode').Terminal[] = [];
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), true)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({
            state, exec, opened,
            listTerminals: () => terminals,
            reviveGraceMs: 20,
        });

        const done = provider.initialize();
        terminals.push(revived(0)); // VS Code's revive lands during the grace
        await done;

        expect(opened).toEqual([]);
    });

    it('restores normally once the grace has passed with nothing revived', async () => {
        // A fresh machine has nothing to revive, and must not be punished for waiting.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 20 });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    // THE 1.0.8 BUG, as a test. VS Code does not replay a revived terminal's stored
    // shellArgs — it calls provideTerminalProfile again — so a provider that answers with a
    // freshly allocated slot mints a brand-new session per revived terminal. Field log:
    // "2 re-attached" followed by "new slot 1", "new slot 2" a second later, leaving four
    // tabs where two belonged and two empty sessions the user had to close by hand.
    it('answers a revive with a queued session instead of minting a new one', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '3': name(3) } });
        const exec = fakeExec({ list: [row(name(0), false), row(name(3), false)], existing: [name(0), name(3)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 50 });

        const init = provider.initialize();
        // VS Code revives its two persisted terminals: two profile requests, no context.
        const first = await provider.provideTerminalProfile();
        const second = await provider.provideTerminalProfile();
        await init;

        expect([targetSession(optionsOf(first)), targetSession(optionsOf(second))])
            .toEqual([name(0), name(3)]);
        expect(opened).toEqual([]); // the queue was consumed, so nothing is opened on top
    });

    // THE FIELD BUG a fixed grace cannot fix (report of 2026-07-24, 04:19 log, v1.0.9).
    // Two split terminals, reload, and four tabs came back: two unsplit, two split.
    //
    //   04:19:28.670  tmux terminals: 0 to re-attach, 2 to reclaim, ...   <- queue built
    //   04:19:31.172  tmux terminals: opened 2 session(s) VS Code did not restore
    //   04:19:33.450  tmux terminal: new slot 2 (...)   <- VS Code's revive, 2.3s too late
    //   04:19:34.038  tmux terminal: new slot 3 (...)
    //
    // The queue was handed out correctly; it was just *closed too early*. VS Code revives
    // when the workbench finishes restoring, which on a real remote is seconds after our
    // probes finish — so the 2.5s timer expired, the drain opened both sessions itself
    // (as plain unsplit tabs), and the revive that arrived next found an empty queue and
    // minted two brand-new sessions with the restored split layout wrapped around them.
    //
    // No zombies (all four tabs were attached to real sessions), but a duplicate is a
    // duplicate. The wait must end on the *claims*, not on a clock: the timer is only a
    // backstop for a revive that never comes.
    it('waits for a revive that lands long after the fixed grace would have fired', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const exec = fakeExec({
            // Attached, because the closed window's pty outlives it — hence "to reclaim".
            list: [owned(name(0), true, ME), owned(name(1), true, ME)],
            existing: [name(0), name(1)],
        });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 5, reviveDeadlineMs: 2000 });

        const init = provider.initialize();
        // The workbench takes its time: far past the grace, as in the log above.
        await new Promise(resolve => setTimeout(resolve, 40));
        const first = await provider.provideTerminalProfile();
        const second = await provider.provideTerminalProfile();
        await init;

        // Both revives get their own session back...
        expect([targetSession(optionsOf(first)), targetSession(optionsOf(second))])
            .toEqual([name(0), name(1)]);
        // ...and nothing is opened on top of them, so two tabs, not four.
        expect(opened).toEqual([]);
    });

    // FOLLOW-UP FROM THE SAME RIG, on v1.1.0. The duplicate was gone — two sessions, two
    // tabs — but the second terminal took eleven seconds to appear:
    //
    //   46.868  tmux terminals: 2 to re-attach, ...
    //   48.386  tmux terminal: slot 0 claimed from the restore queue   <- one revive, 1.5s in
    //   59.402  tmux terminals: no revive after 10000ms, opening 1 queued session(s) directly
    //
    // VS Code revived ONE of the two persisted terminals, and waiting for *all* of them meant
    // the odd one out paid the full backstop. But the first claim is itself the answer: revive
    // is demonstrably running, and revives arrive in a burst (0.6s apart in the earlier log).
    // So once anything has been claimed, a short quiet period is enough to conclude the burst
    // is over — the long deadline is only for a revive that never starts at all.
    it('stops waiting a beat after the last claim instead of holding for the deadline', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const exec = fakeExec({ list: [row(name(0), false), row(name(1), false)], existing: [name(0), name(1)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({
            state, exec, opened,
            reviveGraceMs: 5,
            // A deadline long enough that reaching it is unmistakable in the elapsed time.
            reviveDeadlineMs: 5000,
            reviveQuietMs: 30,
        });

        const startedAt = Date.now();
        const init = provider.initialize();
        // VS Code revives exactly one of the two, as in the log above.
        const first = await provider.provideTerminalProfile();
        await init;
        const elapsed = Date.now() - startedAt;

        expect(targetSession(optionsOf(first))).toBe(name(0));
        // The unclaimed one still gets its terminal...
        expect(opened.map(targetSession)).toEqual([name(1)]);
        // ...without waiting out the backstop, which is what the user actually felt.
        expect(elapsed).toBeLessThan(1500);
    });

    // Each new claim has to re-arm the quiet period, or a burst slower than one quiet window
    // would be cut off half-way and the remaining sessions opened as duplicates of terminals
    // VS Code was still in the middle of reviving.
    it('re-arms the quiet period on every claim so a slow burst is not cut off', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1), '2': name(2) } });
        const exec = fakeExec({
            list: [row(name(0), false), row(name(1), false), row(name(2), false)],
            existing: [name(0), name(1), name(2)],
        });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({
            state, exec, opened, reviveGraceMs: 5, reviveDeadlineMs: 10_000, reviveQuietMs: 1000,
        });

        const init = provider.initialize();
        const claimed: string[] = [];
        // Three revives, each landing after a gap shorter than the quiet window, with looks at the
        // queue in between (`reviveWait.ts`, four a second), and the last one well past the point a
        // single un-rearmed window would have expired.
        for (let i = 0; i < 3; i++) {
            await wait(800);
            claimed.push(targetSession(optionsOf(await provider.provideTerminalProfile())));
        }
        await init;

        expect(claimed).toEqual([name(0), name(1), name(2)]);
        expect(opened).toEqual([]); // nothing opened on top of a revive still in progress
    });

    // The backstop must still fire, or a mapping with no revive behind it (persistence off,
    // or a cold start that revived nothing) would leave the user staring at no terminals
    // while their sessions sit alive on the remote.
    it('gives up on the revive at the deadline and opens the queue itself', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [owned(name(0), true, ME)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 5, reviveDeadlineMs: 30 });

        await provider.initialize(); // no profile request ever arrives

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    // A reload *within* the reconnection grace reconnects the existing pty instead of
    // relaunching it, so that terminal never calls the provider — the queue would never
    // empty and the wait would burn its full deadline for nothing. Seeing the slot land in
    // the window has to end the wait just as a claim does.
    it('ends the wait when a revived terminal appears without a profile request', async () => {
        const terminals: import('vscode').Terminal[] = [];
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), true)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({
            state, exec, opened,
            listTerminals: () => terminals,
            reviveGraceMs: 5,
            // Long enough that finishing quickly can only mean the window was observed.
            reviveDeadlineMs: 5000,
        });

        const init = provider.initialize();
        setTimeout(() => terminals.push(revived(0)), 30);
        await init;

        expect(opened).toEqual([]);
    });

    // Hand-off has nothing of ours to revive: the sessions come from the remote (adopt),
    // not from this client's mapping, so there is no persisted terminal coming for them and
    // waiting on one would just delay the terminals for the whole deadline.
    it('does not wait on a revive for sessions adopted from another machine', async () => {
        const state = fakeState(); // empty mapping — a different machine created these
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 5, reviveDeadlineMs: 5000 });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('opens only what the revive left unclaimed', async () => {
        // VS Code persisted one terminal, we have two sessions: the odd one out still needs
        // a terminal, or a session goes unreachable.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '3': name(3) } });
        const exec = fakeExec({ list: [row(name(0), false), row(name(3), false)], existing: [name(0), name(3)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 20 });

        const init = provider.initialize();
        const first = await provider.provideTerminalProfile();
        await init;

        expect(targetSession(optionsOf(first))).toBe(name(0));
        expect(opened.map(targetSession)).toEqual([name(3)]);
    });

    it('opens everything when there is nothing to revive (hand-off to a fresh machine)', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 20 });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    // Once the queue is empty the provider is back to ordinary allocation — a user opening a
    // terminal after restore has settled must get a NEW session, not a second view of one.
    it('mints a new session once the queue is empty', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const { provider } = makeProvider({ state, exec, reviveGraceMs: 0 });

        await provider.initialize();

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
    });

    // A reconnect re-plans. Entries queued by the previous pass name slots that already have
    // terminals, and handing one out would put a second client on a live session.
    it('rebuilds the queue from scratch on a reconnect', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 0 });

        await provider.initialize(); // slot 0 restored, queue drained
        await provider.initialize(); // reconnect

        expect(opened.map(targetSession)).toEqual([name(0)]); // not restored twice
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
    });
});

describe('a reconnect is not a revive', () => {
    // The restore queue exists to be consumed by VS Code reviving persisted terminals, which
    // only happens when a window is (re)built. A reconnect — the SSH link dropped and came
    // back, same window, same tabs — produces no revive calls at all, so holding the queue
    // open there just leaves a trap: the user's next "New Terminal" would silently become a
    // re-attach instead of the new session they asked for.

    it('drains immediately on a refresh instead of waiting for a revive', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        // A grace long enough that a test which waited for it would time out first.
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 60_000 });

        await provider.initialize({ awaitRevive: false });

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });

    it('leaves no queue for a later new terminal to be answered from', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const { provider } = makeProvider({ state, exec, reviveGraceMs: 60_000 });

        await provider.initialize({ awaitRevive: false });

        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
    });
});

describe('window reload', () => {
    // A reload rebuilds the window: the extension host restarts, workspaceState survives, and
    // VS Code restores its terminals — by EITHER reconnecting the still-live remote pty
    // (inside the reconnection grace, no provider call) OR relaunching, which calls the
    // profile provider. Both happen, sometimes in the same reload, and each needs a different
    // half of the machinery: the pty reconnect is caught by reading the window, the relaunch
    // by the restore queue.

    const revived = (slot: number) => ({
        creationOptions: { shellArgs: ['new-session', '-A', '-s', name(slot)] },
        dispose: vi.fn(),
    } as unknown as import('vscode').Terminal);

    it('handles a reload that reconnects one pty and relaunches the other', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const exec = fakeExec({ list: [row(name(0), true), row(name(1), false)], existing: [name(0), name(1)] });
        const opened: LaunchOptions[] = [];
        // Slot 0's pty came back on its own; slot 1's did not.
        const { provider } = makeProvider({
            state, exec, opened, reviveGraceMs: 50,
            listTerminals: () => [revived(0)],
        });

        const init = provider.initialize();
        const relaunched = await provider.provideTerminalProfile(); // VS Code relaunching slot 1
        await init;

        expect(targetSession(optionsOf(relaunched))).toBe(name(1));
        expect(opened).toEqual([]); // slot 0 was already on screen, slot 1 was claimed
        expect(provider.mappedSlots()).toEqual([0, 1]);
    });

    it('never answers a relaunch with a queued slot whose pty reconnected after the plan', async () => {
        // Slot 0 is held by our own previous pty, so it is queued as a reclaim (-D). That pty
        // reconnects only once the queue is final; handing slot 0 to the next profile request
        // would -D-evict the tab that just came back, and slot 1 would lose its split place.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const exec = fakeExec({ list: [owned(name(0), true, ME), row(name(1), false)], existing: [name(0), name(1)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 50 });

        const init = provider.initialize();
        await provider.initialized;
        provider.handleTerminalOpened(revived(0)); // the pty reconnect, after the plan
        const relaunched = optionsOf(await provider.provideTerminalProfile());
        await init;

        expect(targetSession(relaunched)).toBe(name(1));
        expect(relaunched.shellArgs).not.toContain('-D');
        expect(opened).toEqual([]);
    });

    it('does not resurrect a terminal the user closed before reloading', async () => {
        // The close killed the session and dropped the mapping, so a reload has nothing to
        // restore for that slot — and must not invent one.
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [], existing: [] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 0 });

        await provider.initialize();

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    // Reconnect storms are real (a flaky link re-resolves repeatedly), and each resolve
    // re-plans. A drain scheduled by an earlier pass must not fire into the queue a later
    // pass is still building — it would hand out slots against a half-finished decision.
    it('never lets a stale pass drain the queue of a newer one', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 30 });

        const first = provider.initialize();   // will try to drain after 30ms
        const second = provider.initialize();  // supersedes it
        await Promise.all([first, second]);

        expect(opened.map(targetSession)).toEqual([name(0)]); // opened once, not twice
    });
});

describe('revive waits are named, and a reconnect during revive is safe (05 f)', () => {
    it('exposes the three waits as named constants', () => {
        expect([REVIVE_GRACE_MS, REVIVE_DEADLINE_MS, REVIVE_QUIET_MS]).toEqual([2500, 10000, 2000]);
    });

    it('a reconnect during the revive window neither cuts the window short nor opens a duplicate', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = fakeExec({ list: [row(name(0), false)], existing: [name(0)] });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 20, reviveDeadlineMs: 400 });

        const init = provider.initialize();
        await provider.initialized;
        const refresh = provider.initialize({ awaitRevive: false });
        await new Promise(resolve => setTimeout(resolve, 60)); // past the grace
        const revivedProfile = await provider.provideTerminalProfile(); // the revive is still served
        await Promise.all([init, refresh]);

        expect(targetSession(optionsOf(revivedProfile))).toBe(name(0));
        expect(opened).toEqual([]);
    });
});

describe('a terminal VS Code revived without its launch arguments (EDH row 11)', () => {
    // After a window CLOSE (not a reload) VS Code may revive its persisted terminals through
    // its own pty host (`attachPersistentProcess`): the stored tmux argv is re-spawned, but the
    // terminal the extension sees carries no `shellArgs`, so the session name it is attached to
    // cannot be read off it. Unrecognised, the revive wait saw no progress, the backstop fired,
    // and the drain put a second client on the session — and re-created one the user had
    // exited in the meantime. Such a terminal is recognised by its process instead: the tmux
    // client's pid, as `list-clients` reports it, is the terminal's own process id.

    const PID = 11126;
    /** A window terminal with no launch arguments whose process is `pid`. */
    const unlabelled = (pid: number) => ({
        creationOptions: {},
        processId: Promise.resolve(pid),
        exitStatus: undefined,
        dispose: vi.fn(),
    } as unknown as import('vscode').Terminal);

    /** The terminal as VS Code reports it once the user closed it. */
    const userClosed = (terminal: import('vscode').Terminal) =>
        Object.assign(terminal, { exitStatus: { code: undefined, reason: 3 } });

    /** `fakeExec` whose list can change mid-test and which answers the client-pid query. */
    function liveExec(state: { list: string[]; pids: string }) {
        return vi.fn(async (command: string): Promise<ExecResult> => {
            if (command.includes('#{client_pid}')) {
                return { stdout: state.pids, stderr: '', code: 0 };
            }
            return fakeExec({ list: state.list, existing: state.list.map(line => line.split(' ')[0]) })(command);
        }) as unknown as ReturnType<typeof fakeExec>;
    }

    it('counts a pid-matched terminal as revived, opens nothing, and kills on a user close', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const remote = { list: [owned(name(0), false, ME)], pids: `${PID} ${name(0)}\n` };
        const exec = liveExec(remote);
        const terminals: import('vscode').Terminal[] = [];
        const opened: LaunchOptions[] = [];
        const { provider, log } = makeProvider({
            state, exec, opened, listTerminals: () => terminals,
            reviveGraceMs: 10, reviveDeadlineMs: 400, reviveQuietMs: 20,
        });

        const init = provider.initialize();
        await provider.initialized;
        const revivedTerminal = unlabelled(PID);
        terminals.push(revivedTerminal); // VS Code's pty-host revive, after the plan
        remote.list = [owned(name(0), true, ME)];
        await init;

        expect(opened).toEqual([]);
        expect(log.trace.mock.calls.map(c => String(c[0])).some(m => m.includes('no revive after'))).toBe(false);

        provider.handleTerminalClosed(userClosed(revivedTerminal));
        await flush();
        expect(exec.mock.calls.map(c => c[0]).filter(c => isKill(c))).toEqual([buildEndSessionsCommand([{ name: name(0), created: CREATED, owner: ME }])]);
    });

    it('recognises a revived terminal already attached at plan time, so its slot is never queued with -D', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = liveExec({ list: [owned(name(0), true, ME)], pids: `${PID} ${name(0)}\n` });
        const opened: LaunchOptions[] = [];
        const revivedTerminal = unlabelled(PID);
        const { provider } = makeProvider({
            state, exec, opened, listTerminals: () => [revivedTerminal], reviveGraceMs: 10, reviveDeadlineMs: 30,
        });

        const init = provider.initialize();
        await provider.initialized;
        const next = optionsOf(await provider.provideTerminalProfile()); // a request right after the plan
        await init;

        expect(targetSession(next)).toBe(name(1));
        expect(next.shellArgs).not.toContain('-D');
        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([0, 1]);
    });

    it('discards a pid-matched terminal that arrives after its slot is already on screen', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const remote = { list: [owned(name(0), false, ME)], pids: '' };
        const exec = liveExec(remote);
        const { provider } = makeProvider({ state, exec });
        await provider.initialize(); // the drain opened slot 0 itself
        provider.handleTerminalOpened({
            creationOptions: { shellArgs: ['new-session', '-A', '-s', name(0)] },
            dispose: vi.fn(),
        } as unknown as import('vscode').Terminal);

        remote.pids = `${PID} ${name(0)}\n7 ${name(0)}\n`;
        const late = unlabelled(PID);
        provider.handleTerminalOpened(late);
        await vi.waitFor(() => expect(late.dispose).toHaveBeenCalled());
        provider.handleTerminalClosed(userClosed(late));
        await flush();

        expect(exec.mock.calls.map(c => c[0]).filter(c => isKill(c))).toEqual([]);
    });

    it('never adopts a user session by pid', async () => {
        const remote = { list: [], pids: `${PID} dev\n` };
        const exec = liveExec(remote);
        const { provider } = makeProvider({ exec });
        const terminal = unlabelled(PID);

        provider.handleTerminalOpened(terminal);
        await vi.waitFor(() => expect(exec.mock.calls.filter(c => c[0].includes('#{client_pid}')).length).toBe(2));
        await flush();
        provider.handleTerminalClosed(userClosed(terminal));
        await flush();

        expect(terminal.dispose).not.toHaveBeenCalled();
        expect(exec.mock.calls.map(c => c[0]).filter(c => isKill(c))).toEqual([]);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('records and saves a pid-matched terminal that opens outside a revive wait', async () => {
        const state = fakeState();
        const exec = liveExec({ list: [owned(name(0), true, ME)], pids: `${PID} ${name(0)}\n` });
        const { provider } = makeProvider({ state, exec });

        provider.handleTerminalOpened(unlabelled(PID));

        await vi.waitFor(() => expect(state.get(SLOT_MAPPING_STATE_KEY)).toEqual({ '0': name(0) }));
        expect(targetSession(optionsOf(await provider.provideTerminalProfile()))).toBe(name(1));
    });

    it('adopts nothing when the client list cannot be read, and asks nothing without a pid', async () => {
        const answers = [
            async (): Promise<ExecResult> => { throw new Error('channel closed'); },
            async (): Promise<ExecResult> => ({ stdout: '', stderr: 'boom', code: 1 }),
        ];
        for (const answer of answers) {
            const exec = vi.fn(async (command: string): Promise<ExecResult> =>
                command.includes('#{client_pid}') ? answer() : fakeExec()(command)) as unknown as ReturnType<typeof fakeExec>;
            const { provider } = makeProvider({ exec });
            provider.handleTerminalOpened(unlabelled(PID));
            await wait(200_000); // every time it is asked again
            expect(exec.mock.calls.filter(c => c[0].includes('#{client_pid}')).length).toBe(5);
            expect(provider.mappedSlots()).toEqual([]);
        }

        const exec = liveExec({ list: [], pids: `${PID} ${name(0)}\n` });
        const { provider } = makeProvider({ exec });
        provider.handleTerminalOpened({ creationOptions: {}, processId: Promise.reject(new Error('gone')) } as unknown as import('vscode').Terminal);
        await new Promise(res => setTimeout(res, 300));
        expect(exec).not.toHaveBeenCalled();
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('re-reads the remote before opening: drops a session that ended and one that gained a client', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0), '1': name(1) } });
        const remote = { list: [owned(name(0), false, ME), owned(name(1), false, ME)], pids: '' };
        const exec = liveExec(remote);
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec, opened, reviveGraceMs: 10, reviveDeadlineMs: 30 });

        const init = provider.initialize();
        await provider.initialized;
        remote.list = [owned(name(0), true, ME)]; // 0 revived unseen; 1's shell exited
        await init;

        expect(opened).toEqual([]);
        expect(provider.mappedSlots()).toEqual([0]);
    });

    it('never lets one terminal\'s pending pid hold up the plan or the terminals that are ready', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const exec = liveExec({ list: [owned(name(0), true, ME)], pids: `${PID} ${name(0)}\n` });
        const stuck = { creationOptions: {}, processId: new Promise<number>(() => undefined) } as unknown as import('vscode').Terminal;
        const ready = unlabelled(PID);
        const { provider } = makeProvider({ state, exec, listTerminals: () => [stuck, ready], reviveGraceMs: 10, reviveDeadlineMs: 30 });

        const started = Date.now();
        const init = provider.initialize();
        await provider.initialized;
        const planned = Date.now() - started;
        const next = optionsOf(await provider.provideTerminalProfile());
        await init;

        expect(planned).toBeLessThan(1000); // the stuck pid would cost its full 2 s wait
        expect(targetSession(next)).toBe(name(1)); // the ready one was still recognised
    });

    it('leaves no trace of a pid lookup that lands after the provider was disposed', async () => {
        let release!: () => void;
        const gate = new Promise<void>(res => { release = res; });
        const base = liveExec({ list: [owned(name(0), true, ME)], pids: `${PID} ${name(0)}\n${PID + 1} ${name(1)}\n` });
        const exec = vi.fn(async (command: string): Promise<ExecResult> => {
            if (command.includes('#{client_pid}')) {
                await gate;
            }
            return base(command);
        }) as unknown as ReturnType<typeof fakeExec>;
        const state = fakeState();
        const { provider } = makeProvider({ state, exec });
        provider.handleTerminalOpened({
            creationOptions: { shellArgs: ['new-session', '-A', '-s', name(0)] },
            dispose: vi.fn(),
        } as unknown as import('vscode').Terminal);
        const duplicate = unlabelled(PID);
        const fresh = unlabelled(PID + 1);
        provider.handleTerminalOpened(duplicate);
        provider.handleTerminalOpened(fresh);
        await vi.waitFor(() => expect(exec.mock.calls.some(c => c[0].includes('#{client_pid}'))).toBe(true));

        provider.dispose(); // persistent terminals switched off meanwhile
        const update = vi.spyOn(state, 'update');
        release();
        await new Promise(res => setTimeout(res, 50));

        expect(duplicate.dispose).not.toHaveBeenCalled();
        expect(provider.mappedSlots()).toEqual([0]); // the tab that named its session; no pid match
        expect(update).not.toHaveBeenCalled();
    });

    it('asks the remote once (and retries once) for a burst of ordinary shells, not once per tab', async () => {
        const exec = liveExec({ list: [], pids: '' });
        const { provider } = makeProvider({ exec });

        for (let pid = 100; pid < 105; pid++) {
            provider.handleTerminalOpened(unlabelled(pid));
        }
        await new Promise(res => setTimeout(res, 700));

        expect(exec.mock.calls.filter(c => c[0].includes('#{client_pid}')).length).toBe(2);
        expect(provider.mappedSlots()).toEqual([]);
    });

    it('drops a queued reclaim once another machine\'s live client holds the session', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const remote = { list: [owned(name(0), true, ME)], pids: '' };
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec: liveExec(remote), opened, reviveGraceMs: 10, reviveDeadlineMs: 30 });

        const init = provider.initialize();
        await provider.initialized; // queued as a reclaim (-D) of our own stale client
        remote.list = [owned(name(0), true, OTHER)]; // the laptop attached it meanwhile
        await init;

        expect(opened).toEqual([]); // no -D against a live client of another machine
    });

    it('still reclaims when the re-read shows our own client on it', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({
            state, exec: liveExec({ list: [owned(name(0), true, ME)], pids: '' }), opened, reviveGraceMs: 10, reviveDeadlineMs: 30,
        });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]);
        expect(opened[0].shellArgs).toContain('-D');
    });

    it('still opens what the re-read confirms is wanted', async () => {
        const state = fakeState({ [SLOT_MAPPING_STATE_KEY]: { '0': name(0) } });
        const remote = { list: [owned(name(0), false, ME)], pids: '' };
        const opened: LaunchOptions[] = [];
        const { provider } = makeProvider({ state, exec: liveExec(remote), opened, reviveGraceMs: 10, reviveDeadlineMs: 30 });

        await provider.initialize();

        expect(opened.map(targetSession)).toEqual([name(0)]);
    });
});
