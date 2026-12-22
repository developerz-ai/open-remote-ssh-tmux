import { errorText } from '../common/errorText';
import type { RemoteExec } from './remoteExec';
import {
    buildKillSessions,
    buildListSessions,
    DEFAULT_ORPHAN_MAX_AGE_DAYS,
    parseKillSessions,
    parseListSessionsBoot,
    parseListSessionsClock,
    readListSessionsResult,
    reapVerdict,
    type ReapVerdict,
    sessionSlot,
    TMUX_BIN,
    TmuxSession,
} from './tmuxSession';

// Connect-time housekeeping — the anti-zombie backstop that complements the
// terminal provider. On a successful resolve (and on manual refresh) it lists the
// remote's tmux sessions and kills two kinds THIS extension owns: the *corpses* left
// when a pane's process exits but the session lingers (`remain-on-exit`), and the
// *orphans* — detached sessions with no activity for `orphanMaxAgeDays` (a folder that
// was renamed or never reopened leaves its sessions running where no window will ever
// list, restore or adopt them). The kill DECISION itself lives in the session model
// (`reapVerdict`) — this module only orchestrates list -> parse -> decide -> kill and
// keeps the counts for one invisible log line, so there is no tmux string concatenation
// outside the session model.
//
// Ages are measured on the REMOTE's clock, which the list command reports alongside the
// rows (`parseListSessionsClock`): every epoch in a row is the remote's, and two machines'
// clocks differ — against the local clock, a laptop running 20 days ahead reaped sessions
// used the day before. The injected local clock is only the fallback for the corpse grace
// when the remote's did not come back; orphans are never aged without it.
//
// Dependency-inverted (D in SOLID) and side-effect-narrow: the remote command
// runner, an epoch-seconds clock (so reap decisions are deterministic and this
// module never calls `Date.now()` — CLAUDE.md), and a narrow logger are all
// injected, so it imports neither `vscode` nor `ssh2`/`ssh` and stays a leaf. The
// runner is the deadline-bounded, exit-code-reporting `RemoteExec` (`remoteExec.ts`).
// It is deliberately NOT capability-aware: the wiring (`persistentTerminals.ts`) constructs
// and invokes it only when the bootstrap probe said tmux is available (03), keeping
// "should tmux run at all?" in one place instead of smeared across collaborators.
//
// Conservative by construction: a foreign session, an attached session, a session
// with a live pane still in use within the aging window (a detached long-running task —
// the whole point of the fork), or a just-created one are all left untouched. Any probe failure degrades to
// "reaped nothing" and never throws — reaping must never break the connect.
// See docs/plans/2026/07/24/101-v1-tmux-release/04-terminal-profile.md (step 5).

/** Epoch-seconds clock, injected so reap decisions are deterministic in tests and
 * this module never calls `Date.now()` inline (CLAUDE.md — a clock for reaping). */
export type Clock = () => number;

/** The narrow slice of `Log` this module uses (ISP): one info line on a non-empty
 * reap, trace for the never-break-the-connect failure paths. */
export interface TmuxLog {
    info(message: string): void;
    trace(message: string): void;
}

/** Collaborators + config for a `SessionReaper`. */
export interface SessionReaperDeps {
    readonly exec: RemoteExec;
    /** The LOCAL clock: used only for the corpse grace, and only when the remote's own clock
     * did not come back with the list. Orphan aging never reads it. */
    readonly now: Clock;
    readonly log: TmuxLog;
    /** Never reap a session younger than this many seconds — guards a session whose
     * pane dies in a create/list race from being killed before it stabilises. Defaults
     * to `DEFAULT_REAP_GRACE_SECONDS`; an un-reaped young corpse is simply cleared on
     * the next connect/refresh (deterministic naming means it is never duplicated). */
    readonly minAgeSeconds?: number;
    /** The probed tmux binary (`TmuxCapability.path`), so list/kill address the same tmux
     * the terminals launch. Undefined → a bare `tmux` on PATH. */
    readonly tmuxPath?: string;
    /** `remote.SSH.tmux.orphanMaxAgeDays`. Default {@link DEFAULT_ORPHAN_MAX_AGE_DAYS};
     * `0` disables aging (orphans are then only counted). */
    readonly orphanMaxAgeDays?: number;
}

/** What one housekeeping pass did: sessions confirmed killed (corpses and aged orphans),
 * and the detached live sessions of ours it found (`orphansTotal`) and left running
 * (`orphansKept` — not old enough, aging off, or a kill that was not confirmed). */
