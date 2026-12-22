import { describe, expect, it } from 'vitest';
import { decideTmuxWiring } from '../../src/tmux/enablement';

describe('decideTmuxWiring: enabled setting × tmux availability', () => {
    const AVAILABLE = { available: true } as const;
    const MISSING = { available: false, reason: 'not-installed' } as const;
    const UNREACHABLE = { available: false, reason: 'unreachable' } as const;

    it('off → skip, whether or not tmux is available', () => {
        expect(decideTmuxWiring('off', AVAILABLE)).toBe('skip');
        expect(decideTmuxWiring('off', MISSING)).toBe('skip');
        expect(decideTmuxWiring('off', UNREACHABLE)).toBe('skip');
    });

    it('auto → wire when available, skip silently when not', () => {
        expect(decideTmuxWiring('auto', AVAILABLE)).toBe('wire');
        expect(decideTmuxWiring('auto', MISSING)).toBe('skip');
    });

    it('on → wire when available, require-error when not (the "fail if unavailable" contract)', () => {
        expect(decideTmuxWiring('on', AVAILABLE)).toBe('wire');
        expect(decideTmuxWiring('on', MISSING)).toBe('require-error');
        expect(decideTmuxWiring('on', { available: false, reason: 'too-old' })).toBe('require-error');
        expect(decideTmuxWiring('on', undefined)).toBe('require-error');
    });

    // A probe that could not be asked (channel error, missed deadline) is not evidence that
    // tmux is missing. Telling an `'on'` user to "install tmux" would be false — and would
    // leak tmux wording for a transient condition. Plain shells this resolve, retry next.
    it('unreachable → retry silently, never require-error, under on and auto alike', () => {
        expect(decideTmuxWiring('on', UNREACHABLE)).toBe('retry');
        expect(decideTmuxWiring('auto', UNREACHABLE)).toBe('retry');
    });

    it('an unknown value degrades to auto behaviour', () => {
        expect(decideTmuxWiring('weird', AVAILABLE)).toBe('wire');
        expect(decideTmuxWiring('weird', MISSING)).toBe('skip');
    });
});
