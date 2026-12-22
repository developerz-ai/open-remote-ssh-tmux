import { DeadlineError } from '../common/deadline';
import { errorText } from '../common/errorText';
import { buildEndSessionsCommand, parseEndSessions, type EndTarget } from './endSessions';
import {
    buildClaimSessionCommand,
    buildClearClosedCommand,
    buildHasSessionsCommand,
    buildListClientPidsCommand,
    buildListClientsCommand,
    buildListSessions,
    buildRenameSession,
    buildSetOwnerCommand,
    classifyTmuxFailure,
    isDuplicateSession,
    parseClaimedSession,
    parseHasSessions,
    parseListClientPids,
    parseListClients,
    parseListSessionsClock,
    readListSessionsResult,
    sessionName,
    sessionSlot,
    type KillVerdict,
    type TmuxSession,
    type TmuxTargetVerdict,
} from './tmuxSession';
import { isClientStale, type SlotOwner } from './slotState';
import type { RemoteExec, RemoteExecResult } from './remoteExec';

// What the remote says about this workspace's sessions, and the few things this window does to
// them: every remote call of the terminal layer goes through here. Two rules hold for all of
// them. Nothing here rejects: a call that got no answer says so in its result, and "could not
// ask" is never reported as "not there". And whether the remote answers at all is remembered in
// one place, so one silent remote costs a caller one deadline, not one per question.

/** The narrow slice of `Log` the terminal layer uses (ISP) — one-line invisible-UX logs. */
export interface TmuxLog {
    info(message: string): void;
    trace(message: string): void;
}

/** The resolved (host, workspace) this layer serves. Slot → session name is a
 * pure function of these, so the mapping is stable across reconnects. */
export interface TmuxSessionContext {
    /** Stable host identity (e.g. the resolved hostname) — half of the session hash. */
    readonly hostKey: string;
    /** Remote workspace path — the other half of the session hash. */
    readonly workspaceKey: string;
    /** Remote working directory new sessions start in (workspace folder). */
    readonly cwd: string;
    /** The identities older versions named this workspace's sessions by (`sessionIdentity`).
     * Sessions still under one are adopted into this identity (`rename-session`) on the first
     * reconcile that can, so an upgrade strands nothing. */
    readonly legacy?: ReadonlyArray<{
        readonly hostKey: string;
        readonly workspaceKey: string;
    }>;
}

/**
 * How long after the remote missed a deadline a new terminal skips asking it again.
 *
 * Every remote call is bounded by a deadline, but they used to be paid one after another: a
 * reload against a hung tmux spent a deadline on each of its probes, and "New Terminal", which
 * waits for that reconcile, then spent one more on its own — a plain shell after 32 s (EDH row
 * 24) for what one deadline had already settled. A terminal asked for within this window of a
 * missed deadline is a plain shell at once; after it, the next one asks again. A call that failed
 * at once (no connection, a refused channel) is no reason to wait: so will the next, or not.
 */
export const UNREACHABLE_RETRY_MS = 5000;

/** When something the remote did not answer is asked again. Bounded: a remote that stays silent
 * for longer is one the next connect deals with. */
export const UNANSWERED_RETRY_MS: readonly number[] = [5_000, 15_000, 45_000, 60_000];

/**
 * How long a session another window has just created is taken to be still waiting for that
 * window's terminal. A new terminal's session is created on the remote (detached) a round trip
 * and a process start before the terminal attaches to it, and in between it looks exactly like
 * an orphan. Adopting it then puts two windows on one session.
 */
export const CLAIM_SETTLE_SECONDS = 5;

/** Tabs closed within this time are ended by one command, all but the first. */
const KILL_BATCH_MS = 50;

/** One of this workspace's sessions as seen on the remote right now. */
export interface RemoteSession {
    readonly slot: number;
    readonly name: string;
    readonly attached: boolean;
    readonly windows: number;
    readonly owner: SlotOwner;
    /** `#{session_created}`. */
    readonly created: number;
    /** tmux says that no client has ever been attached to it. */
    readonly neverAttached: boolean;
    /** When the window that owns the session went away (its close marker), if the marker
     * names the session's CURRENT owner — one left by an earlier owner says nothing about the
     * client on it now. Remote epoch seconds. */
    readonly closedAt?: number;
    /** The close marker names this window: left by its previous connection (a reload, a
     * reconnect), and withdrawn by the next reconcile. */
    readonly closedByMe: boolean;
    /** Another window created it moments ago and nobody is attached yet
     * ({@link CLAIM_SETTLE_SECONDS}). */
    readonly beingOpened: boolean;
}

