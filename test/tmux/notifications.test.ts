import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    backgroundTerminalsMessage, CLOSE_BACKGROUND_TERMINALS, HAND_OFF_NOT_NOW, HAND_OFF_OFFER_MESSAGE, HAND_OFF_TAKE_OVER,
    KEEP_BACKGROUND_TERMINALS, LIFETIME_DOCS_URL, LIFETIME_LEARN_MORE, LIFETIME_WARNING_MESSAGE, maybeWarnTerminalLifetime,
    offerBackgroundCleanup, offerHandOff, oncePerKey, showTmuxRequired, tmuxRequiredMessage,
} from '../../src/tmux/notifications';
import { messageResponses, shownMessages } from '../mocks/vscode';

describe('offerHandOff (03)', () => {
    afterEach(() => {
        shownMessages.information.length = 0;
        messageResponses.information = undefined;
    });

    // One non-modal notification, no tmux wording; only an explicit "Take over" counts.
    it('offers with one plain-language notification and two buttons', async () => {
        messageResponses.information = HAND_OFF_TAKE_OVER;

        expect(await offerHandOff()).toBe(true);
        expect(shownMessages.information).toEqual([[HAND_OFF_OFFER_MESSAGE, HAND_OFF_TAKE_OVER, HAND_OFF_NOT_NOW]]);
        expect(HAND_OFF_OFFER_MESSAGE).not.toMatch(/tmux|session|detach/i);
    });

    it.each([HAND_OFF_NOT_NOW, undefined])('treats %j as not now', async (answer) => {
        messageResponses.information = answer;
        expect(await offerHandOff()).toBe(false);
    });
});

describe('offerBackgroundCleanup (05 b: what still runs after turning terminals off)', () => {
    afterEach(() => {
        shownMessages.information.length = 0;
        shownMessages.warning.length = 0;
        shownMessages.error.length = 0;
    });
    function deps(over: Partial<Parameters<typeof offerBackgroundCleanup>[0]> = {}) {
        return {
            count: vi.fn(async (): Promise<number | undefined> => 2),
            close: vi.fn(async () => undefined),
            ask: vi.fn(async (): Promise<string | undefined> => CLOSE_BACKGROUND_TERMINALS),
            stillOff: () => true,
            ...over,
        };
    }

    it('words the offer without internals, singular and plural', () => {
        expect(backgroundTerminalsMessage(1)).toBe('1 background terminal from this workspace is still running.');
        expect(backgroundTerminalsMessage(3)).toBe('3 background terminals from this workspace are still running.');
        expect(backgroundTerminalsMessage(3)).not.toMatch(/tmux|session/i);
    });

    it('asks once, and closes them on "Close them"', async () => {
        const d = deps();

        await offerBackgroundCleanup(d);

        expect(d.ask).toHaveBeenCalledExactlyOnceWith(backgroundTerminalsMessage(2), CLOSE_BACKGROUND_TERMINALS, KEEP_BACKGROUND_TERMINALS);
        expect(d.close).toHaveBeenCalledTimes(1);
    });

    it.each([KEEP_BACKGROUND_TERMINALS, undefined])('keeps them on %j', async (answer) => {
        const d = deps({ ask: async () => answer });

        await offerBackgroundCleanup(d);

        expect(d.close).not.toHaveBeenCalled();
    });

    // The notification can sit there for hours. Once terminals are back on, those sessions
    // are the user's open tabs, no longer "background terminals".
    it('closes nothing when terminals were turned back on before the answer', async () => {
        let off = true;
        const d = deps({
            ask: async () => {
                off = false;
                return CLOSE_BACKGROUND_TERMINALS;
            },
            stillOff: () => off,
        });

        await offerBackgroundCleanup(d);

        expect(d.close).not.toHaveBeenCalled();
    });

    it('does not ask when terminals were turned back on while counting', async () => {
        const d = deps({ stillOff: () => false });

        await offerBackgroundCleanup(d);

        expect(d.ask).not.toHaveBeenCalled();
    });

    it.each([0, undefined])('does not ask when there is nothing (or nothing known) running: %j', async (count) => {
        const d = deps({ count: async () => count });

        await offerBackgroundCleanup(d);

        expect(d.ask).not.toHaveBeenCalled();
    });
});

