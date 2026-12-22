import type * as vscode from 'vscode';

// This client's own record of which slot holds which session, kept in `workspaceState` so it
// survives a reload. Client-local is exactly the wanted semantics: each machine restores *its*
// terminals, not a shared set. It says only "this window once had it"; whose a session is now is
// read from the remote (`slotState.ts`).

/** workspaceState key holding the client-local `slot → sessionName` mapping.
 * Versioned so the shape can evolve without colliding with old data. */
export const SLOT_MAPPING_STATE_KEY = 'tmux.slotSessions.v1';

/** workspaceState key holding the {@link ClosedTab} of each slot that has one. */
export const CLOSED_TABS_STATE_KEY = 'tmux.closedTabs.v1';

/**
 * What is left to see to about a tab this window no longer has (`closedSessions.ts`):
 *  - `closed`: the user closed it and its session is not confirmed gone;
 *  - `moved`: its session is in use in another window. It carries this window's owner tag, so
 *    without the note this window would take it back.
 */
export interface ClosedTab {
    readonly state: 'closed' | 'moved';
    /** `#{session_created}` of the tab's session, which with its name identifies it: a slot, and so
     * a name, is used again. Unknown when neither its claim nor a list has said; then a later window
     * cannot tell what it would be ending, and does not. */
    readonly created?: number;
}

/** workspaceState key written by 1.0.5's tombstone mechanism. Never *read* — the slots it
 * lists are precisely the sessions that version stranded on the remote, so honouring it
 * would keep them stranded. It is cleared on the next {@link SlotMapping.save} so an upgraded
 * client sheds the stale data instead of carrying it forever. */
const LEGACY_TOMBSTONE_STATE_KEY = 'tmux.tombstonedSlots.v1';

export class SlotMapping {
    private readonly entries: Map<number, string>;
    private readonly closedTabs: Map<number, ClosedTab>;
    /** Tail of the serialised save chain — see {@link save}. */
    private saving: Promise<void> = Promise.resolve();
    private retired = false;

    /** `nameOf` is the session name a slot has under this workspace's identity. */
    constructor(private readonly state: vscode.Memento, private readonly nameOf: (slot: number) => string) {
        this.entries = readMapping(state);
        this.closedTabs = readClosedTabs(state);
        // A slot is never in both. One that is was mapped by an older version, which does not know
        // these notes: it has brought the tab back, and what is noted about it no longer holds.
        this.slots().forEach(slot => this.closedTabs.delete(slot));
    }

    has(slot: number): boolean {
        return this.entries.has(slot);
    }

    get(slot: number): string | undefined {
        return this.entries.get(slot);
    }

    /** `slot` is this window's: it has a tab, or is getting one. Whatever was noted about a tab that
     * is gone ({@link ClosedTab}) is over with that. Every way a slot is opened comes through here,
     * so none can leave a note behind that would have the next connect end what was just opened. */
    set(slot: number): void {
        this.entries.set(slot, this.nameOf(slot));
        this.closedTabs.delete(slot);
    }

    delete(slot: number): boolean {
        return this.entries.delete(slot);
    }

    /** The mapped slots, lowest first. */
    slots(): number[] {
        return [...this.entries.keys()].sort((a, b) => a - b);
    }

    /** The mapped session names, in slot order. */
    names(): string[] {
        return this.slots().map(slot => this.entries.get(slot)!);
    }

    closedTab(slot: number): ClosedTab | undefined {
        return this.closedTabs.get(slot);
    }

    /** Slots with a {@link ClosedTab}. */
    closedSlots(): number[] {
        return [...this.closedTabs.keys()];
    }

    /** Note what became of `slot`'s tab; `undefined` forgets it. True when that changed anything. */
    noteClosed(slot: number, tab: ClosedTab | undefined): boolean {
        const before = this.closedTabs.get(slot);
        if (tab === undefined) {
            return this.closedTabs.delete(slot);
        }
        this.closedTabs.set(slot, tab);
        return before?.state !== tab.state || before.created !== tab.created;
    }

    /**
     * Give every entry its name under this workspace's identity. `moved` maps a session name to
     * the slot it holds now; an entry naming anything else keeps its slot, unless a moved one
     * needs it.
     */
    rekey(moved: ReadonlyMap<string, number>): void {
        const previous = [...this.entries];
        this.entries.clear();
        for (const [, name] of previous) {
            const slot = moved.get(name);
            if (slot !== undefined) {
                this.set(slot);
            }
        }
        for (const [slot] of previous) {
            if (!this.entries.has(slot)) {
                this.set(slot);
            }
        }
    }

    /**
     * Save the mapping, serialised against every other save.
     *
     * Each call writes the WHOLE derived record, so two overlapping writes can land out of
     * order and leave workspaceState holding the older snapshot — and that record is the only
     * thing telling the next window which session belongs to which slot. Chaining costs
     * nothing (these are tiny Memento writes) and makes last-call-wins actually true.
     */
    save(): Promise<void> {
        this.saving = this.saving.then(
            () => this.write(),
            () => this.write(),
        );
        return this.saving;
    }

    /** Write nothing any more: the layer was switched off or rebuilt, and whatever replaced it
     * read the record already. A late save from here would put back what it has since changed. */
    retire(): void {
        this.retired = true;
    }

    private async write(): Promise<void> {
        if (this.retired) {
            return;
        }
        const record: Record<string, string> = {};
        for (const [slot, name] of this.entries) {
            record[String(slot)] = name;
        }
        const closedTabs = this.closedTabs.size > 0 ? Object.fromEntries(this.closedTabs) : undefined;
        await this.state.update(SLOT_MAPPING_STATE_KEY, record);
        if (closedTabs !== undefined || this.state.get(CLOSED_TABS_STATE_KEY) !== undefined) {
            await this.state.update(CLOSED_TABS_STATE_KEY, closedTabs);
        }
        if (this.state.get(LEGACY_TOMBSTONE_STATE_KEY) !== undefined) {
            await this.state.update(LEGACY_TOMBSTONE_STATE_KEY, undefined);
        }
    }
}

/** Load the persisted `slot → sessionName` mapping, ignoring malformed entries. */
function readMapping(state: vscode.Memento): Map<number, string> {
    return readSlots(state, SLOT_MAPPING_STATE_KEY, (value): value is string => typeof value === 'string');
}

function readClosedTabs(state: vscode.Memento): Map<number, ClosedTab> {
    return readSlots(state, CLOSED_TABS_STATE_KEY, (value): value is ClosedTab => {
        const { state: tabState, created } = (value ?? {}) as Record<string, unknown>;
        return (tabState === 'closed' || tabState === 'moved') && (created === undefined || typeof created === 'number');
    });
}

function readSlots<T>(state: vscode.Memento, stateKey: string, isValid: (value: unknown) => value is T): Map<number, T> {
    const slots = new Map<number, T>();
    for (const [key, value] of Object.entries(state.get<Record<string, unknown>>(stateKey) ?? {})) {
        const slot = Number(key);
        if (Number.isInteger(slot) && slot >= 0 && isValid(value)) {
            slots.set(slot, value);
        }
    }
    return slots;
}
