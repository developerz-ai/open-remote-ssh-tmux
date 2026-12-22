import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildRunningTerminalItems, formatAge, goToRunningTerminal, goToTerminal, programLabel, terminalState,
    type RunningTerminalItem, type RunningTerminalsDeps,
} from '../src/runningTerminalsPick';
import type { RunningTerminal, RunningTerminalsSnapshot } from '../src/tmux/runningTerminals';
import type { GoToResult } from '../src/tmux/terminalProvider';
import { createdQuickPicks, QuickPickItemKind, shownMessages, window as mockWindow, type MockQuickPick } from './mocks/vscode';

const NOW = 1_800_000_000;
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ME = 'aaaaaaaa-11111111';
const MY_OTHER_WINDOW = 'aaaaaaaa-22222222';
const OTHER_MACHINE = 'bbbbbbbb-33333333';

const terminal = (over: Partial<RunningTerminal> = {}): RunningTerminal => ({
    session: 'code-0123456789ab-0', slot: 0, program: 'claude', folder: '/srv/api',
    createdAt: NOW - 2 * DAY, lastOutputAt: NOW - 3 * MINUTE, lastInputAt: NOW - HOUR, attached: false, ...over,
});
const snapshot = (...terminals: RunningTerminal[]): RunningTerminalsSnapshot => ({ now: NOW, terminals });
const view = (over: { currentFolder?: string; openHere?: string[] } = {}) =>
    ({ clientId: ME, currentFolder: over.currentFolder, openHere: new Set(over.openHere) });
const labels = (items: readonly RunningTerminalItem[]): string[] =>
    items.map(item => (item.kind === QuickPickItemKind.Separator ? `--${item.label}` : item.label));

describe('formatAge', () => {
    it.each([
        [0, 'just now'], [59, 'just now'], [MINUTE, '1 min ago'], [3 * MINUTE, '3 min ago'], [HOUR - 1, '59 min ago'],
        [HOUR, '1 hour ago'], [5 * HOUR, '5 hours ago'], [DAY - 1, '23 hours ago'], [DAY, '1 day ago'], [2 * DAY, '2 days ago'],
        [-30, 'just now'],
    ])('%i s reads "%s"', (seconds, text) => {
        expect(formatAge(NOW, NOW - seconds)).toBe(text);
    });
});

describe('programLabel', () => {
    it('drops control characters and icon syntax, caps the length, and is never empty', () => {
        expect(programLabel('cla\x1b[2Jude\n')).toBe('cla[2Jude');
        expect(programLabel('$(trash)rm')).toBe('(trash)rm');
        expect(programLabel('x'.repeat(100))).toHaveLength(40);
        expect(programLabel('\x07 ')).toBe('terminal');
    });
});

describe('terminalState', () => {
    it.each<[string, Partial<RunningTerminal>, string]>([
        ['nobody is on it', {}, 'running in the background'],
        ['another window of this machine', { attached: true, owner: MY_OTHER_WINDOW }, 'open in another window'],
        ['another machine', { attached: true, owner: OTHER_MACHINE }, 'open on another machine'],
        ['an unknown client', { attached: true }, 'open somewhere else'],
        ['a client whose window closed', { attached: true, owner: OTHER_MACHINE, closedBy: { client: OTHER_MACHINE, at: NOW } }, 'running in the background'],
        // The host noticed the end of that window's old connection only after it had a new one.
        ['a client whose window is back', { attached: true, owner: OTHER_MACHINE, lastInputAt: NOW, closedBy: { client: OTHER_MACHINE, at: NOW - 1 } }, 'open on another machine'],
        ['a client that may or may not be back', { attached: true, owner: OTHER_MACHINE, lastInputAt: undefined, closedBy: { client: OTHER_MACHINE, at: NOW } }, 'open somewhere else'],
        ['nobody is on it, whatever is unknown', { owner: OTHER_MACHINE, lastInputAt: undefined, closedBy: { client: OTHER_MACHINE, at: NOW } }, 'running in the background'],
        ['our own leftover client, last input unknown', { attached: true, owner: ME, lastInputAt: undefined, closedBy: { client: ME, at: NOW } }, 'running in the background'],
        ['a client that took over from a closed window', { attached: true, owner: OTHER_MACHINE, closedBy: { client: ME, at: NOW } }, 'open on another machine'],
        ['our own leftover client', { attached: true, owner: ME }, 'running in the background'],
    ])('%s', (_case, over, expected) => {
        expect(terminalState(terminal(over), view())).toBe(expected);
    });

    it('open here wins over what the host reports', () => {
        const one = terminal({ attached: true, owner: ME });
        expect(terminalState(one, view({ openHere: [one.session] }))).toBe('open in this window');
    });
});

