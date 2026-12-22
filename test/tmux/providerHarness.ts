import { afterEach, beforeEach, vi } from 'vitest';
import { withDeadline } from '../../src/common/deadline';
import { SLOT_MAPPING_STATE_KEY, TmuxTerminalProvider } from '../../src/tmux/terminalProvider';
import { sessionName } from '../../src/tmux/tmuxSession';

// Shared by the `terminalProvider.*.test.ts` files: a provider over a fake remote.
//
// The terminal provider is the user-facing heart of the fork: it decides which
// tmux session (slot) each VS Code terminal maps to. Both hard invariants live
// here — *invisible* (plain terminal options, no tmux branding) and *no zombies /
// no stealing* (a second client never -A-attaches into another client's live
// session; hand-off adopts detached orphans; the same client re-attaches its own).
// Every decision is pure over an injected `exec` + `workspaceState`, so the whole
// contract is unit-testable with no real ssh2 / VS Code.

export const HOST = 'example.com';
export const WS = '/home/user/proj';
export const CWD = '/home/user/proj';

/** Deterministic session name for a slot in the test workspace. */
export const name = (slot: number): string => sessionName(HOST, WS, slot);

/** The subset of `vscode.TerminalOptions` this provider produces. */
export interface LaunchOptions {
    readonly name?: string;
    readonly shellPath?: string;
    readonly shellArgs?: string[];
    readonly cwd?: string;
    readonly isTransient?: boolean;
    readonly env?: { readonly [key: string]: string | null | undefined };
}

/** The `-s <name>` target a launched/returned option-set attaches to. */
export const targetSession = (options: LaunchOptions): string => {
    const args = options.shellArgs ?? [];
    return args[args.indexOf('-s') + 1] ?? '';
};

/** A fake `vscode.Memento` backed by a Map — models client-local workspaceState. */
export function fakeState(initial: Record<string, unknown> = {}) {
    const store = new Map<string, unknown>(Object.entries(initial));
    return {
        keys: (): string[] => [...store.keys()],
        get: (key: string, def?: unknown): unknown => (store.has(key) ? store.get(key) : def),
        update: async (key: string, value: unknown): Promise<void> => {
            if (value === undefined) {
                store.delete(key);
            } else {
                store.set(key, value);
            }
        },
    };
}

/** This test window's client id (the owner tag its attaches write). */
export const ME = '1a2b3c4d-0011aabb';
/** Another machine's client id. */
export const OTHER = '9f8e7d6c-ffeeddcc';

/** `#{session_created}` of the sessions of {@link fakeExec}. */
export const CREATED = 1700000000;

/** A `list-sessions` stdout line: `<name> <attached> <windows> <created> <paneDead> o:<owner>`.
 * No owner → an untagged session (owner unknown). */
export const row = (sessionId: string, attached: boolean, windows = 1, created = CREATED, paneDead = false, owner = ''): string =>
    `${sessionId} ${attached ? 1 : 0} ${windows} ${created} ${paneDead ? 1 : 0} o:${owner}`;

/** A row for a session whose owner tag names `owner`. */
export const owned = (sessionId: string, attached: boolean, owner: string): string => row(sessionId, attached, 1, CREATED, false, owner);

/** The session names a batched `has-session` command asks about, in order. Matched on the
 * EXACT `-t =<name>` target the real tmux uses, not a loose substring: a bare `includes(name)`
 * mimicked the very prefix-match bug the `=` fix removes (it would report `code-<h>-01`
 * present when only `code-<h>-0` exists). */
export const hasTargets = (command: string): string[] =>
    [...command.matchAll(/has-session -t ='([^']*)'/g)].map(m => m[1]);

/** One tagged answer line of the batched `has-session` command (`__has <i> <rc> <msg>`). */
export const hasLine = (index: number, code: number, message = ''): string => `__has ${index} ${code} ${message}`;

/** A batched `has-session` reply: each asked-about name answered by `answer(name)`. */
export function hasReply(command: string, answer: (target: string) => { code: number; message?: string }) {
    const stdout = hasTargets(command)
        .map((target, index) => {
            const { code, message } = answer(target);
            return hasLine(index, code, message);
        })
        .join('\n');
    return { stdout, stderr: '', code: 0 };
}

/**
 * A `RemoteExec` that answers `list-sessions` with the given rows and the batched
 * `has-session` against a set of existing names (exit 0 = present; exit 1 + tmux's own
 * "can't find session" = absent), mirroring what the real tmux CLI reports.
 */