/** What creating a slot's session came to: created here; refused because the name exists; or
 * neither, so it may or may not exist now (no answer, or a failure further down the chain). */
export type ClaimOutcome = 'claimed' | 'taken' | 'unknown';

/** One session waiting for the next kill command. */
interface PendingKill extends EndTarget {
    readonly done: (verdict: KillVerdict) => void;
}

export interface WorkspaceSessionsDeps {
    readonly ctx: TmuxSessionContext;
    readonly exec: RemoteExec;
    readonly log: TmuxLog;
    readonly clientId: string;
    readonly tmuxPath: string;
    readonly tmuxVersion?: string;
    readonly staleClientSeconds: number;
}

export class WorkspaceSessions {
    private readonly ctx: TmuxSessionContext;
    private readonly exec: RemoteExec;
    private readonly log: TmuxLog;
    /** This window's owner tag. */
    readonly clientId: string;
    private readonly tmuxPath: string;
    private readonly tmuxVersion?: string;
    private readonly staleClientSeconds: number;
    /** The last call that got no answer; `undefined` once one has been answered since. */
    private unanswered: { readonly at: number; readonly hung: boolean } | undefined;
    /** The remote's clock as of the last list. */
    private listedAt: number | undefined;
    /** Slots with a session on the remote, whoever is on it, as of the last list. Only a hint
     * that saves a refused claim: what keeps two windows apart is the claim itself. */
    private occupied = new Set<number>();
    /** Slot → `#{session_created}`, as of the last list or claim. */
    private created = new Map<number, number>();
    /** Sessions for the next kill command ({@link kill}), and the wait it is sent after. */
    private pendingKills: PendingKill[] = [];
    private killBatch: ReturnType<typeof setTimeout> | undefined;

    constructor(deps: WorkspaceSessionsDeps) {
        this.ctx = deps.ctx;
        this.exec = deps.exec;
        this.log = deps.log;
        this.clientId = deps.clientId;
        this.tmuxPath = deps.tmuxPath;
        this.tmuxVersion = deps.tmuxVersion;
        this.staleClientSeconds = deps.staleClientSeconds;
    }

    nameOf(slot: number): string {
        return sessionName(this.ctx.hostKey, this.ctx.workspaceKey, slot);
    }

    /** The slot `name` encodes when it is one of this workspace's sessions. */
    slotOf(name: string): number | undefined {
        return sessionSlot(name, this.ctx.hostKey, this.ctx.workspaceKey);
    }

    /** Classify a session's owner tag against this window's id. */
    ownerOf(tag: string | undefined): SlotOwner {
        if (tag === undefined) {
            return 'unknown';
        }
        return tag === this.clientId ? 'me' : 'other';
    }

    /** The last call got no answer (dead channel, missed deadline). */
    get silent(): boolean {
        return this.unanswered !== undefined;
    }

    /** …and that was less than `ms` ago. */
    failedWithin(ms: number): boolean {
        return this.unanswered !== undefined && Date.now() - this.unanswered.at < ms;
    }

    /** …because it missed its deadline, so recently that asking again would only cost another. */
    get hung(): boolean {
        return this.unanswered?.hung === true && this.failedWithin(UNREACHABLE_RETRY_MS);
    }

    isOccupied(slot: number): boolean {
        return this.occupied.has(slot);
    }

    /** When `slot`'s session was created, if a list has shown the one it has now. */
    createdAt(slot: number): number | undefined {
        return this.created.get(slot);
    }

    /** `list-sessions`, every session on the server; `undefined` when it could not be read
     * (no answer, or tmux could not say) — distinct from "no sessions". */
    async list(): Promise<TmuxSession[] | undefined> {
        const result = await this.ask(buildListSessions(this.tmuxPath), 'list-sessions');
        if (result === undefined) {
            return undefined;
        }
        const parsed = readListSessionsResult(result);
        if (parsed === undefined) {
            this.log.trace(`tmux list-sessions failed (rc ${result.code ?? 'unknown'}): ${result.stderr.trim()}`);
            return undefined;
        }
        this.listedAt = parseListSessionsClock(result.stdout);
        return parsed;
    }

    /** This workspace's sessions, read now; `undefined` when the list could not be read. */
    async read(): Promise<RemoteSession[] | undefined> {
        const listed = await this.list();
        return listed === undefined ? undefined : this.absorb(listed);
    }

