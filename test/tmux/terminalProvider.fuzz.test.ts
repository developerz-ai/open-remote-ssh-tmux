import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { DeadlineError } from '../../src/common/deadline';
import { TmuxTerminalProvider } from '../../src/tmux/terminalProvider';
import { claimTarget, FakeRemote, type FakeSession, fakeState, HOST, optionsOf, PROCESS_EXIT, useVirtualTime, USER_CLOSE, wait, WS } from './providerHarness';

// Random interleavings of what users, VS Code and the network do, on one machine and on two, over
// a remote that keeps state. The seeds are fixed, so a failure can be run again: the message names
// the seed, and `World.events` holds the story. The rule that must hold at every moment is that
// no session is ended that no user closed.

useVirtualTime();

const PC = '1a2b3c4d-0011aabb';
const LAPTOP = '9f8e7d6c-ffeeddcc';

/** mulberry32: small, and the same numbers everywhere. */
function random(seed: number): () => number {
    let a = seed;
    return () => {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** A terminal's process: a tmux client, which can outlive the window that showed it. */
interface Client {
    readonly pid: number;
    /** The session it is attached to; `undefined` before, and for a plain shell. */
    session?: string;
    typedAt: number;
    /** The tab that shows it, if any does, and since when. */
    tab?: Tab;
    shownAt: number;
    /** The window whose terminal it was started for. */
    readonly startedBy: string;
    /** Its tab moved to a window that is not part of this. */
    elsewhere?: boolean;
}

interface Tab {
    readonly terminal: vscode.Terminal;
    readonly client: Client;
    readonly window: Window;
}

class World {
    readonly remote = new FakeRemote();
    readonly clients = new Set<Client>();
    /** Sessions a user closed. One that is attached again was not closed for good. */
    readonly closed = new WeakSet<FakeSession>();
    /** Sessions whose window heard that its claim created them, or that a user got a terminal for. */
    readonly asked = new WeakSet<FakeSession>();
    /** Sessions somebody has worked in. */
    readonly used = new WeakSet<FakeSession>();
    readonly broken = new Set<string>();
    readonly events: string[] = [];
    private nextPid = 100;
    private readonly started = Date.now();

    constructor(readonly chance: () => number, readonly linksFail: boolean) {
        this.remote.onKill = session => {
            if (this.used.has(session) && !this.closed.has(session)) {
                this.fail('ended a session no user closed');
            }
        };
    }

    log(event: string): void {
        this.events.push(`${((Date.now() - this.started) / 1000).toFixed(1)} ${event}`);
    }

    fail(rule: string): void {
        this.log(`!! ${rule}`);
        this.broken.add(rule);
    }

    client(startedBy: string): Client {
        return { pid: this.nextPid++, typedAt: this.remote.now, shownAt: Date.now(), startedBy };
    }

    /** Tmux hangs for a while, and carries out what has been waiting for it when it goes on. */
    hang(windows: readonly Window[]): void {
        this.log('TMUX HANGS');
        this.remote.stop();
        this.remote.abandonsClaims = this.chance() < 0.5;
        windows.forEach(window => window.troubled());
        setTimeout(() => {
            this.log('TMUX GOES ON');
            this.remote.resume();
            windows.forEach(window => window.troubled());
        }, 1000 + this.chance() * 30_000);
    }

    /** What a terminal's launch arguments do on the remote. */
    attach(client: Client, args: readonly string[], owner: string): void {
        const session = args[args.indexOf('-s') + 1];
        const { sessions } = this.remote;
        const found = sessions.get(session) ?? this.remote.add(session, { created: this.remote.now });
        const others = [...this.clients].filter(other => other.session === session);
        if (args.includes('-D')) {
            // Two windows that attach to a detached session within half a second share it: a known
            // limit. The first to attach again ends that, and which of them does is chance.
            const isShared = others.some(({ startedBy }) => startedBy === owner);
            for (const other of others) {
                // With its link down, a window that was handed a terminal cannot say so. And one that
                // hands its terminals over and is back at once may take them back: saying so takes
                // the other about 1.5 s, and a restore goes by a list up to 2 s old.
                if (!isShared && other.tab !== undefined && !other.tab.window.wasTroubledSince(other.shownAt) && Date.now() - other.shownAt > 4000
                    && other.tab.window.id !== owner && this.remote.now - other.typedAt < 120) {
                    this.fail('took a terminal in use from the other machine');
                }
                this.end(other);
            }
        }
        client.session = session;
        client.typedAt = this.remote.now;
        found.owner = owner;
        found.lastAttached = this.remote.now;
        this.used.add(found);
        this.closed.delete(found);
        this.clients.add(client);
        this.update(session);
    }

    /** The client is gone from its session. */
    detach(client: Client): void {
        this.clients.delete(client);
        if (client.session !== undefined) {
            this.update(client.session);
        }
    }

    /** ...and VS Code notices that the process behind its tab ended. */
    end(client: Client): void {
        this.detach(client);
        setTimeout(() => client.tab?.window.closed(client.tab, PROCESS_EXIT), 50);
    }

    typed(): void {
        for (const client of this.clients) {
            if (client.tab !== undefined) {
                client.typedAt = this.remote.now;
                this.update(client.session!);
            }
        }
    }

    /** Let the remote's own tables say who is attached. */
    private update(session: string): void {
        const attached = [...this.clients].filter(client => client.session === session);
        const found = this.remote.sessions.get(session);
        if (found) {
            found.clients = attached.map(({ typedAt }) => typedAt);
        }
        this.remote.pids.clear();
        this.clients.forEach(({ pid, session: on }) => this.remote.pids.set(pid, on!));
    }
}

class Window {
    link: 'ok' | 'refuse' | 'hang' = 'ok';
    tabs: Tab[] = [];
    /** Tabs dragged to another window. VS Code goes on listing them, and reports no close. */
    draggedAway: Tab[] = [];
    /** When this window last could not reach tmux. */
    private troubledAt = -1;
    /** What VS Code's API names as the active terminal. */
    private front: vscode.Terminal | undefined;
    private provider!: TmuxTerminalProvider;
    private readonly state = fakeState();
    /** Closed for now: {@link handOverTo}. */
    away = false;
    /** Each provider's own connection: a reload cuts the one before off. */
    private life = 0;

    constructor(private readonly world: World, readonly id: string) {
        this.start();
    }

    private start(): void {
        const { world } = this;
        this.away = false;
        const life = ++this.life;
        const cutOff = async (): Promise<void> => { if (life !== this.life) { await new Promise(() => undefined); } };
        const trip = (): Promise<void> => wait(20 + world.chance() * 180);
        this.provider = new TmuxTerminalProvider({
            ctx: { hostKey: HOST, workspaceKey: WS, cwd: WS },
            clientId: this.id,
            state: this.state,
            log: { info: message => this.log(message), trace: message => this.log(` ${message}`) },
            listTerminals: () => life === this.life ? [...this.tabs, ...this.draggedAway].map(({ terminal }) => terminal) : [],
            activeTab: { current: () => this.front, focus: () => this.focusFront() },
            openTerminal: options => {
                if (life === this.life) {
                    this.mustBeWanted(options);
                    this.open(options);
                }
            },
            exec: async command => {
                const link = this.link;
                await trip();
                await cutOff();
                if (link === 'refuse') {
                    throw new Error('(SSH) Channel open failure');
                }
                const answer = link === 'hang' && world.chance() < 0.5 ? undefined : await world.remote.exec(command);
                if (link === 'hang') {
                    await wait(8000);
                    throw new DeadlineError('tmux command', 8000);
                }
                await trip();
                await cutOff();
                const claimed = world.remote.sessions.get(claimTarget(command) ?? '');
                if (claimed && answer?.code === 0) {
                    world.asked.add(claimed);
                }
                return answer!;
            },
        });
        void this.provider.initialize().catch(() => undefined);
    }

    private log(event: string): void {
        this.world.log(`${this.id.slice(0, 2)} ${event}`);
    }

    troubled(): void {
        this.troubledAt = Date.now();
    }

    wasTroubledSince(time: number): boolean {
        return this.link !== 'ok' || this.troubledAt >= time;
    }

    /** No tab may come up for a session this window's claim created after it had given up on it. */
    private mustBeWanted({ shellArgs }: vscode.TerminalOptions): void {
        const { world } = this;
        const session = world.remote.sessions.get(shellArgs![shellArgs!.indexOf('-s') + 1]);
        if (session?.owner === this.id && session.lastAttached === undefined && session.clients.length === 0 && !world.asked.has(session)) {
            world.fail('opened a tab for a terminal nobody asked for');
        }
    }

    /** VS Code opens a terminal: a new process for `options`, or `running`, one it kept. */
    private open(options: vscode.TerminalOptions, running?: Client): void {
        const { world } = this;
        const life = this.life;
        const client = running ?? world.client(this.id);
        const args = options.shellArgs as string[] | undefined;
        let started!: (pid: number) => void;
        const terminal = {
            creationOptions: options, exitStatus: undefined,
            show: () => { setTimeout(() => { this.front = this.tabs.includes(tab) ? terminal : this.front; }, world.chance() < 0.9 ? 20 : 1500); },
            processId: new Promise<number>(resolve => { started = resolve; }),
            dispose: () => { setTimeout(() => this.userCloses(tab, false), 5); },
        } as unknown as vscode.Terminal;
        const tab: Tab = { terminal, client, window: this };
        client.tab = tab;
        client.shownAt = Date.now();
        this.tabs.push(tab);
        setTimeout(() => {
            if (life === this.life && this.tabs.includes(tab)) {
                this.provider.handleTerminalOpened(terminal);
            }
        }, 5);
        setTimeout(() => {
            started(client.pid);
            void world.remote.running().then(() => {
                if (!running && args && client.tab === tab) {
                    world.attach(client, args, this.id);
                }
            });
        }, 100 + world.chance() * 400);
    }

    /** What `workbench.action.terminal.focus` does when the active terminal is not there any more. */
    private async focusFront(): Promise<void> {
        await wait(20);
        if (this.tabs.some(({ terminal }) => terminal === this.front)) {
            return;
        }
        if (this.world.chance() < 0.5) {
            throw new Error('Terminal with ID 7 does not exist (has it already been disposed?)');
        }
        this.front = this.tabs[0]?.terminal;
    }

    /** To a window that opens a terminal of its own instead. The process is kept, in no tab. */
    private dragAway(tab: Tab): void {
        this.tabs = this.tabs.filter(other => other !== tab);
        this.draggedAway.push(tab);
        tab.client.tab = undefined;
        if (this.front === tab.terminal && this.world.chance() < 0.5) {
            this.front = this.tabs[0]?.terminal;
        }
    }

    async goTo(session: string): Promise<void> {
        const life = this.life;
        const result = await this.provider.goTo(session);
        this.log(`went to ${session}: ${result}`);
        if (result === 'shown' && life === this.life && !this.tabs.some(({ terminal, client }) =>
            client.session === session || (terminal.creationOptions as vscode.TerminalOptions).shellArgs?.includes(session))) {
            this.world.fail(`${session}: said to be shown, and has no tab`);
        }
    }

    closed(tab: Tab, reason: number): void {
        if (!this.tabs.includes(tab)) {
            return;
        }
        this.tabs = this.tabs.filter(other => other !== tab);
        tab.client.tab = undefined;
        Object.assign(tab.terminal, { exitStatus: { code: 0, reason } });
        this.provider.handleTerminalClosed(tab.terminal);
    }

    /** The tab closes and VS Code ends its process a moment later. */
    private userCloses(tab: Tab, byUser: boolean): void {
        const { world } = this;
        if (!this.tabs.includes(tab)) {
            return;
        }
        const session = world.clients.has(tab.client) ? world.remote.sessions.get(tab.client.session!) : undefined;
        if (byUser && session) {
            world.closed.add(session);
        }
        setTimeout(() => world.detach(tab.client), world.chance() < 0.8 ? 250 : 5000);
        this.closed(tab, USER_CLOSE);
    }

    private async newTerminal(why: string): Promise<void> {
        const { world } = this;
        const life = this.life;
        const options = optionsOf(await this.provider.provideTerminalProfile());
        if (life === this.life) {
            const name = options.shellArgs?.[options.shellArgs.indexOf('-s') + 1];
            this.log(`${why} -> ${name ?? 'plain shell'}`);
            const session = world.remote.sessions.get(name ?? '');
            if (session) {
                world.asked.add(session);
            }
            this.open(options.shellArgs ? options as vscode.TerminalOptions : { shellPath: '/bin/bash' });
        }
    }

    /** The window goes away and comes back; VS Code revives its terminals in one of three ways. */
    private reload(): void {
        const { world } = this;
        const before = this.tabs;
        this.tabs = [];
        this.draggedAway = [];
        this.front = undefined;
        before.forEach(({ client }) => { client.tab = undefined; });
        this.start();
        const life = this.life;
        const way = world.chance();
        const at = 200 + world.chance() * 5000;
        before.filter(({ client }) => world.clients.has(client)).forEach(({ terminal, client }, i) => setTimeout(() => {
            if (life !== this.life) {
                return;
            }
            if (way < 0.4) {
                void this.newTerminal('VS Code revives');
            } else if (world.clients.has(client) && client.tab === undefined) {
                this.open(way < 0.7 ? terminal.creationOptions : {}, client);
            }
        }, at + i * 100));
    }

    /**
     * This window closes, and `other`, on the same remote, is given its terminals: VS Code's server
     * keeps the processes and hands them over, without the arguments they were started with. The
     * window is back some time later, or so soon that it takes its terminals back while the other
     * is only just making them its own.
     */
    handOverTo(other: Window): void {
        const { world } = this;
        this.log(`HANDS OVER ${this.tabs.map(({ client }) => client.session).join(' ')}`);
        const clients = this.tabs.map(({ client }) => client).filter(client => world.clients.has(client));
        this.tabs = [];
        this.draggedAway = [];
        this.front = undefined;
        clients.forEach(client => { client.tab = undefined; });
        const life = ++this.life;
        this.away = true;
        clients.forEach(client => other.open({}, client));
        const atOnce = world.chance() < 0.4;
        setTimeout(() => {
            if (life === this.life) {
                this.log('IS BACK');
                this.start();
                if (atOnce) {
                    clients.forEach(() => void this.newTerminal('VS Code revives'));
                }
            }
        }, world.chance() * (atOnce ? 800 : 20_000));
    }

    reconnect(): void {
        void this.provider.initialize({ awaitRevive: false }).catch(() => undefined);
    }

    /** One random thing happens. */
    act(): void {
        const { world } = this;
        const roll = world.chance();
        const attached = this.tabs.filter(({ client }) => world.clients.has(client));
        const tab = attached[Math.floor(world.chance() * attached.length)];
        if (roll < 0.32) {
            this.log('NEW TERMINAL');
            void this.newTerminal('new terminal');
        } else if (roll < 0.52 && tab) {
            this.log(`CLOSE ${tab.client.session}`);
            this.userCloses(tab, true);
        } else if (roll < 0.57 && tab) {
            this.log(`MOVE AWAY ${tab.client.session}`);
            tab.client.elsewhere = true;
            this.closed(tab, USER_CLOSE);
        } else if (roll < 0.60 && tab) {
            this.log(`EXIT ${tab.client.session}`);
            world.remote.sessions.delete(tab.client.session!);
            [...world.clients].filter(({ session }) => session === tab.client.session).forEach(client => world.end(client));
        } else if (roll < 0.63 && tab) {
            this.log(`CLIENT DIES ${tab.client.session}`);
            world.end(tab.client);
        } else if (roll < 0.74) {
            this.log('RELOAD');
            this.reload();
        } else if (roll < 0.78) {
            this.log('LAYER REPLACED');
            this.provider.dispose();
            this.start();
        } else if (roll < 0.92 && world.linksFail) {
            this.link = world.chance() < 0.5 ? 'refuse' : 'hang';
            this.log(`LINK ${this.link}`);
            const reconnects = world.chance() < 0.5;
            setTimeout(() => {
                this.link = 'ok';
                this.troubled();
                this.log('LINK ok');
                if (reconnects) {
                    this.reconnect();
                }
            }, 300 + world.chance() * 15_000);
        } else if (roll < 0.95 && tab) {
            const session = tab.client.session!;
            this.log(`DRAG AWAY ${session}`);
            this.dragAway(tab);
            if (world.chance() < 0.7) {
                setTimeout(() => void this.goTo(session), world.chance() * 6000);
            }
        } else if (roll < 0.98) {
            const sessions = [...this.tabs, ...this.draggedAway].map(({ client }) => client.session);
            const session = sessions[Math.floor(world.chance() * sessions.length)];
            if (session !== undefined) {
                this.log(`GO TO ${session}`);
                void this.goTo(session);
            }
        } else {
            world.typed();
        }
    }
}

/** Play one story to its end and return it. */
async function play(seed: number, machines: readonly string[], linksFail: boolean): Promise<World> {
    const chance = random(seed);
    const world = new World(chance, linksFail);
    const windows: Window[] = [];
    for (const id of machines) {
        windows.push(new Window(world, id));
        await wait(chance() * 3000);
    }
    for (let steps = 6 + Math.floor(chance() * 10); steps > 0; steps--) {
        const window = windows[Math.floor(chance() * windows.length)];
        const other = windows.find(candidate => candidate !== window);
        if (linksFail && chance() < 0.05) {
            await world.remote.running();
            world.hang(windows);
        } else if (other && !window.away && !other.away && chance() < 0.08) {
            window.handOverTo(other);
        } else if (!window.away) {
            window.act();
        }
        await wait(chance() * (chance() < 0.5 ? 800 : 9000));
    }
    await wait(150_000); // every link is back and every retry over
    for (const window of windows) {
        window.reconnect();
        await wait(30_000);
    }
    for (const [name, session] of world.remote.sessions) {
        const clientsNow = (): Client[] => [...world.clients].filter(client => client.session === name);
        const isShown = (): boolean => clientsNow().some(({ tab, elsewhere }) => tab !== undefined || elsewhere);
        if (!isShown() && clientsNow().length > 0) {
            // The tab was dragged away, and nobody has picked it yet.
            await windows.find(({ draggedAway }) => draggedAway.some(({ client }) => client.session === name))?.goTo(name);
            await wait(5000);
        }
        const clients = clientsNow();
        if (clients.length === 0 && world.closed.has(session)) {
            world.fail(`${name}: closed by the user, running unseen`);
        } else if (!isShown()) {
            world.fail(`${name}: running, with no tab in any window`);
        } else if (windows.some(window => clients.filter(({ tab }) => tab?.window === window).length > 1)) {
            world.fail(`${name}: in two tabs of one window`);
        }
    }
    return world;
}

describe('random interleavings', () => {
    // More seeds, or one: FUZZ_SEEDS=1-5000 npx vitest run --project unit test/tmux/terminalProvider.fuzz
    const [first, last = first] = (process.env.FUZZ_SEEDS ?? '1-60').split('-').map(Number);

    it.each([
        ['one machine, on a link that fails', [PC], true],
        ['two machines, on links that fail', [PC, LAPTOP], true],
        ['two machines, on good links', [PC, LAPTOP], false],
    ])('%s: no session is lost, taken, or left running unseen', async (_what, machines, linksFail) => {
        const failures: string[] = [];
        for (let seed = first; seed <= last; seed++) {
            const world = await play(seed, machines, linksFail);
            if (world.broken.size > 0) {
                failures.push(`seed ${seed}: ${[...world.broken].join('; ')}`);
                if (first === last) {
                    failures.push(...world.events);
                }
            }
        }

        expect(failures).toEqual([]);
    }, 600_000);
});