export function fakeExec(opts: { list?: string[]; existing?: string[]; clients?: string } = {}) {
    const listOut = (opts.list ?? []).join('\n');
    const listed = new Set((opts.list ?? []).map(line => line.split(' ')[0]));
    const existing = new Set(opts.existing ?? []);
    return vi.fn(async (command: string): Promise<ExecResult> => {
        if (command.includes('list-sessions')) {
            return { stdout: listOut, stderr: '', code: 0 };
        }
        if (command.includes('list-clients')) {
            return { stdout: opts.clients ?? '', stderr: '', code: 0 };
        }
        if (command.includes('has-session')) {
            return hasReply(command, target => existing.has(target)
                ? { code: 0 }
                : { code: 1, message: `can't find session: ${target}` });
        }
        if (isKill(command)) {
            return { stdout: allEnded(command), stderr: '', code: 0 };
        }
        // tmux refuses to create a name it lists.
        const claimed = claimTarget(command);
        if (claimed !== undefined && listed.has(claimed)) {
            return { stdout: '', stderr: `duplicate session: ${claimed}`, code: 1 };
        }
        return { stdout: claimed === undefined ? '' : `${CREATED}\n`, stderr: '', code: 0 };
    });
}

/** The session a slot claim (`new-session -d`) creates; `undefined` for any other command. */
export const claimTarget = (command: string): string | undefined => /'new-session' '-d' '-s' '([^']*)'/.exec(command)?.[1];

/** A claim can take itself back, so it names `kill-session` as well. */
export const isKill = (command: string): boolean => command.includes('kill-session') && claimTarget(command) === undefined;

/** The session an unconditional `kill-session` names: it ends whoever is attached. */
const plainKill = (command: string): string | undefined => /kill-session -t ='([^']*)'/.exec(command)?.[1];

/** A session a kill names, and what must still hold for it. */
interface EndTarget {
    readonly session: string;
    readonly created: number | undefined;
    readonly owner?: string;
    readonly onlyNeverAttached: boolean;
}

export const endTargets = (command: string): EndTarget[] =>
    [...command.matchAll(/for s in ([^/;]+)\/(\w+);(.*?)printf/g)].map(([, session, created, part]) => ({
        session,
        created: created === 'any' ? undefined : Number(created),
        owner: /@orst_owner\},([^}]+)\}/.exec(part)?.[1],
        onlyNeverAttached: part.includes('session_last_attached'),
    }));

/** The command goes on trying (`endSessions.ts`), as for a tab the user closed. An unused claim gets
 * one try. */
const keepsTrying = (command: string): boolean => command.includes('__end');

/** The answer to a kill of `gone.length` sessions: gone (killed, or not there any more) or spared. */
const endAnswer = (command: string, gone: readonly boolean[]): string => gone
    .map((ended, index) => `${keepsTrying(command) ? `__end ${index} __has 0` : `__has ${index}`} 0 ${ended ? '' : '__spared'}`)
    .join('\n');

/** The answer to a kill when nothing speaks for any of its sessions. */
export const allEnded = (command: string): string => endAnswer(command, endTargets(command).map(() => true));

/** What a fake exec may answer. `code` is optional so the many inline fakes below that only
 * care about stdout keep reading naturally; it defaults to 0 (see `makeProvider`). */
export interface ExecResult {
    readonly stdout: string;
    readonly stderr: string;
    readonly code?: number;
}

