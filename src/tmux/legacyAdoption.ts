import type { ClosedSessions } from './closedSessions';
import type { SlotMapping } from './slotMapping';
import { sessionSlot, type TmuxSession } from './tmuxSession';
import type { TmuxLog, TmuxSessionContext, WorkspaceSessions } from './workspaceSessions';

export interface LegacyAdoptionDeps {
    readonly ctx: TmuxSessionContext;
    readonly sessions: WorkspaceSessions;
    readonly mapping: SlotMapping;
    readonly closed: ClosedSessions;
    readonly isOpen: (slot: number) => boolean;
    readonly isDisposed: () => boolean;
    readonly log: TmuxLog;
}

/**
 * Adopts the sessions older versions named under one of {@link TmuxSessionContext.legacy} — the
 * SSH alias as typed, or the target as they read it — into the canonical identity. Each is renamed
 * (`rename-session`: the process inside and any attached client carry on) to the same slot under
 * the canonical name, or the lowest free one when that is taken.
 *
 * Never touches a legacy session another machine's live client is on: renaming it under that
 * client would leave its window holding a name it no longer finds. Such a session is left for a
 * later pass, which retries until nothing legacy is left that it could not adopt. A session that
 * cannot be adopted is still `code-<hash>-<slot>`, so housekeeping ages it out like any orphan —
 * an upgrade can delay, but never strand, a session.
 */
export class LegacyAdoption {
    /** Legacy session names adopted in this window → the slot they hold now. */
    readonly adopted = new Map<string, number>();
    private readonly identities: NonNullable<TmuxSessionContext['legacy']>;
    /** Sessions may still be waiting under the legacy names. */
    private pending: boolean;

    constructor(private readonly deps: LegacyAdoptionDeps) {
        const { legacy = [], hostKey, workspaceKey } = deps.ctx;
        this.identities = legacy.filter(older => older.hostKey !== hostKey || older.workspaceKey !== workspaceKey);
        this.pending = this.identities.length > 0;
    }

    /** `session` is one of this folder's, by a name an older version gave it. */
    isOlderName(session: string): boolean {
        return this.identities.some(({ hostKey, workspaceKey }) => sessionSlot(session, hostKey, workspaceKey) !== undefined);
    }

    /**
     * One pass over the reconcile's own list (`listed`; `undefined` when it could not be read).
     * Resolves whether anything was renamed — the caller's list is stale if so.
     *
     * Last, the persisted mapping is re-keyed to canonical names: an entry still naming a legacy
     * session would be probed under that name and restored under the canonical one, creating an
     * empty session beside the real one.
     */
    async adopt(listed: readonly TmuxSession[] | undefined): Promise<boolean> {
        if (!this.pending) {
            return false;
        }
        const { sessions, closed, isOpen, isDisposed, log } = this.deps;
        let unfinished = listed === undefined;
        const taken = new Set<number>();
        const candidates: Array<{ session: TmuxSession; slot: number }> = [];
        for (const session of listed ?? []) {
            const canonical = sessions.slotOf(session.name);
            if (canonical !== undefined) {
                taken.add(canonical);
            }
            for (const { hostKey, workspaceKey } of this.identities) {
                const slot = sessionSlot(session.name, hostKey, workspaceKey);
                if (slot !== undefined) {
                    candidates.push({ session, slot });
                    break;
                }
            }
        }
        candidates.sort((a, b) => a.slot - b.slot);

        let renamed = 0;
        for (const { session, slot } of candidates) {
            if (isDisposed()) {
                return renamed > 0;
            }
            if (sessions.silent) {
                unfinished = true; // it stopped answering: do not spend a deadline per session
                break;
            }
            if (session.attached && sessions.ownerOf(session.owner) !== 'me') {
                log.trace(`tmux legacy adoption: ${session.name} is in use on another machine — later`);
                unfinished = true;
                continue;
            }
            let target = slot;
            while (taken.has(target) || isOpen(target) || closed.isEnding(target)) {
                target++;
            }
            const outcome = await sessions.rename(session.name, sessions.nameOf(target));
            if (outcome === 'renamed') {
                taken.add(target);
                this.adopted.set(session.name, target);
                closed.settled(target);
                renamed++;
            } else if (outcome === 'unconfirmed') {
                unfinished = true;
            }
        }

        this.deps.mapping.rekey(this.adopted);
        this.pending = unfinished;
        if (renamed > 0) {
            log.info(`tmux terminals: adopted ${renamed} session(s) from the previous naming scheme`);
        }
        return renamed > 0;
    }
}