export interface ReapOutcome {
    readonly killed: number;
    readonly orphansKept: number;
    readonly orphansTotal: number;
}

/** One (host, workspace) identity whose sessions a workspace-scoped operation covers. A
 * workspace can have two: its canonical identity and the legacy (alias-keyed) one that
 * older versions named sessions by, until those are adopted. */
export interface WorkspaceIdentity {
    readonly hostKey: string;
    readonly workspaceKey: string;
}

/** Default startup grace: a dead owned session must be at least this old before
 * the reaper touches it. Small — our sessions only show a dead pane once the
 * process has truly exited — but non-zero to survive a create/list race. */
export const DEFAULT_REAP_GRACE_SECONDS = 10;

/** What a forced workspace kill achieved: sessions confirmed gone, and sessions it targeted
 * but could not confirm killed (still there, or the answer never came back). */
export interface WorkspaceKillOutcome {
    readonly killed: number;
    readonly failed: number;
}

/**
 * Kills the sessions this extension owns. Two public operations:
 *   * `reap()` — connect-time housekeeping: detached corpses past the grace, and detached
 *     orphans idle past `orphanMaxAgeDays`.
 *   * `killWorkspaceSessions()` — the manual escape hatch: force-kill THIS workspace's
 *     sessions regardless of state (the "Kill Persistent Terminal Sessions" command).
 * Both share the same list -> filter -> kill spine and the same never-throw contract.
 */
export class SessionReaper {
    private readonly exec: RemoteExec;
    private readonly now: Clock;
    private readonly log: TmuxLog;
    private readonly minAgeSeconds: number;
    private readonly tmuxPath: string;
    private readonly orphanMaxAgeDays: number;

    constructor(deps: SessionReaperDeps) {
        this.exec = deps.exec;
        this.now = deps.now;
        this.log = deps.log;
        this.minAgeSeconds = deps.minAgeSeconds ?? DEFAULT_REAP_GRACE_SECONDS;
        this.tmuxPath = deps.tmuxPath ?? TMUX_BIN;
        this.orphanMaxAgeDays = deps.orphanMaxAgeDays ?? DEFAULT_ORPHAN_MAX_AGE_DAYS;
    }

    /**
     * List -> parse -> decide -> kill, in two round trips however many there are to kill.
     * Never throws: a failed list yields an all-zero outcome and a trace line, a kill that was
     * not confirmed is traced and not retried. The decision is a round trip old when the kill
     * arrives, so a session somebody attached to since is spared there. Logs one info line when
     * there was anything to report (invisible UX — a log line, never UI).
     *
     * `protect` names sessions the caller is about to use (this window's own mapping after
     * reconcile): they are neither killed nor counted, however old — a user returning after
     * a long absence must find their terminals, not a reaper that got there first.
     */
    async reap(options: { protect?: readonly string[] } = {}): Promise<ReapOutcome> {
        const listed = await this.listSessions();
        if (listed === undefined) {
            return { killed: 0, orphansKept: 0, orphansTotal: 0 }; // already traced; never break the connect
        }
        const { sessions, remoteNow, bootedAt } = listed;
        if (remoteNow === undefined) {
            this.log.trace('tmux reaper: the remote clock did not come back — old sessions are not aged this pass');
        }

        const now = remoteNow ?? this.now();
        const protect = new Set(options.protect ?? []);
        const reapOptions = {
            minAgeSeconds: this.minAgeSeconds,
            orphanMaxAgeDays: remoteNow === undefined ? 0 : this.orphanMaxAgeDays,
            bootedAt,
        };
        const verdicts = new Map(sessions
            .filter(session => !protect.has(session.name))
            .map(session => [session.name, reapVerdict(session, now, reapOptions)]));
        const named = (...wanted: ReapVerdict[]): string[] =>
            [...verdicts].filter(([, verdict]) => wanted.includes(verdict)).map(([name]) => name);
        const reaped = new Set(named('reap-corpse', 'reap-orphan'));
        const gone = await this.kill(sessions.filter(({ name }) => reaped.has(name)), { spareAttached: true });
        const killed = gone.length;
        const orphansTotal = named('orphan', 'reap-orphan').length;
        const orphansKilled = gone.filter(name => verdicts.get(name) === 'reap-orphan').length;

        const outcome = { killed, orphansKept: orphansTotal - orphansKilled, orphansTotal };
        if (outcome.killed > 0 || outcome.orphansKept > 0) {
            this.log.info(`tmux housekeeping: ${outcome.killed} killed, ${outcome.orphansKept} old sessions kept`);
        }
        return outcome;
    }