export function makeProvider(over: {
    exec?: ReturnType<typeof fakeExec>;
    /** A fully-formed `RemoteExec`, passed through untouched (e.g. one built by `createRemoteExec`). */
    rawExec?: import('../../src/tmux/remoteExec').RemoteExec;
    state?: ReturnType<typeof fakeState>;
    opened?: LaunchOptions[];
    historyLimit?: number;
    tmuxPath?: string;
    tmuxVersion?: string;
    tmuxTmpdir?: () => string | undefined;
    listTerminals?: () => readonly import('vscode').Terminal[];
    activeTab?: import('../../src/tmux/tabPresence').ActiveTab;
    reviveGraceMs?: number;
    reviveDeadlineMs?: number;
    reviveQuietMs?: number;
    handOff?: import('../../src/tmux/slotState').HandOffPolicy;
    offerTakeOver?: () => Promise<boolean>;
    staleClientSeconds?: number;
    /** Replaces the recording opener. */
    openTerminal?: import('../../src/tmux/terminalProvider').OpenTerminal;
    ctx?: import('../../src/tmux/terminalProvider').TmuxSessionContext;
} = {}) {
    const opened = over.opened ?? [];
    const exec = over.exec ?? fakeExec();
    const state = over.state ?? fakeState();
    const log = { info: vi.fn(), trace: vi.fn() };
    const provider = new TmuxTerminalProvider({
        ctx: over.ctx ?? { hostKey: HOST, workspaceKey: WS, cwd: CWD },
        // `code` defaults to 0 so a fake that omits it reads as tmux succeeding.
        exec: over.rawExec ?? (async (command: string) => ({ code: 0, ...await exec(command) })),
        state,
        // LaunchOptions is the subset this provider produces; narrow back to it for recording.
        openTerminal: over.openTerminal ?? ((options: import('vscode').TerminalOptions): void => {
            opened.push(options as LaunchOptions);
        }),
        listTerminals: over.listTerminals,
        activeTab: over.activeTab,
        reviveGraceMs: over.reviveGraceMs ?? 0,
        // Defaults to the grace so the existing waiting tests stay as quick as they were;
        // the claim-driven tests below set it explicitly.
        reviveDeadlineMs: over.reviveDeadlineMs ?? over.reviveGraceMs ?? 0,
        reviveQuietMs: over.reviveQuietMs ?? 0,
        log,
        historyLimit: over.historyLimit,
        tmuxPath: over.tmuxPath,
        tmuxVersion: over.tmuxVersion,
        tmuxTmpdir: over.tmuxTmpdir,
        clientId: ME,
        handOff: over.handOff,
        offerTakeOver: over.offerTakeOver,
        staleClientSeconds: over.staleClientSeconds,
    });
    return { provider, opened, exec, state, log };
}

/** The options carried by a returned `TerminalProfile` (mock stores them as-is). */
export const optionsOf = (profile: { options: unknown }): LaunchOptions => profile.options as LaunchOptions;

/** A promise and the function that settles it — for holding a remote call open. */
export function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(res => {
        resolve = res;
    });
    return { promise, resolve };
}

/**
 * Run a file's tests on a virtual clock that jumps to the next timer whenever nothing else is
 * left to do. The revive grace, deadlines and retries keep their real lengths and order relative
 * to each other, and cost no wall-clock time. A test that steps the clock by hand calls
 * `vi.setTimerTickMode('manual')`.
 */
export function useVirtualTime(): void {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setTimerTickMode('nextTimerAsync');
    });
    afterEach(() => {
        vi.useRealTimers();
    });
}

/** Let everything already due run: fire-and-forget remote calls and what follows them. */
export const flush = (): Promise<void> => new Promise<void>(res => setTimeout(res, 0));

/** One session of a {@link FakeRemote}. */
export interface FakeSession {
    owner?: string;
    /** `#{client_activity}` of each attached client. None: detached. */
    clients: number[];
    created: number;
    /** `@orst_closed`, as `<client id>:<epoch>`. */
    closed?: string;
    /** `#{session_last_attached}`; not needed for one that has clients. */
    lastAttached?: number;
}

/**
 * A remote that keeps state: claims create sessions, kills end them, lists report what is there
 * now. For tests about what is left behind after a race, where a canned answer would only repeat
 * the assumption under test. `now` is the remote's clock and follows the test's.
 */
export class FakeRemote {
    readonly sessions = new Map<string, FakeSession>();
    /** Client pid → session, for the pid query. */
    readonly pids = new Map<number, string>();
    readonly commands: string[] = [];
    /** Runs ahead of each command: await something to delay it, throw to fail it. */
    intercept: (command: string) => Promise<void> | void = () => undefined;
    private readonly epoch = 1_800_000_000;
    private readonly started = Date.now();

    get now(): number {
        return this.epoch + Math.floor((Date.now() - this.started) / 1000);
    }

    /** Add a session. Old enough by default that nobody is still opening it. */
    add(session: string, over: Partial<FakeSession> = {}): FakeSession {
        const added = { clients: [], created: this.now - 3600, ...over };
        this.sessions.set(session, added);
        return added;
    }

    /** Commands sent so far that contain `text`. */
    sent(text: string): string[] {
        return this.commands.filter(command => command.includes(text));
    }

    /** The sessions a command of ours ended, in order. */
    readonly killed: string[] = [];

    /** What a claim prints instead of when it created the session. */
    claimAnswer: string | undefined;
    /** Told of each of them. */
    onKill: (session: FakeSession) => void = () => undefined;

