import { describe, expect, it } from 'vitest';
import { FallbackTerminalProvider } from '../../src/tmux/fallbackTerminalProvider';
import { TerminalProfile } from '../mocks/vscode';

// When tmux is unavailable or disabled, the "Persistent Shell" profile should still be
// available (via a fallback plain-shell provider) so the user sees the profile in the
// terminal picker even if tmux is not working. This prevents "Profile not found" errors
// and provides graceful degradation when the setting is 'off' or the remote lacks tmux.
// PersistentTerminals seeds the shared TerminalProfileRegistration with this provider (before the
// tmux-gated wiring), and wireTmuxTerminalLayer *swaps* the real TmuxTerminalProvider in
// once wired. It is a swap, not a second registration: VS Code allows one provider per
// profile id and throws "already registered" otherwise — the v1.0.0 bug this fallback was
// silently masking. See test/tmux/profileRegistration.test.ts.
describe('FallbackTerminalProvider: graceful degradation when tmux is not wired', () => {
    it('provides a plain vscode.TerminalProfile (no tmux shell/args) synchronously', () => {
        const provider = new FallbackTerminalProvider();
        const profile = provider.provideTerminalProfile();

        expect(profile).toBeInstanceOf(TerminalProfile);
        // No special shellPath/shellArgs/cwd — VS Code falls back to its own default shell.
        expect((profile as InstanceType<typeof TerminalProfile>).options).toEqual({});
    });

    it('returns a fresh profile instance on every call (no shared/stale state)', () => {
        const provider = new FallbackTerminalProvider();
        expect(provider.provideTerminalProfile()).not.toBe(provider.provideTerminalProfile());
    });
});
