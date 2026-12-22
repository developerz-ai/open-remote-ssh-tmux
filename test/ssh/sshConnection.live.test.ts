import { once } from 'events';
import * as net from 'net';
import { PassThrough } from 'stream';
import type { ServerChannel } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SSHConnection from '../../src/ssh/sshConnection';
import { silentServer, TestSSHServer } from './support/sshServer';

// SSHConnection over the real ssh2, against a server in this process. The FakeClient suite
// (sshConnection.test.ts) scripts ssh2's events; this one is for what only a real transport
// shows: which sockets and channels are left behind, and what never settles.

let cleanups: Array<() => unknown> = [];

afterEach(async () => {
    vi.useRealTimers();
    for (const cleanup of cleanups.reverse()) {
        await cleanup();
    }
    cleanups = [];
});

function connection(config: ConstructorParameters<typeof SSHConnection>[0]): SSHConnection {
    const conn = new SSHConnection(config);
    cleanups.push(() => conn.close());
    return conn;
}

describe('connect() over a stream that is already gone', () => {
    // ssh2 waits for the sock's 'close', which a destroyed stream has already emitted — not
    // even its readyTimeout settled the connect, so the window hung on "Setting up SSH Host".
    it('rejects instead of hanging', async () => {
        const sock = new PassThrough();
        sock.destroy();
        await once(sock, 'close');

        const conn = connection({ sock, username: 'u', readyTimeout: 1000 });
        await expect(conn.connect()).rejects.toThrow(/already closed/);

        // Not for good: with another stream it connects.
        const server = new TestSSHServer();
        cleanups.push(() => server.close());
        const fresh = net.connect(await server.listen(), '127.0.0.1');
        await expect(conn.connect({ sock: fresh })).resolves.toBe(conn);
    });

    it('rejects when the stream has ended without being destroyed', async () => {
        const sock = new PassThrough({ autoDestroy: false });
        sock.end();
        sock.resume();
        await once(sock, 'end');

        await expect(connection({ sock, username: 'u', readyTimeout: 1000 }).connect()).rejects.toThrow(/already closed/);
    });
});