describe('buildRunningTerminalItems', () => {
    it('groups by folder; programs before shells, then the latest output', () => {
        const items = buildRunningTerminalItems(snapshot(
            terminal({ session: 's1', program: 'bash', folder: '/w', lastOutputAt: NOW }),
            terminal({ session: 's2', program: 'npm', folder: '/w', lastOutputAt: NOW - HOUR }),
            terminal({ session: 's3', program: 'claude', folder: '/w', lastOutputAt: NOW - MINUTE }),
            terminal({ session: 's4', program: 'cargo', folder: '/other' }),
            terminal({ session: 's5', program: 'vim', folder: undefined }),
        ), view({ currentFolder: '/w' }));
        expect(labels(items)).toEqual(['--this folder', 'claude', 'npm', 'bash', '--other folders', 'cargo', '--folder unknown', 'vim']);
    });

    it('describes an entry', () => {
        const [, item] = buildRunningTerminalItems(snapshot(terminal({ attached: true, owner: OTHER_MACHINE })), view());
        expect(item).toMatchObject({
            label: 'claude', description: 'api · /srv/api', detail: 'last output 3 min ago · opened 2 days ago · open on another machine',
        });
    });

    // Two shells opened in the same minute differ in nothing else.
    it('names an entry like its tab, so that two alike can be told apart', () => {
        const items = buildRunningTerminalItems(snapshot(
            terminal({ session: 's1', slot: 0 }), terminal({ session: 's2', slot: 1 }),
            terminal({ session: 's3', slot: 1, folder: undefined }),
        ), view());
        expect(items.filter(item => item.action).map(item => item.description)).toEqual(['api · /srv/api', 'api 2 · /srv/api', 'terminal 2']);
    });

    it('takes a folder an older version wrote with a slash at the end for the same folder', () => {
        const [, item] = buildRunningTerminalItems(snapshot(terminal({ session: 's1', folder: '/srv/api/' })), view({ currentFolder: '/srv/api' }));
        expect(item.action).toEqual({ kind: 'go-to', session: 's1' });
    });

    it('shows no age when the host sent no clock', () => {
        const [, item] = buildRunningTerminalItems({ terminals: [terminal()] }, view());
        expect(item.detail).toBe('running in the background');
    });

    it('keeps a terminal open here under "this folder" though its folder is unproven', () => {
        const items = buildRunningTerminalItems(snapshot(terminal({ session: 's1', folder: undefined })), view({ currentFolder: '/w', openHere: ['s1'] }));
        expect(items[0].label).toBe('this folder');
        expect(items[1].action).toEqual({ kind: 'go-to', session: 's1' });
    });
});

