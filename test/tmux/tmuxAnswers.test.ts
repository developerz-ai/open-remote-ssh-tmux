import { describe, expect, it } from 'vitest';
import { classifyTmuxFailure } from '../../src/tmux/tmuxAnswers';

// The table of tmux's messages is in sessionCommands.test.ts.
describe('classifyTmuxFailure', () => {
    // `TMUX_TMPDIR` is part of the message, and "absent" lets a live session be forgotten.
    it.each(['no server running', 'session not found', 'can\'t find session', 'x (No such file or directory) y'])('is not misled by a socket path that contains %j', dir => {
        expect(classifyTmuxFailure(`error connecting to /run/${dir}/tmux-1/default (Permission denied)\n`, 1)).toBe('unreachable');
    });

    it('finds the message among others', () => {
        expect(classifyTmuxFailure('warning: x\nno server running on /tmp/tmux-1/default\n', 1)).toBe('absent');
    });
});