describe('the ready deadline', () => {
    let host: Awaited<ReturnType<typeof silentServer>>;

    beforeEach(async () => {
        host = await silentServer();
        cleanups.push(() => host.close());
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    async function connecting(): Promise<{ conn: SSHConnection; outcome: Promise<unknown>; settled: () => boolean }> {
        const conn = connection({ host: '127.0.0.1', port: host.port, username: 'u', readyTimeout: 60_000 });
        let settled = false;
        const outcome = conn.connect().then(() => 'connected', (err: unknown) => err).finally(() => { settled = true; });
        await vi.waitFor(() => expect(host.sockets).toHaveLength(1));
        return { conn, outcome, settled: () => settled };
    }

    it('fails a silent server as a transient timeout, so a first connect is retried', async () => {
        const { outcome } = await connecting();

        await vi.advanceTimersByTimeAsync(60_000);

        expect(await outcome).toMatchObject({ message: 'Timed out while waiting for handshake', level: 'client-timeout' });
        await vi.waitFor(() => expect(host.sockets[0].destroyed || host.sockets[0].readableEnded).toBe(true));
    });

    // A password, a one-time code or a host-key fingerprint takes as long as it takes: with
    // ssh2's own readyTimeout the connection died under a prompt left open for a minute.
    it('does not run while a prompt is open, and starts afresh when it closes', async () => {
        const { conn, outcome, settled } = await connecting();
        await vi.advanceTimersByTimeAsync(59_000);

        let answer!: (value: string) => void;
        const prompted = conn.whilePrompting(() => new Promise<string>((resolve) => { answer = resolve; }));
        await vi.advanceTimersByTimeAsync(600_000);
        expect(settled()).toBe(false);

        answer('secret');
        await expect(prompted).resolves.toBe('secret');
        await vi.advanceTimersByTimeAsync(59_000);
        expect(settled()).toBe(false);

        await vi.advanceTimersByTimeAsync(1000);
        expect(await outcome).toMatchObject({ level: 'client-timeout' });
    });

    it('runs again after a prompt that failed', async () => {
        const { conn, outcome } = await connecting();

        await expect(conn.whilePrompting(() => Promise.reject(new Error('dismissed')))).rejects.toThrow('dismissed');
        await vi.advanceTimersByTimeAsync(60_000);

        expect(await outcome).toMatchObject({ level: 'client-timeout' });
    });

    it('waits for the last of two overlapping prompts', async () => {
        const { conn, settled } = await connecting();
        let closeFirst!: () => void;
        const first = conn.whilePrompting(() => new Promise<void>((resolve) => { closeFirst = resolve; }));
        void conn.whilePrompting(() => new Promise<void>(() => { /* stays open */ }));

        closeFirst();
        await first;
        await vi.advanceTimersByTimeAsync(600_000);

        expect(settled()).toBe(false);
    });
});

describe('close() while still connecting', () => {
    // `end()` waits for the peer to hang up. One that never does kept the socket and the
    // pending connect() until the ready deadline, a minute after the attempt was given up.
    it('drops the socket and settles the pending connect at once', async () => {
        const host = await silentServer();
        cleanups.push(() => host.close());
        const conn = new SSHConnection({ host: '127.0.0.1', port: host.port, username: 'u', readyTimeout: 60_000 });
        const rejected = expect(conn.connect()).rejects.toThrow('closed before it was ready');
        await vi.waitFor(() => expect(host.sockets).toHaveLength(1));

        await conn.close();

        await rejected;
        // Gone, not half-closed: the host is told so as soon as it writes.
        await vi.waitFor(() => {
            host.sockets[0].write('SSH-2.0-late\r\n');
            expect(host.sockets[0].destroyed).toBe(true);
        });
    });
});

describe('with a live server', () => {
    let server: TestSSHServer;
    let conn: SSHConnection;

    beforeEach(async () => {
        server = new TestSSHServer();
        const port = await server.listen();
        cleanups.push(() => server.close());
        conn = connection({ host: '127.0.0.1', port, username: 'u', readyTimeout: 10_000 });
        await conn.connect();
    });

    it('exec() after close() rejects and never dials again', async () => {
        await conn.close();

        await expect(conn.exec('true')).rejects.toThrow('SSH connection is closed');
        await expect(conn.addTunnel({ remoteAddr: '127.0.0.1', remotePort: 1 })).rejects.toThrow('SSH connection is closed');
        expect(server.clients).toHaveLength(1);
    });

    // The auth handler has used its keys up by now, so a silent re-dial asked for a password.
    it('exec() after the link dropped rejects and never dials again', async () => {
        const dropped = new Promise<void>((resolve) => conn.once('ssh:disconnect', () => resolve()));
        server.clients[0].end();
        await dropped;

        await expect(conn.exec('true')).rejects.toThrow('SSH connection is closed');
        expect(server.clients).toHaveLength(1);
    });

    it('decodes output whose UTF-8 characters are split across packets', async () => {
        const bytes = Buffer.from('caf\u00e9 \u{1f980}');
        server.onExec = (channel) => {
            for (const byte of bytes) {
                channel.write(Buffer.from([byte]));
                channel.stderr.write(Buffer.from([byte]));
            }
            channel.exit(0);
            channel.end();
        };

        expect(await conn.exec('x')).toEqual({ stdout: 'caf\u00e9 \u{1f980}', stderr: 'caf\u00e9 \u{1f980}' });
        expect((await conn.execPartial('x', () => false)).stdout).toBe('caf\u00e9 \u{1f980}');
    });

    describe('a local client that disappears', () => {
        /** The server's end of the next forwarded channel, held back until `open` is called. */
        function heldForward(): { requested: Promise<void>; open: () => ServerChannel } {
            let open!: () => ServerChannel;
            const requested = new Promise<void>((resolve) => {
                server.onForward = (accept) => {
                    open = accept;
                    resolve();
                };
            });
            return { requested, open: () => open() };
        }

        // Nothing listened for 'error' on the accepted socket until the channel was open: a
        // reset in between was an uncaught exception, in an extension host shared by all.
        it('before the channel opens: the reset is handled and the channel is closed', async () => {
            const forward = heldForward();
            const tunnel = await conn.addTunnel({ remoteAddr: '127.0.0.1', remotePort: 1 });
            const accepted = once(tunnel.server, 'connection') as Promise<[net.Socket]>;
            const local = net.connect(tunnel.localPort!, '127.0.0.1');
            const [socket] = await accepted;
            await forward.requested;

            // Not events.once(): it listens for 'error' itself, which is what is tested here.
            const gone = new Promise<void>((resolve) => socket.on('close', () => resolve()));
            local.resetAndDestroy();
            await gone;
            const channel = forward.open();
            channel.resume();

            await once(channel, 'close');
        });

        it('through SOCKS, mid-stream: the channel is closed', async () => {
            const channels: ServerChannel[] = [];
            server.onForward = (accept) => {
                const channel = accept();
                channel.resume();
                channels.push(channel);
            };
            const port = await conn.getSocksPort(0);
            const local = net.connect(port, '127.0.0.1');
            local.write(Buffer.from([5, 1, 0]));
            await once(local, 'data');
            local.write(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0, 80]));
            await once(local, 'data');

            const closed = once(channels[0], 'close');
            local.resetAndDestroy();

            await closed;
        });

        it('keeps what it had sent: an orderly end delivers every byte first', async () => {
            const received: Buffer[] = [];
            const ended = new Promise<void>((resolve) => {
                server.onForward = (accept) => {
                    const channel = accept();
                    channel.on('data', (data: Buffer) => received.push(data));
                    channel.on('end', () => {
                        channel.end();
                        resolve();
                    });
                };
            });
            const tunnel = await conn.addTunnel({ remoteAddr: '127.0.0.1', remotePort: 1 });
            const payload = Buffer.alloc(5 * 1024 * 1024, 'x');
            net.connect(tunnel.localPort!, '127.0.0.1').end(payload);

            await ended;
            expect(Buffer.concat(received).length).toBe(payload.length);
        });
    });
});
