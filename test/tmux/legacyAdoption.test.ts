import { describe, expect, it, vi } from 'vitest';
import type { ClosedSessions } from '../../src/tmux/closedSessions';
import { LegacyAdoption } from '../../src/tmux/legacyAdoption';
import type { SlotMapping } from '../../src/tmux/slotMapping';
import { sessionName, sessionSlot, type TmuxSession } from '../../src/tmux/tmuxSession';
import type { WorkspaceSessions } from '../../src/tmux/workspaceSessions';

// What a rename does to tabs, mapping and restore is terminalProvider.restore.test.ts's business
// (over the real parts). Here: several older names at once, and what looking for them costs.

const NOW = { hostKey: 'me@10.0.0.5:22', workspaceKey: '/w' };
const ALIAS = { hostKey: 'web', workspaceKey: '/w/' };
const V151 = { hostKey: 'me@web:22', workspaceKey: '/w' };
const nameOf = (identity: typeof NOW, slot: number): string => sessionName(identity.hostKey, identity.workspaceKey, slot);
const listed = (...names: string[]): TmuxSession[] => names.map(name => ({ name, attached: false }) as TmuxSession);

function harness(legacy: readonly typeof NOW[] | undefined) {
    const sessions = {
        silent: false,
        nameOf: (slot: number) => nameOf(NOW, slot),
        slotOf: (name: string) => sessionSlot(name, NOW.hostKey, NOW.workspaceKey),
        ownerOf: () => 'unknown',
        list: vi.fn(),
        rename: vi.fn<(from: string, to: string) => Promise<string>>(async () => 'renamed'),
    };
    const adoption = new LegacyAdoption({
        ctx: { ...NOW, cwd: '/w/', legacy },
        sessions: sessions as unknown as WorkspaceSessions,
        mapping: { rekey: vi.fn() } as unknown as SlotMapping,
        closed: { isEnding: () => false, settled: vi.fn() } as unknown as ClosedSessions,
        isOpen: () => false,
        isDisposed: () => false,
        log: { info: vi.fn(), trace: vi.fn() },
    });
    return { adoption, sessions };
}

describe('LegacyAdoption: several older names', () => {
    it('adopts the sessions of each, none on another\'s slot', async () => {
        const { adoption, sessions } = harness([ALIAS, V151]);

        expect(await adoption.adopt(listed(nameOf(ALIAS, 0), nameOf(V151, 0), nameOf(V151, 1), 'main'))).toBe(true);

        const targets = sessions.rename.mock.calls.map(([, to]) => to);
        expect(sessions.rename.mock.calls.map(([from]) => from).sort()).toEqual([nameOf(ALIAS, 0), nameOf(V151, 0), nameOf(V151, 1)].sort());
        expect(new Set(targets)).toEqual(new Set([nameOf(NOW, 0), nameOf(NOW, 1), nameOf(NOW, 2)]));
    });

    it('asks the remote nothing of its own, and is over once nothing old is left', async () => {
        const { adoption, sessions } = harness([ALIAS, V151]);

        expect(await adoption.adopt(listed(nameOf(NOW, 0)))).toBe(false);
        expect(await adoption.adopt(listed(nameOf(V151, 0)))).toBe(false); // settled by the first look

        expect(sessions.list).not.toHaveBeenCalled();
        expect(sessions.rename).not.toHaveBeenCalled();
    });

    it.each([['none', undefined], ['an empty list', []], ['only today\'s own', [NOW]]])('has nothing to do with %s', async (_label, legacy) => {
        const { adoption, sessions } = harness(legacy);

        expect(await adoption.adopt(listed(nameOf(NOW, 0), nameOf(V151, 0)))).toBe(false);
        expect(sessions.rename).not.toHaveBeenCalled();
    });
});
