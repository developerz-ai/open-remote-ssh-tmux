import * as vscode from 'vscode';
import { pasteClipboardImage, sweepOldImages } from './clipboard/pasteImage';
import { withDeadline } from './common/deadline';
import type Log from './common/logger';
import { lazyExec, type ConnectionSource } from './connectionExec';
import type { RawExec } from './tmux/remoteExec';

// The clipboard bridge (`clipboard/*`) as this window uses it: the paste command, and the
// connect-time sweep of what it uploaded, both over the current SSH connection.

/** What the paste needs to know about the window's connection. */
export interface PasteConnection extends ConnectionSource {
    getAuthority(): string | undefined;
    getRemotePlatform(): string | undefined;
}

/** Per-command deadline for the clipboard image paste's remote commands (home lookup,
 * private-directory create). Generous: the user is waiting on an image upload over a link
 * that may be slow, and a missed deadline turns into a visible "could not paste" error. */
export const CLIPBOARD_PASTE_DEADLINE_MS = 60000;

/** Per-command deadline for the connect-time image sweep — background housekeeping, so it
 * gives up sooner; a missed sweep is retried on the next window. */
export const CLIPBOARD_SWEEP_DEADLINE_MS = 15000;

/**
 * {@link lazyExec} with a deadline per call, for the clipboard bridge. Raw shape kept (no
 * exit-code wrapping): `src/clipboard/*` parses plain stdout/stderr and is independent of
 * the tmux layer. Only the remote commands are bounded here; the image bytes themselves go
 * through `workspace.fs`, which the clipboard module owns.
 */
export function clipboardExec(resolver: ConnectionSource, deadlineMs: number): RawExec {
    const exec = lazyExec(resolver);
    return (command: string) => withDeadline(exec(command), deadlineMs, 'the remote command');
}

/**
 * Paste a LOCAL screenshot into the focused REMOTE terminal: the clipboard lives on this
 * machine, the tool that needs the image (e.g. Claude Code) runs on the server, and nothing
 * bridges them. Falls back to an ordinary paste whenever there is no image on the clipboard,
 * so the keybinding never swallows a normal text paste.
 */
export async function pasteImageIntoTerminal(resolver: PasteConnection, logger: Log): Promise<void> {
    // The authority the resolver was asked for, and nothing else: it is set as soon as a
    // connect starts, folder or not, and only in a window this extension connects. The
    // open folder's own authority names a WSL or container remote just as readily, and
    // the image then failed to upload where an ordinary paste was wanted.
    const authority = resolver.getAuthority();
    let handled = false;
    if (resolver.getRemotePlatform() === 'windows') {
        // Same graceful-degradation contract the tmux layer honours (CLAUDE.md: Windows
        // remotes degrade, they never break). Everything downstream of the upload is
        // POSIX — `printf %s "$HOME"`, `mkdir -p -m 700`, `find -mmin -delete` — so on a
        // Windows remote the paste got as far as producing a generic error toast and,
        // because a failed upload counts as "handled", swallowed the text paste with it.
        // Falling through here gives the user their ordinary paste back.
        logger.info('clipboard image: the remote is Windows — pasting as text');
    } else if (authority) {
        handled = await pasteClipboardImage({
            exec: clipboardExec(resolver, CLIPBOARD_PASTE_DEADLINE_MS),
            log: logger,
            platform: process.platform,
            authority,
        });
    } else {
        // Previously this fell through to a text paste in silence, which is how the
        // feature came to be reported as "nothing happens and there are no logs" — the
        // one outcome with no trace at all was also the easiest one to hit.
        logger.info('clipboard image: no remote authority for this window — pasting as text');
    }
    if (!handled) {
        await vscode.commands.executeCommand('workbench.action.terminal.paste');
    }
}

/**
 * The connect-time sweep of old uploads. Deliberately NOT part of wiring the tmux layer. It used
 * to be, and that tied housekeeping for pasted screenshots to a gate it has nothing to do with:
 * pasting only needs a remote authority, but the sweep only ran when the tmux layer wired.
 * Turn `remote.SSH.tmux.enabled` off, connect to a remote without tmux, or open an empty
 * remote window (no folder → no session context) and images uploaded fine while nothing
 * ever deleted them — the 48h retention promise quietly became "forever".
 */
export function createImageSweep(resolver: ConnectionSource, logger: Log): () => void {
    return onceOnly(() => {
        void sweepOldImages({ exec: clipboardExec(resolver, CLIPBOARD_SWEEP_DEADLINE_MS), log: logger });
    });
}

/** Run `action` on the first call and never again. Used for the connect-time image sweep,
 * which is housekeeping for the whole window rather than per-connection work — running it
 * again on every reconnect would be pure noise. */
export function onceOnly(action: () => void): () => void {
    let ran = false;
    return () => {
        if (ran) {
            return;
        }
        ran = true;
        action();
    };
}