describe('goToRunningTerminal', () => {
    /** The result of `showErrorMessage`: the button the user clicks. */
    let clicked: string | undefined;

    beforeEach(() => {
        createdQuickPicks.length = 0;
        shownMessages.information.length = 0;
        shownMessages.error.length = 0;
        clicked = undefined;
        vi.spyOn(mockWindow, 'showErrorMessage').mockImplementation((...message: unknown[]) => {
            shownMessages.error.push(message);
            return Promise.resolve(clicked);
        });
    });

    const depsWith = (over: Partial<RunningTerminalsDeps> = {}) => ({
        host: 'dev', available: true, clientId: ME, currentFolder: '/w' as string | undefined,
        list: vi.fn(async (): Promise<RunningTerminalsSnapshot | undefined> => snapshot(terminal({ session: 'here', folder: '/w' }), terminal({ session: 'there' }))),
        openSessionNames: () => new Set<string>(),
        goTo: vi.fn(async (): Promise<GoToResult> => 'shown'),
        folderExists: vi.fn(async () => true),
        saveFocus: vi.fn(async () => undefined),
        isWorkspaceFileWindow: vi.fn<(owner: string) => boolean>(() => false),
        canReuseWindow: () => false,
        openFolder: vi.fn(),
        showLog: vi.fn(),
        log: vi.fn(),
        ...over,
    });

    const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
    const currentPick = (): MockQuickPick<RunningTerminalItem> => createdQuickPicks.at(-1) as MockQuickPick<RunningTerminalItem>;

    /** Run the command and choose the entry for `session` (or the unknown-folder one). */
    async function choose(deps: RunningTerminalsDeps, matches: (item: RunningTerminalItem) => boolean): Promise<void> {
        const done = goToRunningTerminal(deps);
        await settle();
        const item = currentPick().items.find(matches);
        expect(item).toBeDefined();
        currentPick().accept(item);
        await done;
    }
    const session = (name: string) => (item: RunningTerminalItem): boolean =>
        item.action !== undefined && 'session' in item.action && item.action.session === name;

    it('is on screen, busy, before the host answers', async () => {
        const deps = depsWith({ list: () => new Promise(() => { /* still asking */ }) });
        void goToRunningTerminal(deps);
        await settle();
        expect(currentPick()).toMatchObject({ shown: true, busy: true, title: 'Running Terminals on dev', placeholder: 'Select a terminal to go to' });
    });

    it('does nothing when dismissed, while asking or after', async () => {
        let answer!: (value: RunningTerminalsSnapshot) => void;
        const deps = depsWith({ list: () => new Promise(resolve => { answer = resolve; }) });
        const done = goToRunningTerminal(deps);
        await settle();
        currentPick().hide();
        await done;
        answer(snapshot());
        await settle();
        expect(currentPick().disposed).toBe(true);
        expect([shownMessages.information, shownMessages.error]).toEqual([[], []]);
        expect(deps.goTo).not.toHaveBeenCalled();
        expect(deps.openFolder).not.toHaveBeenCalled();
    });

    it('says so when the host has no persistent terminals to offer', async () => {
        const unavailable = depsWith({ available: false });
        await goToRunningTerminal(unavailable);
        await goToRunningTerminal(depsWith({ list: async () => snapshot() }));
        expect(shownMessages.information).toEqual([
            ['Persistent terminals are not available on this host.'], ['No persistent terminals are running on this host.'],
        ]);
        expect(unavailable.list).not.toHaveBeenCalled();
    });

    it.each([
        ['could not be asked', async () => undefined],
        ['failed', async () => { throw new Error('no connection'); }],
    ])('never calls it empty when the host %s, and offers the log', async (_case, list) => {
        clicked = 'Show Log';
        const deps = depsWith({ list });
        await goToRunningTerminal(deps);
        expect(shownMessages.error).toEqual([['Could not list the terminals on this host.', 'Show Log']]);
        expect(shownMessages.information).toEqual([]);
        expect(deps.showLog).toHaveBeenCalledTimes(1);
    });

    it.each<[GoToResult, string | undefined]>([
        ['shown', undefined], ['opened', undefined], ['declined', undefined],
        ['busy-elsewhere', 'This terminal is open on another machine.'],
        ['gone', 'This terminal has ended in the meantime.'],
    ])('a terminal of this folder: %s', async (result, message) => {
        const deps = depsWith({ goTo: vi.fn(async () => result) });
        await choose(deps, session('here'));
        expect(deps.goTo).toHaveBeenCalledWith('here');
        expect(shownMessages.information).toEqual(message ? [[message]] : []);
        expect(shownMessages.error).toEqual([]);
        expect(deps.openFolder).not.toHaveBeenCalled();
    });

    it.each<GoToResult>(['unreachable', 'other-folder'])('a terminal of this folder: %s is a failure', async result => {
        await choose(depsWith({ goTo: async () => result }), session('here'));
        expect(shownMessages.error).toEqual([['Could not open this terminal.', 'Show Log']]);
    });

    it('another folder: remembers the terminal, then opens its folder', async () => {
        const order: string[] = [];
        const deps = depsWith({
            canReuseWindow: () => true,
            saveFocus: async name => { order.push(`focus ${name}`); },
            openFolder: (folder, reuse) => { order.push(`open ${folder} ${reuse}`); },
        });
        await choose(deps, session('there'));
        expect(order).toEqual(['focus there', 'open /srv/api true']);
        expect(deps.goTo).not.toHaveBeenCalled();
    });

    // Opening the folder brings the window that has it to the front, and that window looks for
    // word when it gets there.
    it('open in another window on that folder: goes to the window, which shows the terminal', async () => {
        const deps = depsWith({ list: async () => snapshot(terminal({ session: 'there', attached: true, owner: MY_OTHER_WINDOW })) });
        await choose(deps, session('there'));
        expect(deps.isWorkspaceFileWindow).toHaveBeenCalledWith(MY_OTHER_WINDOW);
        expect(deps.openFolder).toHaveBeenCalledWith('/srv/api', false);
        expect(deps.saveFocus).toHaveBeenCalledWith('there');
    });

    // That window is not on the folder but on a .code-workspace with it: opening the folder would
    // open a second window, which would want the same terminals.
    it('open in another window on a workspace file: says so and opens nothing', async () => {
        const deps = depsWith({
            list: async () => snapshot(terminal({ session: 'there', attached: true, owner: MY_OTHER_WINDOW })),
            isWorkspaceFileWindow: () => true,
        });
        await choose(deps, session('there'));
        expect(shownMessages.information).toEqual([['This terminal is open in another window.']]);
        expect(deps.openFolder).not.toHaveBeenCalled();
        expect(deps.saveFocus).not.toHaveBeenCalled();
    });

    it('no longer open in the workspace file\'s window: opens its folder', async () => {
        const deps = depsWith({
            list: async () => snapshot(terminal({ session: 'there', owner: MY_OTHER_WINDOW })),
            isWorkspaceFileWindow: () => true,
        });
        await choose(deps, session('there'));
        expect(deps.openFolder).toHaveBeenCalledTimes(1);
        expect(deps.saveFocus).toHaveBeenCalledWith('there');
    });

    // "Show" on the away notice, which can have been up for hours.
    it.each<[GoToResult, unknown[], unknown[]]>([
        ['shown', [], []],
        ['gone', [['This terminal has ended in the meantime.']], []],
        ['unreachable', [], [['Could not open this terminal.', 'Show Log']]],
    ])('goToTerminal, without a pick: %s', async (result, information, error) => {
        await goToTerminal('here', depsWith({ goTo: async () => result }));
        expect(createdQuickPicks).toEqual([]);
        expect([shownMessages.information, shownMessages.error]).toEqual([information, error]);
    });

    it('another folder that is gone: says so and opens nothing', async () => {
        const deps = depsWith({ folderExists: async () => false });
        await choose(deps, session('there'));
        expect(shownMessages.information).toEqual([['The folder of this terminal no longer exists: /srv/api']]);
        expect(deps.saveFocus).not.toHaveBeenCalled();
        expect(deps.openFolder).not.toHaveBeenCalled();
    });

    it('another folder that cannot be checked is not called gone', async () => {
        const deps = depsWith({ folderExists: async () => { throw new Error('EACCES'); } });
        await choose(deps, session('there'));
        expect(shownMessages.error).toEqual([['Could not open the folder of this terminal: /srv/api', 'Show Log']]);
        expect(deps.openFolder).not.toHaveBeenCalled();
    });

    it('still opens the folder when the terminal could not be remembered', async () => {
        const deps = depsWith({ saveFocus: async () => { throw new Error('storage'); } });
        await choose(deps, session('there'));
        expect(deps.openFolder).toHaveBeenCalledWith('/srv/api', false);
        expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('storage'));
    });

    it('an unknown folder explains itself and touches nothing', async () => {
        const deps = depsWith({ list: async () => snapshot(terminal({ folder: undefined })) });
        await choose(deps, item => item.action?.kind === 'folder-unknown');
        expect(shownMessages.information[0][0]).toMatch(/its folder is not known/);
        expect(deps.openFolder).not.toHaveBeenCalled();
        expect(deps.goTo).not.toHaveBeenCalled();
    });

    // The feature must read as the editor's own: no word of what keeps the terminals alive.
    it('never says tmux, session or attach, nor shows a session name', async () => {
        const name = 'code-0123456789ab-0';
        const shown: unknown[] = [];
        for (const result of ['busy-elsewhere', 'declined', 'gone', 'other-folder', 'unreachable'] as const) {
            await choose(depsWith({ list: async () => snapshot(terminal({ session: name, folder: '/w' })), goTo: async () => result }), session(name));
        }
        await choose(depsWith({ list: async () => snapshot(terminal({ session: name, folder: undefined })) }), item => item.action !== undefined);
        await goToRunningTerminal(depsWith({ available: false }));
        await goToRunningTerminal(depsWith({ list: async () => snapshot() }));
        await goToRunningTerminal(depsWith({ list: async () => undefined }));
        for (const pick of createdQuickPicks) {
            shown.push(pick.title, pick.placeholder, ...(pick.items as RunningTerminalItem[]).map(({ label, description, detail }) => ({ label, description, detail })));
        }
        expect(JSON.stringify([shown, shownMessages.information, shownMessages.error])).not.toMatch(/tmux|session|attach|code-0123/i);
    });
});
