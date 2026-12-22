import * as vscode from 'vscode';
import { errorText } from './common/errorText';
import { isShellName, windowClosedAt, type RunningTerminal, type RunningTerminalsSnapshot } from './tmux/runningTerminals';
import { tabTitle } from './tmux/terminalOptions';
import type { GoToResult } from './tmux/terminalProvider';
import { canonicalWorkspaceKey } from './tmux/tmuxSession';

// "Go to Running Terminal...": the persistent terminals running on this host, in whichever
// folder, and what picking one does. Everything it needs from the connection, the terminal
// layer and the window is injected (`RunningTerminalsDeps`), so this file is the wording, the
// order and the mapping from a pick to an action, and nothing else.

/** What the pick needs to know and do. */
export interface RunningTerminalsDeps {
    /** The host as the user knows it, for the title. */
    readonly host: string;
    /** Whether this host can run persistent terminals (tmux found, not switched off). */
    readonly available: boolean;
    /** This window's client id (`clientIdentity.ts`). */
    readonly clientId: string;
    /** The folder open in this window, if any (`canonicalWorkspaceKey`). */
    readonly currentFolder: string | undefined;
    /** Ask the host. `undefined` (or a rejection): it could not be asked. */
    list(): Promise<RunningTerminalsSnapshot | undefined>;
    /** Sessions shown in this window right now. */
    openSessionNames(): ReadonlySet<string>;
    /** Bring a terminal of this window's folder to the front (`TmuxTerminalProvider.goTo`). */
    goTo(session: string): Promise<GoToResult>;
    /** `false` only when the folder is known to be gone; rejects when that cannot be told. */
    folderExists(folder: string): Promise<boolean>;
    /** Leave word for the window that has or opens the folder to bring this terminal to the front. */
    saveFocus(session: string): Promise<void>;
    /** Whether replacing this window would lose nothing: no folder and no terminal open. */
    canReuseWindow(): boolean;
    /** Whether the window with this client id has a `.code-workspace` open, not a folder. */
    isWorkspaceFileWindow(clientId: string): boolean;
    openFolder(folder: string, reuseWindow: boolean): void;
    showLog(): void;
    log(message: string): void;
}

/** What picking an entry does. */
export type RunningTerminalAction =
    | { readonly kind: 'go-to'; readonly session: string }
    /** `openIn`: the window of this machine that has it on screen. */
    | { readonly kind: 'open-folder'; readonly session: string; readonly folder: string; readonly openIn?: string }
    | { readonly kind: 'folder-unknown' };

export interface RunningTerminalItem extends vscode.QuickPickItem {
    readonly action?: RunningTerminalAction;
}

/** What the entries depend on besides the snapshot itself. */
export type RunningTerminalsView = Pick<RunningTerminalsDeps, 'clientId' | 'currentFolder'> & {
    readonly openHere: ReadonlySet<string>;
};

const SHOW_LOG = 'Show Log';
const MAX_PROGRAM_LENGTH = 40;

/** Text from the remote made safe to show: no control characters, and no `$(`, which a quick
 * pick would render as an icon. */
