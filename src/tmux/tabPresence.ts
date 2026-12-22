import type * as vscode from 'vscode';
import { DeadlineError, withDeadline } from '../common/deadline';
import { delay } from '../common/delay';
import { errorText } from '../common/errorText';

// Whether a tab the API lists is really there.
//
// A tab dragged to another window is not, and nothing says so: VS Code takes it out of its group
// before it disposes it, and with it goes the listener that reports the close. The terminal stays
// in `window.terminals`, looks like any other, and `show()` on it silently does nothing (VSCodium
// 1.143, `TerminalService` `onDidRequestDetach` and `MainThreadTerminalService.$show`). What a real
// tab does and a phantom does not is become the active one.

/** VS Code's active terminal, injected so that this is testable. */
export interface ActiveTab {
    current(): vscode.Terminal | undefined;
    /** `workbench.action.terminal.focus`: focuses the terminal VS Code itself has as active. */
    focus(): Thenable<unknown>;
}

/** How long a real tab gets to become the active one. It takes milliseconds. One slower than this
 * is taken for a phantom, which costs it its place, not its session: the terminal gets a new tab,
 * and the old one is disposed (`WindowTabs.letGo`). */
const BECOMES_ACTIVE_MS = 1000;
const POLL_MS = 25;

/** VS Code's words for a terminal it no longer has. */
const NO_SUCH_TERMINAL_RE = /Terminal with ID .* does not exist/;

/** Bring `terminal`'s tab to the front. False: there is no such tab. */
export async function bringToFront(terminal: vscode.Terminal, activeTab: ActiveTab | undefined): Promise<boolean> {
    const wasActive = activeTab?.current() === terminal;
    terminal.show();
    if (activeTab === undefined) {
        return true;
    }
    if (wasActive) {
        return isTheActiveOne(terminal, activeTab);
    }
    for (let waited = 0; activeTab.current() !== terminal; waited += POLL_MS) {
        if (waited >= BECOMES_ACTIVE_MS) {
            return false;
        }
        await delay(POLL_MS);
    }
    return true;
}

/**
 * For a terminal the API names as active already. That may be a leftover: a tab dragged out of the
 * editor area, or out of the first pane of a split, stays the active one until another becomes it.
 * VS Code's own command starts from what VS Code has as active. For a real tab it does what the
 * caller wants anyway. For a phantom it fails, or corrects the API on the way (that arrives before
 * its answer does). It opens a terminal only when there is no active one, and here there is.
 */
async function isTheActiveOne(terminal: vscode.Terminal, activeTab: ActiveTab): Promise<boolean> {
    try {
        await withDeadline(Promise.resolve(activeTab.focus()), BECOMES_ACTIVE_MS, 'focusing the terminal');
    } catch (err) {
        return err instanceof DeadlineError || !NO_SUCH_TERMINAL_RE.test(errorText(err));
    }
    return activeTab.current() === terminal;
}
