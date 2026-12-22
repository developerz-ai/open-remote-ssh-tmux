import type { TmuxSession } from './sessionList';
import { isOurSession } from './sessionName';

// Which sessions housekeeping may kill. Pure, clock injected; `sessionReaper.ts` does the rest.

/** Inputs to the reap decision beyond the session itself. */
export interface ReapOptions {
    /** Never reap a session younger than this many seconds — guards a session in a
     * create/list race (a pane that dies the instant it spawns) from being killed
     * before it stabilises. Default 0. */
    readonly minAgeSeconds?: number;
    /** `remote.SSH.tmux.orphanMaxAgeDays`: a detached session of ours with no activity for
     * this many days is an abandoned orphan and is reaped. `0`, absent, or anything that is
     * not a positive integer disables aging. */
    readonly orphanMaxAgeDays?: number;
    /** When the remote booted ({@link parseListSessionsBoot}). No session outlives a boot, so
     * activity from before it means the remote's clock was moved (a board without a
     * battery-backed clock, before it has fetched the time) and the age is unknown. */
    readonly bootedAt?: number;
}

/** The `remote.SSH.tmux.orphanMaxAgeDays` default (package.json). */
export const DEFAULT_ORPHAN_MAX_AGE_DAYS = 14;

const SECONDS_PER_DAY = 86400;

/**
 * What the reaper may do with one session — pure, clock injected (`now`, epoch seconds).
 *  - `reap-corpse` — ours, detached, every pane dead (the processes exited but the session
 *    lingers under `remain-on-exit`), and past the startup grace;
 *  - `reap-orphan` — ours, detached, live, and with no activity for `orphanMaxAgeDays`:
 *    abandoned. Nothing else ever cleans these up — a folder that was renamed or never
 *    reopened leaves its sessions running with no window that will list, restore or adopt
 *    them (the zombie this fork exists to prevent);
 *  - `orphan` — ours, detached and live, but not (or not yet) aged out: kept, and counted;
 *  - `keep` — everything else: a foreign name, an attached session, a young corpse.
 *
 * The owner tag is deliberately not consulted: a session another machine last attached is
 * still an orphan once nobody is attached and it has been idle that long.
 *
 * The corpse gate is `paneDead`, NOT `windows`: tmux destroys a session when its last
 * window closes (we set `remain-on-exit off`), so an owned session never appears with 0
 * windows — a corpse surfaces as a live-window/dead-pane session instead.
 */
export type ReapVerdict = 'reap-corpse' | 'reap-orphan' | 'orphan' | 'keep';

export function reapVerdict(session: TmuxSession, now: number, opts: ReapOptions = {}): ReapVerdict {
    if (!isOurSession(session.name) || session.attached) {
        return 'keep';
    }
    if (session.paneDead) {
        const minAgeSeconds = opts.minAgeSeconds ?? 0;
        return now - session.createdEpoch < minAgeSeconds ? 'keep' : 'reap-corpse';
    }
    const days = opts.orphanMaxAgeDays;
    const agingOn = days !== undefined && Number.isInteger(days) && days > 0;
    const lastActive = session.activityEpoch;
    const ageKnown = lastActive !== undefined && (opts.bootedAt === undefined || lastActive >= opts.bootedAt);
    if (agingOn && ageKnown && now - lastActive >= days * SECONDS_PER_DAY) {
        return 'reap-orphan';
    }
    return 'orphan';
}

/** Conservative reap decision: true iff {@link reapVerdict} licenses a kill. When in doubt,
 * keep — a foreign session, an attached session, or a detached live one still in use within
 * the aging window is never touched. */
export function shouldReap(session: TmuxSession, now: number, opts: ReapOptions = {}): boolean {
    const verdict = reapVerdict(session, now, opts);
    return verdict === 'reap-corpse' || verdict === 'reap-orphan';
}