    /**
     * Force-kill EVERY session of this workspace (each of its `identities`) — the manual escape hatch
     * behind the "Kill Persistent Terminal Sessions (this workspace)" command
     * (docs/idea/tmux-approach.md). Unlike `reap()`, it ignores attached/live/grace
     * state: the user explicitly asked to nuke this workspace's terminals, so a
     * session with a live window or a client still attached is killed too. Scope is
     * held tight by `sessionSlot` (02) — only names that decode to a slot of one of THESE
     * identities qualify, so a sibling workspace on the same host or a foreign
     * session is never touched. Same fail-safe contract as `reap()`: a failed list
     * yields 0, a failed kill is traced and skipped, and it never throws (a command
     * must not surface an unhandled rejection). Resolves `undefined` when the sessions could
     * not be listed at all, otherwise how many were killed and how many could not be — so
     * the command can tell the user the real outcome, not just "killed 0".
     */
    async killWorkspaceSessions(identities: readonly WorkspaceIdentity[]): Promise<WorkspaceKillOutcome | undefined> {
        const doomed = await this.workspaceSessions(identities);
        if (doomed === undefined) {
            return undefined; // list probe failed — already traced; never throw from a command
        }

        const killed = (await this.kill(doomed)).length;
        if (killed > 0) {
            this.log.info(`tmux: killed ${killed} persistent session(s) for this workspace`);
        }
        return { killed, failed: doomed.length - killed };
    }

    /** How many sessions the workspace has (any state), or `undefined` when they could not be
     * listed — what the "terminals are still running" offer counts. Kills nothing. */
    async countWorkspaceSessions(identities: readonly WorkspaceIdentity[]): Promise<number | undefined> {
        return (await this.workspaceSessions(identities))?.length;
    }

    /** The listed sessions that decode to a slot of one of `identities` (the full
     * `code-<hash>-` prefix, so a sibling workspace or a foreign session never qualifies). */
    private async workspaceSessions(identities: readonly WorkspaceIdentity[]): Promise<TmuxSession[] | undefined> {
        const listed = await this.listSessions();
        return listed?.sessions.filter(session =>
            identities.some(({ hostKey, workspaceKey }) => sessionSlot(session.name, hostKey, workspaceKey) !== undefined));
    }

    /** Snapshot the remote's sessions and its clock, or `undefined` if the probe itself
     * failed (distinct from "zero sessions", which is a normal empty array). */
    private async listSessions(): Promise<{ sessions: TmuxSession[]; remoteNow?: number; bootedAt?: number } | undefined> {
        try {
            const result = await this.exec(buildListSessions(this.tmuxPath));
            const sessions = readListSessionsResult(result);
            if (sessions === undefined) {
                this.log.trace(`tmux reaper: list-sessions failed (rc ${result.code ?? 'unknown'}): ${result.stderr.trim()}`);
                return undefined;
            }
            return { sessions, remoteNow: parseListSessionsClock(result.stdout), bootedAt: parseListSessionsBoot(result.stdout) };
        } catch (err) {
            this.log.trace(`tmux reaper: list-sessions failed: ${errorText(err)}`);
            return undefined;
        }
    }

    /** Kill `sessions` in one command and return the names of those confirmed gone: tmux killed
     * them, or they were gone already. A new session that has the name by now is not touched. A delivered command is NOT proof: tmux can refuse it (protocol skew,
     * socket permissions) and an answer can fail to come back. Anything else, a rejection
     * (dead channel / missed deadline) included, is traced and swallowed. */
    private async kill(sessions: readonly TmuxSession[], opts: { readonly spareAttached?: boolean } = {}): Promise<string[]> {
        if (sessions.length === 0) {
            return [];
        }
        const names = sessions.map(({ name }) => name);
        try {
            const targets = sessions.map(({ name, createdEpoch }) => ({ name, created: createdEpoch }));
            const { stdout } = await this.exec(buildKillSessions(targets, { ...opts, tmuxPath: this.tmuxPath }));
            const verdicts = parseKillSessions(stdout, names.length);
            names.forEach((name, index) => {
                if (verdicts[index] !== 'gone') {
                    this.log.trace(`tmux reaper: ${name} not killed (${verdicts[index]})`);
                }
            });
            return names.filter((_name, index) => verdicts[index] === 'gone');
        } catch (err) {
            this.log.trace(`tmux reaper: killing ${names.length} session(s) failed: ${errorText(err)}`);
            return [];
        }
    }
}
