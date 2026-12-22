import * as net from 'net';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A minimal stand-in for ssh2's `Client` — an EventEmitter whose `connect`/`end`
// are no-op spies instead of real network I/O, so these tests can drive the
// 'ready'/'error'/'close' lifecycle explicitly and assert how many *real*
// connection attempts (`new Client()`) `SSHConnection` made. Defined inside
// `vi.hoisted` so both the `vi.mock('ssh2', ...)` factory (which vitest hoists
// above this file's imports) and the test bodies below can share `fakeClients`.
const { fakeClients, Client } = vi.hoisted(() => {
    class MiniEmitter {
        private listeners: Record<string, Array<(...args: unknown[]) => void>> = {};

        on(event: string, cb: (...args: unknown[]) => void): this {
            if (!this.listeners[event]) {
                this.listeners[event] = [];
            }
            this.listeners[event].push(cb);
            return this;
        }

        emit(event: string, ...args: unknown[]): void {
            for (const cb of this.listeners[event] ?? []) {
                cb(...args);
            }
        }
    }

    // A fake `exec()` channel: just enough of ssh2's `ClientChannel` for
    // `SSHConnection.exec`/`execPartial` to attach `'close'`/`'data'` handlers
    // (on the stream and its `.stderr`) and for a test to drive them.
    class FakeExecStream extends MiniEmitter {
        stderr = new MiniEmitter();
    }

    class FakeClient extends MiniEmitter {
        connectCalls = 0;
        execCalls: string[] = [];
        execStreams: FakeExecStream[] = [];

        connect(): this {
            this.connectCalls++;
            return this;
        }

        end(): void {
            // Real ssh2 tears the socket down and later emits 'close' itself;
            // tests drive 'error'/'close' explicitly to control timing.
        }

        destroy(): this {
            return this;
        }

        exec(cmd: string, optionsOrCallback: unknown, maybeCallback?: unknown): this {
            const callback = (typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback) as
                (err: Error | undefined, stream: FakeExecStream) => void;
            this.execCalls.push(cmd);
            const stream = new FakeExecStream();
            this.execStreams.push(stream);
            callback(undefined, stream);
            return this;
        }

        forwardOutCalls = 0;

        // Models a half-dead link: the channel-open request is sent and never
        // answered, so the tunnel's accepted socket is left waiting forever.
        forwardOut(...args: unknown[]): this {
            this.forwardOutCalls++;
            this.channelOpenError?.(args[args.length - 1] as (err?: Error) => void);
            return this;
        }

        // Set to make the next channel-open requests fail with an error.
        channelOpenError: ((callback: (err?: Error) => void) => void) | undefined;

        openssh_forwardOutStreamLocal(_path: string, callback: (err?: Error) => void): this {
            this.channelOpenError?.(callback);
            return this;
        }
    }

    const fakeClients: FakeClient[] = [];

    class Client extends FakeClient {
        constructor() {
            super();
            fakeClients.push(this);
        }
    }

    return { fakeClients, Client };
});

vi.mock('ssh2', () => ({ Client }));

const { default: SSHConnection } = await import('../../src/ssh/sshConnection');

beforeEach(() => {
    fakeClients.length = 0;
});

