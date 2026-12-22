import { vi } from 'vitest';
import type { TmuxTerminalLayer } from '../../src/tmux/layerController';
import type { GoToResult, TmuxSessionContext } from '../../src/tmux/terminalProvider';
import type { TmuxSettings } from '../../src/tmux/tmuxSettings';

/** A fake wired layer, recording what the controller and the watchers do to it. */
export function fakeLayer(identity: TmuxSessionContext = { hostKey: 'dev@h:22', workspaceKey: '/w', cwd: '/w' }) {
    return {
        identity,
        stillFits: vi.fn(() => true),
        refresh: vi.fn(),
        reconfigure: vi.fn(),
        dispose: vi.fn(),
        protectedSessions: vi.fn(async () => []),
        mappedSessions: vi.fn((): string[] => []),
        openSessions: vi.fn((): ReadonlySet<string> => new Set()),
        goTo: vi.fn(async (): Promise<GoToResult> => 'shown'),
    } satisfies TmuxTerminalLayer;
}

/** Settings as a live change hands them to the controller. */
export const LIVE_SETTINGS: TmuxSettings = {
    enabled: 'auto', historyLimit: 50000, reapOnConnect: true, handOff: 'auto', setDefaultProfile: true, orphanMaxAgeDays: 14, awayNotice: true,
};
