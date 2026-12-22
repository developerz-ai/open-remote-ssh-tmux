import { describe, expect, it } from 'vitest';
import { WorkspaceFileWindows } from '../../src/tmux/workspaceFileWindows';
import { memento } from '../support/memento';

const id = (n: number): string => `aaaaaaaa-${n.toString(16).padStart(8, '0')}`;

describe('WorkspaceFileWindows', () => {
    it('is known to every window of this machine once noted', () => {
        const state = memento();
        new WorkspaceFileWindows(state).note(id(1));

        const elsewhere = new WorkspaceFileWindows(state);
        expect(elsewhere.has(id(1))).toBe(true);
        expect(elsewhere.has(id(2))).toBe(false);
    });

    it('keeps the hundred noted last', () => {
        const windows = new WorkspaceFileWindows(memento());
        for (let n = 0; n < 100; n++) {
            windows.note(id(n));
        }
        windows.note(id(0)); // open again
        windows.note(id(100));

        expect([0, 1, 2, 100].map(n => windows.has(id(n)))).toEqual([true, false, true, true]);
    });

    it('reads anything unusable as none, and survives a write that fails', async () => {
        const state = memento();
        await state.update('tmux.workspaceFileWindows.v1', 'text');
        expect(new WorkspaceFileWindows(state).has(id(1))).toBe(false);

        new WorkspaceFileWindows({ get: () => undefined, update: async () => { throw new Error('storage'); } }).note(id(1));
        await new Promise(resolve => setTimeout(resolve, 0)); // no unhandled rejection
    });
});