// `connect()` incremented `__retries` on *every* call, including calls that
// just returned the already-pending/settled `__$connectPromise` — e.g. every
// `shell()`/`exec()`/tunnel handler calls `this.connect()` whenever it needs
// the connection. That inflated the counter with zero real connection
// attempts, so the auto-reconnect gate in the 'close' handler
// (`__retries <= reconnectTries`) could already be exhausted the first time a
// connection actually failed. See `src/ssh/sshConnection.ts` `connect()`.
describe('connect(): retry counting reflects real connection attempts only', () => {
    it('does not inflate the retry count on calls that just return the pending connect promise', async () => {
        const conn = new SSHConnection({ host: 'h', username: 'u', reconnect: true, reconnectTries: 2, reconnectDelay: 1 });

        const first = conn.connect();
        // Extra calls while the first attempt is still pending — harmless
        // re-entrant calls, not additional connection attempts.
        conn.connect();
        conn.connect();

        expect(fakeClients).toHaveLength(1);

        // The one real attempt fails.
        const err = Object.assign(new Error('boom'), { level: 'unknown' });
        fakeClients[0].emit('error', err);
        fakeClients[0].emit('close');

        // reconnectTries is 2: a single real attempt must still leave room for a
        // retry — if the counter were inflated by the two re-entrant calls above,
        // the gate would already read 3 > 2 and give up without retrying.
        await vi.waitFor(() => expect(fakeClients).toHaveLength(2), { timeout: 1000 });

        fakeClients[1].emit('ready');
        await expect(first).resolves.toBe(conn);
    });

    it('still counts each real failed attempt so reconnectTries is eventually honoured', async () => {
        const conn = new SSHConnection({ host: 'h', username: 'u', reconnect: true, reconnectTries: 1, reconnectDelay: 1 });

        const first = conn.connect();
        const err = Object.assign(new Error('boom'), { level: 'unknown' });

        fakeClients[0].emit('error', err);
        fakeClients[0].emit('close');
        await vi.waitFor(() => expect(fakeClients).toHaveLength(2), { timeout: 1000 });

        // Second real attempt also fails — reconnectTries (1) is now exhausted.
        fakeClients[1].emit('error', err);
        fakeClients[1].emit('close');

        await expect(first).rejects.toBe(err);
        expect(fakeClients).toHaveLength(2);
    });
});

// `close()` ended the underlying client but never reset `__$connectPromise` /
// `sshConnection`, so a later `connect()` saw the stale cached (already
// resolved, already-ended) promise and returned it instead of actually
// reconnecting. See `src/ssh/sshConnection.ts` `close()`.
describe('close(): resets connect state so a later connect() reconnects for real', () => {
    it('creates a fresh underlying client on connect() after close()', async () => {
        const conn = new SSHConnection({ host: 'h', username: 'u' });

        const first = conn.connect();
        fakeClients[0].emit('ready');
        await first;

        await conn.close();

        const second = conn.connect();
        expect(fakeClients).toHaveLength(2); // a real new attempt, not the stale closed one

        fakeClients[1].emit('ready');
        await expect(second).resolves.toBe(conn);
    });
});