describe('maybeWarnTerminalLifetime (05 k: a host that ends processes at logout)', () => {
    function deps(over: { risk?: boolean; dismissed?: string[] } = {}) {
        const store = new Map<string, unknown>(over.dismissed ? [['tmux.lifetimeWarningDismissed.v1', over.dismissed]] : []);
        return {
            probe: vi.fn(async () => ({ lifetimeRisk: over.risk ?? true })),
            state: {
                get: <T>(key: string, fallback: T): T => (store.has(key) ? store.get(key) as T : fallback),
                update: vi.fn(async (key: string, value: unknown) => {
                    store.set(key, value);
                }),
            },
            show: vi.fn(async (): Promise<string | undefined> => undefined),
            openDocs: vi.fn(),
            log: { trace: vi.fn() },
            store,
        };
    }

    it('warns once, in plain words, and remembers the dismissal for this host', async () => {
        const d = deps();

        await maybeWarnTerminalLifetime('dev@h:22', d);

        expect(d.show).toHaveBeenCalledWith(LIFETIME_WARNING_MESSAGE, LIFETIME_LEARN_MORE);
        expect(LIFETIME_WARNING_MESSAGE).not.toMatch(/tmux|session|systemd|logind/i);
        expect(d.store.get('tmux.lifetimeWarningDismissed.v1')).toEqual(['dev@h:22']);
    });

    it('opens the troubleshooting entry on "Learn more"', async () => {
        const d = deps();
        d.show.mockResolvedValue(LIFETIME_LEARN_MORE);

        await maybeWarnTerminalLifetime('dev@h:22', d);

        expect(d.openDocs).toHaveBeenCalledWith(LIFETIME_DOCS_URL);
        expect(LIFETIME_DOCS_URL).toMatch(/docs\/troubleshooting\.md#terminals-closed-after-disconnect$/);
    });

    it('never asks again for a host already dismissed (not even probing)', async () => {
        const d = deps({ dismissed: ['dev@h:22'] });

        await maybeWarnTerminalLifetime('dev@h:22', d);

        expect(d.probe).not.toHaveBeenCalled();
        expect(d.show).not.toHaveBeenCalled();
    });

    it('stays silent when there is no risk', async () => {
        const d = deps({ risk: false });

        await maybeWarnTerminalLifetime('dev@h:22', d);

        expect(d.show).not.toHaveBeenCalled();
    });
});

// The "tmux required but missing" error: one per host per window, not one per reconnect.
describe('oncePerKey: a notification that must not repeat for the same key', () => {
    it('runs once per key, and again for a different key', () => {
        const action = vi.fn();
        const once = oncePerKey(action);

        once('ssh-remote+a');
        once('ssh-remote+a');
        once('ssh-remote+b');

        expect(action.mock.calls).toEqual([['ssh-remote+a'], ['ssh-remote+b']]);
    });
});

describe('showTmuxRequired', () => {
    it('shows one non-modal error with the advice for this remote', () => {
        shownMessages.error.length = 0;

        showTmuxRequired('windows');

        expect(shownMessages.error).toEqual([[expect.stringContaining('not supported on Windows remotes')]]);
    });
});

describe('tmuxRequiredMessage: "on" but the remote cannot, said so the user can act on it', () => {
    it('says to install tmux only where that would help', () => {
        expect(tmuxRequiredMessage('not-installed')).toMatch(/Install tmux/);
        expect(tmuxRequiredMessage(undefined)).toMatch(/Install tmux/);
        expect(tmuxRequiredMessage('windows')).not.toMatch(/Install tmux/);
        expect(tmuxRequiredMessage('windows')).toMatch(/Windows/);
        expect(tmuxRequiredMessage('too-old')).toMatch(/too old/);
        expect(tmuxRequiredMessage('too-old')).not.toMatch(/Install tmux/);
    });

    it.each(['not-installed', 'windows', 'too-old'] as const)('names the setting and the way out (%s)', (reason) => {
        expect(tmuxRequiredMessage(reason)).toContain('remote.SSH.tmux.enabled is set to "on"');
        expect(tmuxRequiredMessage(reason)).toContain('"auto" or "off"');
    });
});