    /** This workspace's sessions out of a full list, and the occupied slots refreshed from it. */
    absorb(listed: readonly TmuxSession[]): RemoteSession[] {
        const now = this.listedAt;
        const sessions: RemoteSession[] = [];
        for (const session of listed) {
            const slot = this.slotOf(session.name);
            if (slot === undefined) {
                continue; // another workspace/user's session — not ours to touch
            }
            const owner = this.ownerOf(session.owner);
            const closed = session.closed;
            sessions.push({
                slot,
                name: session.name,
                attached: session.attached,
                windows: session.windows,
                owner,
                created: session.createdEpoch,
                neverAttached: session.neverAttached === true,
                closedAt: closed !== undefined && closed.client === session.owner ? closed.at : undefined,
                closedByMe: closed?.client === this.clientId,
                beingOpened: session.neverAttached === true && owner === 'other'
                    && now !== undefined && now - session.createdEpoch < CLAIM_SETTLE_SECONDS,
            });
        }
        this.occupied = new Set(sessions.map(session => session.slot));
        this.created = new Map(sessions.map(session => [session.slot, session.created]));
        return sessions;
    }

    /**
     * Slots of those `held` sessions whose clients are all abandoned — idle past the
     * threshold, or untouched since their window closed (`closedAt`) — the staleness input to
     * the slot decision. One extra round-trip, paid only when some session is held by a client
     * that is not ours (the hand-off case); every failure reads as "not stale", because absent
     * evidence must never license `-D`.
     */
    async abandoned(held: readonly RemoteSession[]): Promise<Set<number>> {
        const foreign = held.filter(session => session.attached && session.owner !== 'me');
        if (foreign.length === 0 || this.silent) {
            return new Set();
        }
        const result = await this.ask(buildListClientsCommand(this.tmuxPath), 'list-clients');
        if (result === undefined) {
            return new Set();
        }
        const { now, clients } = parseListClients(result.stdout);
        if (result.code !== 0 || now === undefined) {
            this.log.trace(`tmux list-clients unusable (rc ${result.code ?? 'unknown'}) — treating every client as live`);
            return new Set();
        }
        return new Set(foreign
            .filter(session => isClientStale(
                clients.filter(client => client.session === session.name).map(client => client.activity),
                now, this.staleClientSeconds, session.closedAt))
            .map(session => session.slot));
    }

    /** Client pid → session name, every client on the server; `undefined` when not readable. */
    async clientSessions(): Promise<Map<number, string> | undefined> {
        const result = await this.ask(buildListClientPidsCommand(this.tmuxPath), 'list-clients (pids)');
        if (result === undefined) {
            return undefined;
        }
        if (result.code !== 0) {
            this.log.trace(`tmux list-clients (pids) unusable (rc ${result.code ?? 'unknown'})`);
            return undefined;
        }
        return new Map(parseListClientPids(result.stdout).map(client => [client.pid, client.session]));
    }

    /**
     * Whether each named session still exists, from ONE batched `has-session` round-trip,
     * classified by exit status and message (`classifyTmuxFailure`). Only `absent` is proof of
     * absence: no answer, or a missing one, is `unreachable`, which is not the same as "no". A
     * mapping is pruned on this verdict, and the mapping is client-local, the only record of
     * which session belongs to which slot.
     */
    async verdicts(names: readonly string[]): Promise<TmuxTargetVerdict[]> {
        const unreachable = names.map((): TmuxTargetVerdict => 'unreachable');
        if (names.length === 0 || this.silent) {
            return unreachable; // nothing to ask, or the list just before this got no answer
        }
        const result = await this.ask(buildHasSessionsCommand(names, this.tmuxPath), 'has-session');
        return result === undefined
            ? unreachable
            : parseHasSessions(result.stdout, names.length).map(({ code, message }) => classifyTmuxFailure(message, code));
    }

    /**
     * Create `slot`'s session on the remote, detached and only if absent — the one step that
     * decides which window gets a slot (`buildClaimSessionCommand`). It needs no list first:
     * tmux refuses a name that exists, whoever holds it.
     */
    async claim(slot: number, historyLimit: number | undefined): Promise<ClaimOutcome> {
        const result = await this.ask(buildClaimSessionCommand(this.nameOf(slot), this.ctx.cwd, {
            historyLimit,
            tmuxPath: this.tmuxPath,
            tmuxVersion: this.tmuxVersion,
            owner: this.clientId,
        }), `claim of slot ${slot}`);
        if (result === undefined) {
            return 'unknown';
        }
        if (result.code === 0) {
            const created = parseClaimedSession(result.stdout);
            if (created === undefined) {
                this.created.delete(slot);
            } else {
                this.created.set(slot, created);
            }
            return 'claimed';
        }
        if (isDuplicateSession(result.stderr)) {
            return 'taken';
        }
        this.log.trace(`tmux terminal: claim of slot ${slot} not confirmed (rc ${result.code ?? 'unknown'}): ${result.stderr.trim()}`);
        return 'unknown';
    }