function displayText(text: string): string {
    return [...text].filter(ch => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f).join('').replace(/\$\(/g, '(');
}

/** The foreground program's name, or a word for it when the host reported none. */
export function programLabel(program: string): string {
    return displayText(program).trim().slice(0, MAX_PROGRAM_LENGTH) || 'terminal';
}

/** How long ago `at` was. Both are the remote's clock; a small skew never reads as the future. */
export function formatAge(now: number, at: number): string {
    const minutes = Math.floor(Math.max(0, now - at) / 60);
    if (minutes < 1) {
        return 'just now';
    }
    if (minutes < 60) {
        return `${minutes} min ago`;
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
        return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
    }
    const days = Math.floor(hours / 24);
    return days === 1 ? '1 day ago' : `${days} days ago`;
}

const OPEN_IN_ANOTHER_WINDOW = 'open in another window';

/** Where the terminal is open right now. */
export function terminalState(terminal: RunningTerminal, view: RunningTerminalsView): string {
    if (view.openHere.has(terminal.session)) {
        return 'open in this window';
    }
    // The window that had it is gone, though its client may linger for hours; or it is our own
    // leftover from before a reload.
    const closedAt = windowClosedAt(terminal);
    if (!terminal.attached || typeof closedAt === 'number' || terminal.owner === view.clientId) {
        return 'running in the background';
    }
    if (!terminal.owner || closedAt === 'unknown') {
        return 'open somewhere else';
    }
    const machine = (client: string): string => client.split('-')[0];
    return machine(terminal.owner) === machine(view.clientId) ? OPEN_IN_ANOTHER_WINDOW : 'open on another machine';
}

function isThisFolder(terminal: RunningTerminal, view: RunningTerminalsView): boolean {
    return view.openHere.has(terminal.session)
        || (terminal.folder !== undefined && canonicalWorkspaceKey(terminal.folder) === view.currentFolder);
}

/** The terminal as its tab names it, and its folder: two shells may have nothing else to tell them
 * apart. */
function whichOne({ folder, slot }: RunningTerminal): string {
    return folder === undefined ? `terminal ${slot + 1}` : displayText([tabTitle(folder, slot), folder].filter(Boolean).join(' · '));
}

function terminalItem(terminal: RunningTerminal, now: number | undefined, view: RunningTerminalsView): RunningTerminalItem {
    const { session, folder } = terminal;
    const state = terminalState(terminal, view);
    let action: RunningTerminalAction = { kind: 'folder-unknown' };
    if (isThisFolder(terminal, view)) {
        action = { kind: 'go-to', session };
    } else if (folder !== undefined) {
        action = { kind: 'open-folder', session, folder, ...(state === OPEN_IN_ANOTHER_WINDOW ? { openIn: terminal.owner } : {}) };
    }
    return {
        label: programLabel(terminal.program),
        description: whichOne(terminal),
        // Without the remote's clock an age would be a guess, so only the state is shown.
        detail: now === undefined
            ? state
            : `last output ${formatAge(now, terminal.lastOutputAt)} · opened ${formatAge(now, terminal.createdAt)} · ${state}`,
        action,
    };
}

/** Programs before bare shells, then the latest output first. */
function byInterest(a: RunningTerminal, b: RunningTerminal): number {
    return Number(isShellName(a.program)) - Number(isShellName(b.program))
        || b.lastOutputAt - a.lastOutputAt
        || a.session.localeCompare(b.session);
}

/** The entries: this folder's terminals, other folders', then those whose folder is unknown. */
export function buildRunningTerminalItems(snapshot: RunningTerminalsSnapshot, view: RunningTerminalsView): RunningTerminalItem[] {
    const sorted = [...snapshot.terminals].sort(byInterest);
    const here = sorted.filter(terminal => isThisFolder(terminal, view));
    const elsewhere = sorted.filter(terminal => !isThisFolder(terminal, view));
    const groups: [string, RunningTerminal[]][] = [
        ['this folder', here],
        ['other folders', elsewhere.filter(terminal => terminal.folder !== undefined)],
        ['folder unknown', elsewhere.filter(terminal => terminal.folder === undefined)],
    ];
    return groups.filter(([, terminals]) => terminals.length > 0).flatMap(([label, terminals]) => [
        { label, kind: vscode.QuickPickItemKind.Separator },
        ...terminals.map(terminal => terminalItem(terminal, snapshot.now, view)),
    ]);
}

// Notifications are not awaited unless they carry a button: they settle only when dismissed.
function inform(message: string): void {
    void vscode.window.showInformationMessage(message);
}

async function reportFailure(message: string, deps: Pick<RunningTerminalsDeps, 'showLog'>): Promise<void> {
    if (await vscode.window.showErrorMessage(message, SHOW_LOG) === SHOW_LOG) {
        deps.showLog();
    }
}

/** Bring a terminal of this window's folder to the front and say why when that did not happen. */
export async function goToTerminal(session: string, deps: Pick<RunningTerminalsDeps, 'goTo' | 'showLog'>): Promise<void> {
    const result = await deps.goTo(session);
    switch (result) {
        case 'shown':
        case 'opened':
        case 'declined': // the user has just answered the take-over question
            return;
        case 'busy-elsewhere':
            return inform('This terminal is open on another machine.');
        case 'gone':
            return inform('This terminal has ended in the meantime.');
        case 'other-folder':
        case 'unreachable':
            return reportFailure('Could not open this terminal.', deps);
        default:
            return unhandled(result);
    }
}

function unhandled(value: never): never {
    throw new Error(`unhandled result: ${String(value)}`);
}

/** Open the terminal's own folder, which brings a window that has it open to the front; whichever
 * window it is then shows the terminal. */
async function openItsFolder({ session, folder, openIn }: Extract<RunningTerminalAction, { kind: 'open-folder' }>, deps: RunningTerminalsDeps): Promise<void> {
    if (openIn !== undefined && deps.isWorkspaceFileWindow(openIn)) {
        // Opening the folder would not find that window but open a second one.
        return inform('This terminal is open in another window.');
    }
    let exists: boolean;
    try {
        exists = await deps.folderExists(folder);
    } catch (err) {
        deps.log(`running terminals: could not check the folder: ${errorText(err)}`);
        return reportFailure(`Could not open the folder of this terminal: ${displayText(folder)}`, deps);
    }
    if (!exists) {
        return inform(`The folder of this terminal no longer exists: ${displayText(folder)}`);
    }
    try {
        await deps.saveFocus(session);
    } catch (err) {
        // The folder still opens with its terminals; this one is just not brought to the front.
        deps.log(`running terminals: could not remember which terminal to show: ${errorText(err)}`);
    }
    deps.openFolder(folder, deps.canReuseWindow());
}

async function perform(action: RunningTerminalAction, deps: RunningTerminalsDeps): Promise<void> {
    switch (action.kind) {
        case 'go-to':
            return goToTerminal(action.session, deps);
        case 'open-folder':
            return openItsFolder(action, deps);
        case 'folder-unknown':
            return inform('This terminal cannot be opened from here because its folder is not known. '
                + 'It may have been started through a different address for this host: connect the way you did before to get it back.');
        default:
            return unhandled(action);
    }
}

/** What the pick ended with; `dismissed` includes closing it while the host was being asked. */
type Picked = RunningTerminalAction | 'dismissed' | 'unreachable' | 'empty';

/** Show the pick at once, busy until the host has answered. */
function pickTerminal(deps: RunningTerminalsDeps): Promise<Picked> {
    const pick = vscode.window.createQuickPick<RunningTerminalItem>();
    pick.title = `Running Terminals on ${displayText(deps.host)}`;
    pick.placeholder = 'Select a terminal to go to';
    pick.matchOnDescription = true;
    pick.matchOnDetail = true;
    pick.busy = true;

    return new Promise<Picked>(resolve => {
        // The first outcome wins; hiding the pick afterwards resolves an already settled promise.
        const finish = (outcome: Picked): void => {
            resolve(outcome);
            pick.hide();
        };
        pick.onDidAccept(() => {
            const action = pick.selectedItems[0]?.action;
            if (action) {
                finish(action);
            }
        });
        pick.onDidHide(() => {
            resolve('dismissed');
            pick.dispose();
        });
        pick.show();

        deps.list().then(snapshot => {
            if (!snapshot) {
                finish('unreachable');
            } else if (snapshot.terminals.length === 0) {
                finish('empty');
            } else {
                pick.items = buildRunningTerminalItems(snapshot, {
                    clientId: deps.clientId, currentFolder: deps.currentFolder, openHere: deps.openSessionNames(),
                });
                pick.busy = false;
            }
        }).catch((err: unknown) => {
            deps.log(`running terminals: could not list them: ${errorText(err)}`);
            finish('unreachable');
        });
    });
}

/** The "Go to Running Terminal..." command. Dismissing the pick does nothing. */
export async function goToRunningTerminal(deps: RunningTerminalsDeps): Promise<void> {
    if (!deps.available) {
        return inform('Persistent terminals are not available on this host.');
    }
    const picked = await pickTerminal(deps);
    if (picked === 'dismissed') {
        return;
    }
    if (picked === 'unreachable') {
        return reportFailure('Could not list the terminals on this host.', deps);
    }
    if (picked === 'empty') {
        return inform('No persistent terminals are running on this host.');
    }
    return perform(picked, deps);
}