// `exec`/`execPartial` joined `params` into the command line with a bare
// space (`cmd += ' ' + params.join(' ')`) — a param containing `;`, `$( )`,
// backticks, or a space was not a single argument on the remote, it was
// additional shell syntax. E.g. `exec('echo', ['a; rm -rf /'])` ran `rm -rf /`
// as a second command instead of printing the literal string. Every param
// must be quoted (`escapeShellArg`, shared with `src/tmux/tmuxSession.ts` via
// `src/common/shellQuote.ts`) so it lands as exactly one remote token.
describe('exec()/execPartial(): shell-quote params so each lands as one remote token', () => {
    async function connectedFakeClient() {
        const conn = new SSHConnection({ host: 'h', username: 'u' });
        const connectPromise = conn.connect();
        fakeClients[0].emit('ready');
        await connectPromise;
        return { conn, client: fakeClients[0] };
    }

    it('quotes each exec() param individually', async () => {
        const { conn, client } = await connectedFakeClient();

        const result = conn.exec('echo', ['a; rm -rf /', '$(id)', '`id`', 'a b', 'a\'b']);
        await vi.waitFor(() => expect(client.execStreams).toHaveLength(1));
        client.execStreams[0].emit('close');
        await result;

        expect(client.execCalls).toEqual([
            `echo 'a; rm -rf /' '$(id)' '\`id\`' 'a b' 'a'\\''b'`
        ]);
    });

    it('quotes each execPartial() param individually', async () => {
        const { conn, client } = await connectedFakeClient();

        const result = conn.execPartial('echo', () => true, ['a; rm -rf /', '$(id)']);
        await vi.waitFor(() => expect(client.execStreams).toHaveLength(1));
        client.execStreams[0].emit('close');
        await result;

        expect(client.execCalls).toEqual([`echo 'a; rm -rf /' '$(id)'`]);
    });

    // `execPartial` resolves as soon as `tester` matches, but the remote channel stays open
    // — `serverSetup` uses it to wait for "Extension host agent listening on …" from a
    // script that goes on running afterwards. Every later chunk was still being appended to
    // `stdout` and re-fed to `tester`, so the buffer grew without bound for the channel's
    // whole life and the tester's regex was re-run over an ever-longer string (quadratic).
    // Once the answer is known there is nothing left to test and nothing left to keep.
    it('stops buffering and stops re-testing after the tester has matched', async () => {
        const { conn, client } = await connectedFakeClient();

        let testerCalls = 0;
        const result = conn.execPartial('run', (stdout) => {
            testerCalls++;
            return stdout.includes('READY');
        });
        await vi.waitFor(() => expect(client.execStreams).toHaveLength(1));
        const stream = client.execStreams[0];

        stream.emit('data', Buffer.from('READY'));
        const settled = await result;
        expect(settled.stdout).toBe('READY');

        const callsAtMatch = testerCalls;
        // The script keeps talking long after we stopped caring.
        stream.emit('data', Buffer.from('x'.repeat(1024)));
        stream.stderr.emit('data', Buffer.from('y'.repeat(1024)));

        expect(testerCalls).toBe(callsAtMatch);
        // And the value already handed to the caller is not mutated behind their back.
        expect(settled.stdout).toBe('READY');
    });

    it('leaves a command with no params untouched', async () => {
        const { conn, client } = await connectedFakeClient();

        const result = conn.exec('uname -s');
        await vi.waitFor(() => expect(client.execStreams).toHaveLength(1));
        client.execStreams[0].emit('close');
        await result;

        expect(client.execCalls).toEqual(['uname -s']);
    });
});

// sshd's `MaxSessions` refuses a command when as many are running already. The rig runs the
// whole extension against such servers (limitedServer.itest.ts); this is what the connection
// itself promises on top of the queue (channelQueue.test.ts).
describe('exec()/execPartial() on a server that limits commands', () => {
    const refused = Object.assign(new Error('(SSH) Channel open failure: open failed'), { reason: 2 });

    /** Connected; while `full.now`, the server refuses every channel. */
    async function limited() {
        const { conn, client } = await connectedConnection();
        const full = { now: true };
        const exec = client.exec.bind(client);
        const asked = vi.fn<(cmd: string, options: unknown) => void>();
        client.exec = (cmd: string, options: unknown, callback: unknown) => {
            asked(cmd, options);
            if (full.now) {
                (callback as (err: Error) => void)(refused);
                return client;
            }
            return exec(cmd, options, callback);
        };
        return { conn, client, full, asked };
    }

    it.each(['exec', 'execPartial'] as const)('%s() waits for a channel, then runs once', async method => {
        const { conn, client, full, asked } = await limited();
        const result = method === 'exec' ? conn.exec('uname') : conn.execPartial('uname', () => false);
        await vi.waitFor(() => expect(asked.mock.calls.length).toBeGreaterThan(1));
        expect(client.execCalls).toEqual([]);

        full.now = false;
        await vi.waitFor(() => expect(client.execStreams).toHaveLength(1));
        client.execStreams[0].emit('data', Buffer.from('Linux'));
        client.execStreams[0].emit('close');

        expect((await result).stdout).toBe('Linux');
        expect(client.execCalls).toEqual(['uname']);
    });

    it('a command withdrawn while it waits rejects at once and is not sent', async () => {
        const { conn, client, full, asked } = await limited();
        const over = new AbortController();
        const result = conn.exec('kill', undefined, { signal: over.signal });
        await vi.waitFor(() => expect(asked).toHaveBeenCalled());

        over.abort();
        await expect(result).rejects.toThrow('withdrawn');
        full.now = false;
        const next = conn.exec('next');
        await vi.waitFor(() => expect(client.execStreams).toHaveLength(1));
        client.execStreams[0].emit('close');
        await next;

        expect(client.execCalls).toEqual(['next']);
    });

    it.each([
        ['close()', (conn: InstanceType<typeof SSHConnection>) => void conn.close()],
        ['the link dropping', (_conn: unknown, client: typeof fakeClients[number]) => client.emit('close')],
    ])('%s ends the wait, and nothing is sent any more', async (_what, end) => {
        const { conn, client, full, asked } = await limited();
        const result = conn.exec('kill');
        await vi.waitFor(() => expect(asked).toHaveBeenCalled());

        end(conn, client);
        await expect(result).rejects.toThrow('SSH connection is closed');
        full.now = false;
        asked.mockClear();
        await new Promise(resolve => setTimeout(resolve, 60)); // longer than the first retry

        expect(asked).not.toHaveBeenCalled();
    });

    it('ssh2 gets its own options, without ours', async () => {
        const { conn, asked } = await limited();
        void conn.exec('x', undefined, { env: { A: 'b' }, signal: new AbortController().signal, stopWith: 'stop' }).catch(() => undefined);
        await vi.waitFor(() => expect(asked).toHaveBeenCalledWith('x', { env: { A: 'b' } }));
        await conn.close();
    });
});

