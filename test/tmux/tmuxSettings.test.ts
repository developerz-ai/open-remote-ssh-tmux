import { beforeEach, describe, expect, it } from 'vitest';
import { readTmuxSettings } from '../../src/tmux/tmuxSettings';
import { configOverrides } from '../mocks/vscode';

// The four settings (`historyLimit`, `reapOnConnect`, `enabled`, `setDefaultProfile`)
// are read together so configuration controls wiring, cleanup, and default-profile writes.
// `readTmuxSettings` is the single read seam (pins section, key names, and the
// package.json defaults) and `decideTmuxWiring` is the pure enablement rule that
// makes `enabled:'on'` ("require tmux") observably different from `'auto'`.
describe('readTmuxSettings: the four remote.SSH.tmux.* settings are read', () => {
    beforeEach(() => configOverrides.clear());

    it('reads orphanMaxAgeDays (default 14, 0 allowed, garbage → default)', () => {
        expect(readTmuxSettings().orphanMaxAgeDays).toBe(14);
        configOverrides.set('remote.SSH.tmux.orphanMaxAgeDays', 0);
        expect(readTmuxSettings().orphanMaxAgeDays).toBe(0);
        configOverrides.set('remote.SSH.tmux.orphanMaxAgeDays', 30);
        expect(readTmuxSettings().orphanMaxAgeDays).toBe(30);
        for (const bad of [-1, 2.5, '7', null]) {
            configOverrides.set('remote.SSH.tmux.orphanMaxAgeDays', bad);
            expect(readTmuxSettings().orphanMaxAgeDays).toBe(14);
        }
    });

    it('falls back to the package.json defaults when nothing is configured', () => {
        const settings = readTmuxSettings();
        expect(settings.enabled).toBe('auto');
        expect(settings.historyLimit).toBe(50000);
        expect(settings.reapOnConnect).toBe(true);
        expect(settings.setDefaultProfile).toBe(true);
        expect(settings.handOff).toBe('auto');
        expect(settings.awayNotice).toBe(true);
    });

    it('reads awayNotice', () => {
        configOverrides.set('remote.SSH.tmux.awayNotice', false);
        expect(readTmuxSettings().awayNotice).toBe(false);
    });

    it.each(['auto', 'ask', 'never'])('reads remote.SSH.tmux.handOff=%s', (handOff) => {
        configOverrides.set('remote.SSH.tmux.handOff', handOff);
        expect(readTmuxSettings().handOff).toBe(handOff);
    });

    it('falls back to auto for an unrecognised handOff value', () => {
        configOverrides.set('remote.SSH.tmux.handOff', 'sometimes');
        expect(readTmuxSettings().handOff).toBe('auto');
    });

    it.each([false, true])('reads seeded values with setDefaultProfile=%s from the remote.SSH configuration section', (setDefaultProfile) => {
        configOverrides.set('remote.SSH.tmux.enabled', 'on');
        configOverrides.set('remote.SSH.tmux.historyLimit', 1000);
        configOverrides.set('remote.SSH.tmux.reapOnConnect', false);
        configOverrides.set('remote.SSH.tmux.setDefaultProfile', setDefaultProfile);

        const settings = readTmuxSettings();
        expect(settings.enabled).toBe('on');
        expect(settings.historyLimit).toBe(1000);
        expect(settings.reapOnConnect).toBe(false);
        expect(settings.setDefaultProfile).toBe(setDefaultProfile);
    });

    // A value tmux rejects used to abort the attach chain before `new-session`, so no
    // terminal could open. The read seam clamps, so no setting can stop a terminal.
    it.each([
        [1.5, 50000],
        [-1, 50000],
        [1e10, 1_000_000],
        ['5000', 50000],
    ] as const)('clamps historyLimit %j to %j', (configured, expected) => {
        configOverrides.set('remote.SSH.tmux.historyLimit', configured);
        expect(readTmuxSettings().historyLimit).toBe(expected);
    });
});
