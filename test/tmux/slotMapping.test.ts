import { describe, expect, it } from 'vitest';
import { SLOT_MAPPING_STATE_KEY, SlotMapping } from '../../src/tmux/slotMapping';
import { fakeState, name } from './providerHarness';

// What the mapping is for is tested through the provider (terminalProvider.*.test.ts). Here: what
// happens to its entries when sessions get other names.

describe('SlotMapping.rekey', () => {
    const rekeyed = (saved: Record<string, string>, moved: Array<[string, number]>) => {
        const mapping = new SlotMapping(fakeState({ [SLOT_MAPPING_STATE_KEY]: saved }), name);
        mapping.rekey(new Map(moved));
        return Object.fromEntries(mapping.slots().map(slot => [slot, mapping.get(slot)]));
    };

    it('follows a session to its new slot, and leaves nothing on the old one', () => {
        expect(rekeyed({ 0: 'old-0' }, [['old-0', 1]])).toEqual({ 1: name(1) });
    });

    it('keeps the slot of an entry it knows nothing about, unless a moved session needs it', () => {
        expect(rekeyed({ 0: 'old-0', 1: 'unknown-1', 2: 'unknown-2' }, [['old-0', 1]])).toEqual({ 1: name(1), 2: name(2) });
    });
});