async function connectedConnection() {
    const conn = new SSHConnection({ host: 'h', username: 'u' });
    const connectPromise = conn.connect();
    fakeClients[0].emit('ready');
    await connectPromise;
    return { conn, client: fakeClients[0] };
}

// `.listen(port)` with no host binds every interface (`::`/`0.0.0.0`). The SOCKS
// tunnel is an unauthenticated relay into the remote's network, so anyone on the
// client's LAN could use it. Both tunnel kinds must bind loopback only.
describe('addTunnel(): listeners bind loopback only', () => {
    it('binds a port-forward tunnel to 127.0.0.1', async () => {
        const { conn } = await connectedConnection();

        const tunnel = await conn.addTunnel({ name: 't', remoteAddr: '127.0.0.1', remotePort: 1234, localPort: 0 });
        try {
            expect((tunnel.server.address() as net.AddressInfo).address).toBe('127.0.0.1');
        } finally {
            tunnel.server.close();
        }
    });

    it('binds the SOCKS tunnel to 127.0.0.1', async () => {
        const { conn } = await connectedConnection();

        const tunnel = await conn.addTunnel({ name: 's', socks: true, localPort: 0 });
        try {
            expect((tunnel.server.address() as net.AddressInfo).address).toBe('127.0.0.1');
        } finally {
            tunnel.server.close();
        }
    });
});

// `close()` awaited `server.close(cb)`, which only calls back once every accepted
// socket has ended. On a dead link the socket waiting on `forwardOut` never ends,
// so `close()` never settled and the ssh2 client was never ended.
describe('close(): settles on a dead link', () => {
    it('settles and drops the tunnel socket when forwardOut never answers', async () => {
        const { conn, client } = await connectedConnection();
        const tunnel = await conn.addTunnel({ name: 't', remoteAddr: '127.0.0.1', remotePort: 1234, localPort: 0 });

        const socket = net.connect(tunnel.localPort!, '127.0.0.1');
        const socketClosed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
        socket.on('error', () => { /* reset by the destroy is expected */ });
        await vi.waitFor(() => expect(client.forwardOutCalls).toBe(1));

        const end = vi.spyOn(client, 'end');
        await conn.close();

        expect(end).toHaveBeenCalled();
        await socketClosed;
    }, 5000);
});

describe('connect(): never rejects with null', () => {
    it('rejects with an Error when the link closes before ready without an error event', async () => {
        const conn = new SSHConnection({ host: 'h', username: 'u' });
        const connecting = conn.connect();

        fakeClients[0].emit('close');

        await expect(connecting).rejects.toBeInstanceOf(Error);
    });
});