    private kill(session: string): void {
        const found = this.sessions.get(session);
        if (found && this.sessions.delete(session)) {
            this.killed.push(session);
            this.onKill(found);
        }
    }

    /** Every client of `session` goes away: its process ended. */
    detach(session: string): void {
        const found = this.sessions.get(session);
        if (found) {
            found.clients = [];
            found.lastAttached = this.now;
        }
        this.pids.forEach((attached, pid) => attached === session && this.pids.delete(pid));
    }

    /** The client that attached to `session` last, as the function that ends its process. It ends
     * nothing once the session's clients were replaced (`-D`). */
    clientOf(session: string): () => void {
        const found = this.sessions.get(session);
        const clients = found?.clients;
        const activity = clients?.at(-1);
        return () => {
            const index = clients?.indexOf(activity!) ?? -1;
            if (found?.clients === clients && index >= 0) {
                clients!.splice(index, 1);
                found!.lastAttached = this.now;
            }
        };
    }

    /** What `buildSetOwnerCommand` does, with time for others between its steps. */
    private async setOwner(session: string, owner: string, pid: number): Promise<void> {
        const read = (): string => {
            const found = this.sessions.get(session);
            return `${found?.owner} ${found?.lastAttached ?? found?.clients[0]}`;
        };
        const seen = read();
        await wait(1000);
        const isClient = this.pids.get(pid) === session;
        await wait(20);
        if (isClient && read() === seen) {
            this.sessions.get(session)!.owner = owner;
        }
    }

    /** One try of a kill. False: spared. */
    private tryEnd({ session, created, owner, onlyNeverAttached }: EndTarget): boolean {
        const found = this.sessions.get(session);
        if (found && (found.clients.length > 0 || (created !== undefined && found.created !== created) || (owner !== undefined && found.owner !== owner)
            || (onlyNeverAttached && found.lastAttached !== undefined))) {
            return false;
        }
        this.kill(session);
        return true;
    }

    /** What `buildEndSessionsCommand` does on the remote: try for 2 s, answer, and go on for 6 s. */
    private async end(target: EndTarget): Promise<boolean> {
        const keepTrying = async (tries: number): Promise<boolean> => {
            for (let i = 0; i < tries; i++) {
                if (this.tryEnd(target)) {
                    return true;
                }
                await wait(250);
            }
            return false;
        };
        const gone = await keepTrying(8);
        if (!gone) {
            void keepTrying(24);
        }
        return gone;
    }

    private stopped: Promise<void> | undefined;
    private goOn: () => void = () => undefined;

    /** The tmux server is stopped (SIGSTOP). A command sent now gets no answer within its deadline,
     * and waits on the host all the same: it runs at {@link resume}, whoever sent it is long gone.
     * What claims do then is {@link claim}'s. */
    stop(): void {
        const { promise, resolve } = deferred<void>();
        this.stopped = promise;
        this.goOn = resolve;
    }

    /** ...and goes on, with what has been waiting, first come first served. */
    resume(): void {
        this.stopped = undefined;
        this.goOn();
    }

    /** Settles when the tmux server runs. */
    async running(): Promise<void> {
        await this.stopped;
    }

    readonly exec = async (command: string): Promise<{ stdout: string; stderr: string; code: number }> => {
        this.commands.push(command);
        await this.intercept(command);
        if (this.stopped === undefined) {
            return this.run(command);
        }
        const ran = this.stopped.then(() => claimTarget(command) === undefined ? this.run(command) : this.lateClaim(command));
        return withDeadline(ran, 8000, 'tmux command');
    };

    /** The shell of a claim that waited is gone too: sshd or the login manager ended it with its
     * connection. Then nothing takes the claim back. */
    abandonsClaims = false;

    /** A claim that waited for {@link resume}. Whatever was sent after it is answered first (its
     * `run-shell`), and it takes itself back (`buildClaimSessionCommand`). */
    private async lateClaim(command: string): Promise<{ stdout: string; stderr: string; code: number }> {
        await wait(50);
        const answer = this.claim(command);
        if (answer.code === 0 && !this.abandonsClaims) {
            await wait(5);
            endTargets(command).forEach(target => this.tryEnd(target));
            return { stdout: '', stderr: '', code: 1 };
        }
        return answer;
    }