    /**
     * Kill a session once nobody is attached to it, if it is still `owner`'s by then (`undefined`:
     * whoever's). Both are tmux's to check, in the command that kills: a window that was asleep or
     * offline still shows the tabs of sessions taken over meanwhile, and closing one of those is no
     * reason to end the other machine's work. `spared` means the remote goes on trying for a while
     * (`endSessions.ts`). WHETHER to kill is decided in `closedSessions.ts`, not here.
     *
     * The first command leaves at once: the window may be reloaded the next moment. Tabs closed
     * together with it ("Kill All Terminals") share a second one.
     */
    kill(name: string, owner: string | undefined): Promise<KillVerdict> {
        return new Promise(done => {
            this.pendingKills.push({ name, owner, done });
            if (this.killBatch === undefined) {
                void this.sendKills();
                this.killBatch = setTimeout(() => {
                    this.killBatch = undefined;
                    void this.sendKills();
                }, KILL_BATCH_MS);
            }
        });
    }

    private async sendKills(): Promise<void> {
        const batch = this.pendingKills;
        this.pendingKills = [];
        if (batch.length === 0) {
            return;
        }
        const result = await this.ask(buildEndSessionsCommand(batch, this.tmuxPath), `kill of ${batch.map(({ name }) => name).join(', ')}`);
        const verdicts = parseEndSessions(result?.stdout ?? '', batch.length);
        batch.forEach(({ name, done }, index) => {
            const verdict = verdicts[index];
            const slot = this.slotOf(name);
            if (verdict === 'gone' && slot !== undefined) {
                this.occupied.delete(slot);
                this.created.delete(slot);
            }
            if (verdict === 'unconfirmed' && result !== undefined) {
                this.log.trace(`tmux terminal: kill of ${name} not confirmed (rc ${result.code ?? 'unknown'})`);
            }
            done(verdict);
        });
    }

    /** Make this window the owner of `name`, if the process `clientPid` of one of its tabs is still
     * a client of it (`ownerTags.ts`). False when that got no answer; whether the tag was written is
     * not known. */
    async tagAsOurs(name: string, clientPid: number): Promise<boolean> {
        return await this.ask(buildSetOwnerCommand(name, this.clientId, clientPid, this.tmuxPath), `owner tag of ${name}`) !== undefined;
    }

    /** Rename a session: `renamed`, `absent` (it is gone), or `unconfirmed`. */
    async rename(from: string, to: string): Promise<'renamed' | 'absent' | 'unconfirmed'> {
        const result = await this.ask(buildRenameSession(from, to, this.tmuxPath), `rename of ${from}`);
        if (result === undefined) {
            return 'unconfirmed';
        }
        switch (classifyTmuxFailure(result.stderr, result.code)) {
            case 'present': return 'renamed';
            case 'absent': return 'absent';
            default:
                this.log.trace(`tmux legacy adoption: rename of ${from} not confirmed (rc ${result.code ?? 'unknown'})`);
                return 'unconfirmed';
        }
    }

    /**
     * Withdraw the close markers this window's previous connection left (a reload or a
     * reconnect drops the connection exactly like a close does — `buildCloseWatchCommand`).
     * This window is back, so another machine must not read its terminals as abandoned. Not
     * awaited: nothing depends on it, and a marker that survives a failed attempt is still
     * checked against input since (`isClientStale`) and retried next reconcile.
     */
    withdrawCloseMarkers(sessions: readonly RemoteSession[]): void {
        const names = sessions.filter(session => session.closedByMe).map(session => session.name);
        if (names.length === 0) {
            return;
        }
        void this.ask(buildClearClosedCommand(names, this.tmuxPath), 'close marker withdrawal').then(result => {
            if (result !== undefined) {
                this.log.trace(`tmux terminals: this window is back on ${names.length} session(s)`);
            }
        });
    }

    /** Run one command; `undefined` when it got no answer, which is traced and remembered. */
    private async ask(command: string, what: string): Promise<RemoteExecResult | undefined> {
        try {
            const result = await this.exec(command);
            this.unanswered = undefined;
            return result;
        } catch (err) {
            this.unanswered = { at: Date.now(), hung: err instanceof DeadlineError };
            this.log.trace(`tmux ${what} failed: ${errorText(err)}`);
            return undefined;
        }
    }
}