describe('exec(): a channel error rejects instead of hanging', () => {
    it('rejects with the stream error', async () => {
        const { conn, client } = await connectedConnection();

        const result = conn.exec('true');
        await vi.waitFor(() => expect(client.execStreams).toHaveLength(1));
        const err = new Error('channel broke');
        client.execStreams[0].emit('error', err);

        await expect(result).rejects.toBe(err);
    });
});

describe('execPartial(): a channel error rejects instead of hanging', () => {
    it('rejects with the stream error', async () => {
        const { conn, client } = await connectedConnection();

        const result = conn.execPartial('true', () => false);
        await vi.waitFor(() => expect(client.execStreams).toHaveLength(1));
        const err = new Error('channel broke');
        client.execStreams[0].emit('error', err);

        await expect(result).rejects.toBe(err);
    });
});

// A failed channel open left the accepted local socket open (nothing owned it), so the
// local client hung until it timed out and the socket leaked.
describe('addTunnel(): a failed channel open destroys the accepted socket', () => {
    async function openAndExpectDropped(tunnelConfig: { remotePort?: number; remoteSocketPath?: string }) {
        const { conn, client } = await connectedConnection();
        client.channelOpenError = (callback) => callback(new Error('open failed'));
        const tunnel = await conn.addTunnel({ name: 't', remoteAddr: '127.0.0.1', localPort: 0, ...tunnelConfig });
        try {
            const socket = net.connect(tunnel.localPort!, '127.0.0.1');
            socket.on('error', () => { /* reset by the destroy is expected */ });
            await new Promise<void>((resolve) => socket.on('close', () => resolve()));
        } finally {
            tunnel.server.close();
        }
    }

    it('on forwardOut error', async () => {
        await openAndExpectDropped({ remotePort: 1234 });
    }, 5000);

    it('on openssh_forwardOutStreamLocal error', async () => {
        await openAndExpectDropped({ remoteSocketPath: '/tmp/x.sock' });
    }, 5000);
});

// A failed connect stayed cached in `__$connectPromise`, so every later `connect()` on the
// same instance returned that rejection without trying again — which made retrying a
// transient first-connect failure (`common/connectRetry.ts`, wired in the resolver)
// impossible without rebuilding the whole connection config.
describe('connect(): a failed connect is not cached', () => {
    it('makes a real new attempt on the next connect()', async () => {
        const conn = new SSHConnection({ host: 'h', username: 'u' });
        const first = conn.connect();
        fakeClients[0].emit('error', Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }));
        fakeClients[0].emit('close');
        await expect(first).rejects.toThrow('ETIMEDOUT');

        const second = conn.connect();
        expect(fakeClients).toHaveLength(2);
        fakeClients[1].emit('ready');
        await expect(second).resolves.toBe(conn);
    });
});

// close() lets go of a client before that client has reported 'close'. When it did report it,
// by then under a newer connect(), it dropped the newer client's promise: the next exec()
// dialled a third time while the second connection was up, with nobody left to close it.
describe('a replaced client has no say over the one that replaced it', () => {
    it('ignores its late error and close', async () => {
        const conn = new SSHConnection({ host: 'h', username: 'u' });
        const first = conn.connect();
        fakeClients[0].emit('ready');
        await first;
        await conn.close();
        const second = conn.connect();
        fakeClients[1].emit('ready');
        await second;

        fakeClients[0].emit('error', new Error('late'));
        fakeClients[0].emit('close');
        const result = conn.exec('true');
        await vi.waitFor(() => expect(fakeClients[1].execStreams).toHaveLength(1));
        fakeClients[1].execStreams[0].emit('close');
        await result;

        expect(fakeClients).toHaveLength(2);
    });

    it('does not fail the newer connect with its own error', async () => {
        const conn = new SSHConnection({ host: 'h', username: 'u' });
        const first = conn.connect().catch((err: unknown) => err);
        await conn.close();
        expect(await first).toMatchObject({ message: 'SSH connection closed before it was ready' });
        const second = conn.connect();

        fakeClients[0].emit('error', new Error('late'));
        fakeClients[1].emit('close');

        await expect(second).rejects.toThrow('SSH connection closed before it was ready');
    });
});