    private claim(command: string): { stdout: string; stderr: string; code: number } {
        const session = claimTarget(command)!;
        if (this.sessions.has(session)) {
            return { stdout: '', stderr: `duplicate session: ${session}`, code: 1 };
        }
        const owner = /'@orst_owner' '([^']*)'/.exec(command)?.[1];
        const { created } = this.add(session, { owner, created: this.now });
        return { stdout: `${this.claimAnswer ?? created}\n`, stderr: '', code: 0 };
    }

    private async run(command: string): Promise<{ stdout: string; stderr: string; code: number }> {
        const ok = (stdout = ''): { stdout: string; stderr: string; code: number } => ({ stdout, stderr: '', code: 0 });
        const tag = /grep -qx (\d+) .*set-option -t =(\S+): @orst_owner ([^"]+)"/.exec(command);
        if (tag) {
            await this.setOwner(tag[2], tag[3], Number(tag[1]));
            return ok();
        }
        const renamed = /rename-session -t ='([^']*)' '([^']*)'/.exec(command);
        if (renamed) {
            const [, from, to] = renamed;
            const found = this.sessions.get(from);
            if (!found) {
                return { stdout: '', stderr: `can't find session: ${from}`, code: 1 };
            }
            if (this.sessions.has(to)) {
                return { stdout: '', stderr: `duplicate session: ${to}`, code: 1 };
            }
            this.sessions.delete(from);
            this.sessions.set(to, found);
            this.pids.forEach((session, pid) => session === from && this.pids.set(pid, to));
            return ok();
        }
        if (command.includes('list-sessions')) {
            return ok([`__now ${this.now}`, ...[...this.sessions].map(([session, { owner, clients, created, closed, lastAttached }]) =>
                `${session} ${clients.length} 1 ${created} 0 l:${lastAttached ?? clients[0] ?? ''} o:${owner ?? ''} c:${closed ?? ''}`)].join('\n'));
        }
        if (command.includes('#{client_pid}')) {
            return ok([...this.pids].map(([pid, session]) => `${pid} ${session}`).join('\n'));
        }
        if (command.includes('list-clients')) {
            return ok([`__now ${this.now}`, ...[...this.sessions].flatMap(([session, { clients }]) =>
                clients.map(activity => `${session} ${activity}`))].join('\n'));
        }
        if (command.includes('has-session')) {
            return hasReply(command, session => this.sessions.has(session)
                ? { code: 0 } : { code: 1, message: `can't find session: ${session}` });
        }
        const killed = plainKill(command);
        if (killed !== undefined) {
            this.kill(killed);
            return ok();
        }
        if (isKill(command)) {
            const gone = await Promise.all(endTargets(command)
                .map(target => keepsTrying(command) ? this.end(target) : this.tryEnd(target)));
            return ok(endAnswer(command, gone));
        }
        return claimTarget(command) === undefined ? ok() : this.claim(command);
    }
}

/** A window terminal launched with this provider's argv for `session`. `exitStatus` is set by
 * {@link closedBy}. */
export function terminalOn(session: string): import('vscode').Terminal {
    return {
        creationOptions: { shellPath: 'tmux', shellArgs: ['new-session', '-A', '-s', session] },
        exitStatus: undefined,
        processId: Promise.resolve(undefined),
        dispose: vi.fn(),
        show: vi.fn(),
    } as unknown as import('vscode').Terminal;
}

/** The terminal as VS Code reports it once closed for `reason` (`TerminalExitReason`). */
export const closedBy = (terminal: import('vscode').Terminal, reason: number): import('vscode').Terminal =>
    Object.assign(terminal, { exitStatus: { code: undefined, reason } });
export const PROCESS_EXIT = 2;
export const USER_CLOSE = 3;

/** Wait `ms` of the test's clock. */
export const wait = (ms: number): Promise<void> => new Promise<void>(res => setTimeout(res, ms));

/**
 * What VS Code itself has on screen, which is not always what its API lists: a tab dragged to
 * another window stays in `window.terminals`, and no close is reported (`tabPresence.ts`).
 */
export class FakeTabs {
    /** How long `show()` takes to come back as a change of the active terminal. */
    latencyMs = 5;
    /** What "focus the active terminal" does instead of its work. */
    focusInstead: (() => Promise<unknown>) | undefined;
    private readonly real = new Set<import('vscode').Terminal>();
    private active: import('vscode').Terminal | undefined;
    /** Where the active terminal is, for one that is not really there any more. */
    private staleIn: 'split' | 'editor' | undefined;

    readonly current = (): import('vscode').Terminal | undefined => this.active;

    readonly focus = async (): Promise<unknown> => {
        if (this.focusInstead) {
            return this.focusInstead();
        }
        if (this.staleIn === 'split') {
            throw new Error('Terminal with ID 7 does not exist (has it already been disposed?)');
        }
        if (this.staleIn === 'editor') {
            this.active = [...this.real][0];
            this.staleIn = undefined;
        }
        return undefined;
    };

    /** The terminal is on screen, and answers `show()` as one does. */
    opened(terminal: import('vscode').Terminal): void {
        this.real.add(terminal);
        if (!vi.isMockFunction(terminal.show)) {
            return; // a test's own terminal, for something else
        }
        vi.mocked(terminal.show).mockImplementation(() => {
            setTimeout(() => {
                if (this.real.has(terminal)) {
                    this.active = terminal;
                    this.staleIn = undefined;
                }
            }, this.latencyMs);
        });
    }

    closed(terminal: import('vscode').Terminal): void {
        this.real.delete(terminal);
        if (this.active === terminal) {
            this.active = [...this.real][0];
        }
    }

    /** The tab is dragged to another window. From a split, or from the editor area, the API can go
     * on naming it as the active one. */
    draggedAway(terminal: import('vscode').Terminal, staleIn?: 'split' | 'editor'): void {
        this.closed(terminal);
        if (staleIn !== undefined) {
            this.active = terminal;
            this.staleIn = staleIn;
        }
    }
}

/** How soon a closed tab's process is killed when it is not printing (VS Code's pty host). */
const CLIENT_LEAVES_MS = 250;

/** Production's waits, which `makeProvider` otherwise shortens to nothing. */
const REAL_WAITS = { reviveGraceMs: 2500, reviveDeadlineMs: 10000, reviveQuietMs: 2000 };

/** A provider over `remote` with production's revive waits, whose mapping lists `mapped`. */
export function windowOn(remote: FakeRemote, mapped: number[] = [], over: Parameters<typeof makeProvider>[0] = {}) {
    const state = over.state ?? fakeState({ [SLOT_MAPPING_STATE_KEY]: Object.fromEntries(mapped.map(slot => [String(slot), name(slot)])) });
    const opened: LaunchOptions[] = [];
    const terminals: import('vscode').Terminal[] = [];
    const tabs = new FakeTabs();
    const made = makeProvider({
        rawExec: remote.exec, opened, listTerminals: () => terminals, activeTab: tabs, ...REAL_WAITS, ...over, state,
    });
    /** Ends each terminal's own client, and no other that is on the same session. */
    const processes = new Map<import('vscode').Terminal, () => void>();
    /** VS Code opens a terminal on `session` in this window. Its client is the last one there. */
    const show = (terminal: import('vscode').Terminal): import('vscode').Terminal => {
        terminals.push(terminal);
        tabs.opened(terminal);
        const { shellArgs } = terminal.creationOptions as LaunchOptions;
        if (shellArgs) {
            processes.set(terminal, remote.clientOf(targetSession({ shellArgs })));
        }
        made.provider.handleTerminalOpened(terminal);
        return terminal;
    };
    const leave = (terminal: import('vscode').Terminal, reason: number): void => {
        terminals.splice(terminals.indexOf(terminal), 1);
        tabs.closed(terminal);
        made.provider.handleTerminalClosed(closedBy(terminal, reason));
    };
    /** ...and it closes. After a user's close VS Code kills its process, `CLIENT_LEAVES_MS` later
     * unless it is still printing. */
    const close = (terminal: import('vscode').Terminal, reason: number, clientLeavesMs = CLIENT_LEAVES_MS): void => {
        const endProcess = processes.get(terminal);
        if (reason === USER_CLOSE && endProcess) {
            setTimeout(endProcess, clientLeavesMs);
        }
        leave(terminal, reason);
    };
    /** "Terminal: Detach Session", or the tab dragged to another window: reported as a user's
     * close, but the process lives on. */
    const moveAway = (terminal: import('vscode').Terminal): void => leave(terminal, USER_CLOSE);
    /** The user presses "New Terminal" and VS Code opens what it got. */
    const newTerminal = async (): Promise<import('vscode').Terminal> => {
        const session = targetSession(optionsOf(await made.provider.provideTerminalProfile()));
        const found = remote.sessions.get(session);
        if (found) {
            found.clients.push(remote.now);
            found.owner = ME;
        }
        return show(terminalOn(session));
    };
    return { ...made, state, opened, tabs, show, close, moveAway, newTerminal };
}
