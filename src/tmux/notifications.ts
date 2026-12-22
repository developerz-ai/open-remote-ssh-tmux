import * as vscode from 'vscode';
import type { LifetimeFacts, TmuxUnavailableReason } from './tmuxBootstrap';

// Everything the terminal layer says to the user, and when. All of it non-modal, in plain
// words (no tmux), and at most once per occasion.

/** Text of the take-over offer: one non-modal notification, no tmux wording. */
export const HAND_OFF_OFFER_MESSAGE = 'This workspace\'s terminals are open on another machine.';
export const HAND_OFF_TAKE_OVER = 'Take over';
export const HAND_OFF_NOT_NOW = 'Not now';

/** Ask whether to take this workspace's terminals over from another machine still using them
 * (`remote.SSH.tmux.handOff` `auto`/`ask`). Only an explicit click on "Take over" counts;
 * dismissing the notification is "not now". */
export async function offerHandOff(): Promise<boolean> {
    const choice = await vscode.window.showInformationMessage(HAND_OFF_OFFER_MESSAGE, HAND_OFF_TAKE_OVER, HAND_OFF_NOT_NOW);
    return choice === HAND_OFF_TAKE_OVER;
}

/** Buttons of the offer that follows turning persistent terminals off. */
export const CLOSE_BACKGROUND_TERMINALS = 'Close them';
export const KEEP_BACKGROUND_TERMINALS = 'Keep';

/** Text of that offer: plain language, no internals. */
export function backgroundTerminalsMessage(count: number): string {
    return count === 1
        ? '1 background terminal from this workspace is still running.'
        : `${count} background terminals from this workspace are still running.`;
}

/**
 * After persistent terminals are switched off: if this workspace still has sessions running
 * on the remote, say so once and offer to close them — otherwise they would run on where
 * nothing in this window will show them again. "Close them" is the kill command's own path
 * (`closeWorkspaceSessions`, injected as `close`); anything else keeps them (connect-time housekeeping ages them
 * out eventually). `stillOff` is asked again after every wait: the notification can stay up for
 * hours, and once terminals are back on those sessions are the user's open tabs.
 */
export async function offerBackgroundCleanup(deps: {
    /** How many of this workspace's sessions run; `undefined` when that could not be asked. */
    count(): Promise<number | undefined>;
    /** Close them and tell the user what happened. */
    close(): Promise<void>;
    ask(message: string, ...items: string[]): Thenable<string | undefined>;
    stillOff(): boolean;
}): Promise<void> {
    const count = await deps.count();
    if (!count || !deps.stillOff()) {
        return;
    }
    const choice = await deps.ask(backgroundTerminalsMessage(count), CLOSE_BACKGROUND_TERMINALS, KEEP_BACKGROUND_TERMINALS);
    if (choice === CLOSE_BACKGROUND_TERMINALS && deps.stillOff()) {
        await deps.close();
    }
}

/** The one-time warning for a host that ends a user's processes at logout. No internals. */
export const LIFETIME_WARNING_MESSAGE =
    'Terminals on this host may not survive a disconnect: the host ends your processes when you log out.';

export const LIFETIME_LEARN_MORE = 'Learn more';

export const LIFETIME_DOCS_URL =
    'https://github.com/developerz-ai/open-remote-ssh-tmux/blob/main/docs/troubleshooting.md#terminals-closed-after-disconnect';

/** globalState key: canonical host keys whose lifetime warning the user has dismissed. */
const LIFETIME_DISMISSED_STATE_KEY = 'tmux.lifetimeWarningDismissed.v1';

/**
 * Warn, once per host, when the remote ends a user's processes at logout (systemd-logind
 * `KillUserProcesses=yes`): every terminal then dies on disconnect, which is otherwise silent
 * and looks like this extension failing. Detection only — no wrapper around the server start.
 * Any answer to the notification (a button or closing it) is remembered in globalState, so a
 * host is never warned about again; a host already dismissed is not even probed.
 */
export async function maybeWarnTerminalLifetime(
    hostKey: string,
    deps: {
        probe(): Promise<LifetimeFacts>;
        readonly state: { get<T>(key: string, defaultValue: T): T; update(key: string, value: unknown): Thenable<void> };
        show(message: string, ...items: string[]): Thenable<string | undefined>;
        openDocs(url: string): void;
        readonly log: { trace(message: string): void };
    },
): Promise<void> {
    if (deps.state.get<string[]>(LIFETIME_DISMISSED_STATE_KEY, []).includes(hostKey)) {
        return;
    }
    const facts = await deps.probe();
    deps.log.trace(`Terminal lifetime: KillUserProcesses=${facts.killUserProcesses ?? 'unknown'} `
        + `Linger=${facts.linger ?? 'unknown'} -> ${facts.lifetimeRisk ? 'at risk' : 'ok'}`);
    if (!facts.lifetimeRisk) {
        return;
    }
    const choice = await deps.show(LIFETIME_WARNING_MESSAGE, LIFETIME_LEARN_MORE);
    const dismissed = deps.state.get<string[]>(LIFETIME_DISMISSED_STATE_KEY, []);
    await deps.state.update(LIFETIME_DISMISSED_STATE_KEY, [...dismissed.filter(key => key !== hostKey), hostKey]);
    if (choice === LIFETIME_LEARN_MORE) {
        deps.openDocs(LIFETIME_DOCS_URL);
    }
}

/**
 * The error shown when `remote.SSH.tmux.enabled` is `'on'` (persistent terminals required) but
 * the remote cannot provide them — the one enablement path that surfaces to the user instead of
 * silently degrading (`'auto'`). Says what would help on THIS remote: "install tmux" is no
 * advice on Windows, nor where the installed one is just too old.
 */
export function tmuxRequiredMessage(reason: TmuxUnavailableReason | undefined): string {
    const required = 'remote.SSH.tmux.enabled is set to "on" (persistent terminals required), but';
    switch (reason) {
        case 'windows':
            return `${required} they are not supported on Windows remotes. Set the setting to "auto" or "off".`;
        case 'too-old':
            return `${required} the tmux on this remote is too old. Update tmux, or set the setting to "auto" or "off".`;
        default:
            return `${required} tmux is not available on this remote. Install tmux, or set the setting to "auto" or "off".`;
    }
}

/** Tell the user who required persistent terminals (`on`) that this remote cannot have them. */
export function showTmuxRequired(reason: TmuxUnavailableReason | undefined): void {
    void vscode.window.showErrorMessage(tmuxRequiredMessage(reason));
}

/** Run `action` once per distinct key, never again for the same one. */
export function oncePerKey<Args extends unknown[]>(action: (key: string, ...args: Args) => void): (key: string, ...args: Args) => void {
    const seen = new Set<string>();
    return (key, ...args) => {
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        action(key, ...args);
    };
}
