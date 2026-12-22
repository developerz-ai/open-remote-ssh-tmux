// From https://github.com/sanketbajoria/ssh2-promise

import { EventEmitter } from 'events';
import * as net from 'net';
import * as fs from 'fs';
import * as stream from 'stream';
import { StringDecoder } from 'string_decoder';
import { AuthenticationType, Client, ClientChannel, ClientErrorExtensions, ExecOptions, ShellOptions, ConnectConfig } from 'ssh2';
import { Server } from 'net';
import { SocksConnectionInfo, createServer as createSocksServer } from 'simple-socks';
import { escapeShellArg } from '../common/shellQuote';
import { withDeadline } from '../common/deadline';
import { ChannelQueue, type ChannelOptions } from '../common/channelQueue';
import { ReadyDeadline } from './readyDeadline';

export interface SSHConnectConfig extends ConnectConfig {
    /** Optional Unique ID attached to ssh connection. */
    uniqueId?: string;
    /** Automatic retry to connect, after disconnect. Default false */
    reconnect?: boolean;
    /** Number of reconnect retry, after disconnect. Default 10 */
    reconnectTries?: number;
    /** Delay after which reconnect should be done. Default 5000ms */
    reconnectDelay?: number;
    /** Path to private key */
    identity?: string | Buffer;
}

export interface SSHTunnelConfig {
    /** Remote Address to connect */
    remoteAddr?: string;
    /** Local port to bind to. By default, it will bind to a random port, if not passed */
    localPort?: number;
    /** Remote Port to connect */
    remotePort?: number;
    /** Remote socket path to connect */
    remoteSocketPath?: string;
    socks?: boolean;
    /**  Unique name */
    name?: string;
}

const defaultOptions: Partial<SSHConnectConfig> = {
    reconnect: false,
    port: 22,
    reconnectTries: 3,
    reconnectDelay: 5000
};

const SSHConstants = {
    'CHANNEL': {
        SSH: 'ssh',
        TUNNEL: 'tunnel',
        X11: 'x11'
    },
    'STATUS': {
        BEFORECONNECT: 'beforeconnect',
        CONNECT: 'connect',
        BEFOREDISCONNECT: 'beforedisconnect',
        DISCONNECT: 'disconnect'
    }
};

/**
 * Renders `params` as a trailing ` word word ...` string, each word wrapped by
 * `escapeShellArg`. `exec`/`execPartial` hand the resulting `cmd` string to
 * ssh2's `exec()`, which runs it through the remote's shell — an unescaped
 * param containing `;`, `$( )`, backticks, or a space would be additional
 * shell syntax, not literal argument text (e.g. a hostile task/exec argument
 * could run a second command). Quoting each param individually keeps it a
 * single remote token regardless of content. Returns `''` (no-op) when there
 * are no params.
 */
function joinShellQuoted(params?: Array<string>): string {
    return Array.isArray(params) ? ' ' + params.map(escapeShellArg).join(' ') : '';
}

/** Fork: how long `close()` waits for its tunnel servers before ending the client anyway. */
const CLOSE_TUNNELS_DEADLINE_MS = 2000;

/** Fork: ssh2's default `readyTimeout`, now that the deadline is ours — see `ReadyDeadline`. */
const DEFAULT_READY_TIMEOUT_MS = 20_000;

/**
 * Fork: a stream that will not carry another byte. ssh2 connects over it all the same and then
 * waits for a 'close' that was emitted long ago, so nothing ever settles that connect.
 */
function isDeadStream(sock: stream.Readable | undefined): boolean {
    return !!sock && (sock.destroyed || sock.readableEnded || (sock as stream.Duplex).writable === false);
}

/**
 * Fork: `config` for one dial, with an auth handler that always gets the methods the server
 * accepts now. After an agent key ssh2 passes on the list from before it, so the second factor
 * of `AuthenticationMethods publickey,password` was never asked for, and asking the server to
 * repeat the list (`none`) counts as a failed login. The server's answer is only in ssh2's
 * debug output. That goes no further than this: it holds what the server sent, unredacted.
 */
function withCurrentAuthMethods(config: SSHConnectConfig): SSHConnectConfig {
    const { authHandler } = config;
    if (typeof authHandler !== 'function') {
        return config;
    }
    let current: AuthenticationType[] | undefined;
    return {
        ...config,
        debug: (message) => {
            const answer = /^Inbound: Received USERAUTH_FAILURE \((.*)\)$/.exec(message);
            if (answer) {
                current = answer[1].split(',') as AuthenticationType[];
            }
        },
        // `null` starts the login: nothing has been answered yet.
        authHandler: (methodsLeft, partialSuccess, next) => authHandler(methodsLeft && (current ?? methodsLeft), partialSuccess, next),
    };
}

/**
 * Fork: release the channel once its local socket is gone. `pipe` ends a channel only on an
 * orderly 'end'; after a reset, or a tunnel closed under it, the channel stayed open on the
 * remote for as long as the connection. What was already read from the socket is sent first.
 */
function closeChannelWith(socket: net.Socket, channel: stream.Duplex): void {
    const close = () => channel.end(() => (channel as ClientChannel).close());
    if (socket.destroyed) {
        close();
    } else {
        socket.once('close', close);
    }
}

export default class SSHConnection extends EventEmitter {
    public config: SSHConnectConfig;

    private activeTunnels: { [index: string]: SSHTunnelConfig & { server: Server } } = {};
    // Fork: sockets each tunnel accepted, so `closeTunnel` can destroy them — see there.
    private tunnelSockets: { [index: string]: Set<net.Socket> } = {};
    private __$connectPromise: Promise<SSHConnection> | null = null;
    private __retries: number = 0;
    private __err: Error & ClientErrorExtensions & { code?: string } | null = null;
    private sshConnection: Client | null = null;
    // Fork: `close()` was called, or an established link dropped — see `whenConnected`.
    private released = false;
    // Fork: the current client's command channels, for a server that limits them.
    private channels = new ChannelQueue<ClientChannel>();
    // Fork: the connect in progress (null once it is ready or has failed).
    private connecting: { deadline: ReadyDeadline; reject: (reason: unknown) => void } | null = null;

    constructor(options: SSHConnectConfig) {
        super();
        this.config = Object.assign({}, defaultOptions, options);
        this.config.uniqueId = this.config.uniqueId || `${this.config.username}@${this.config.host}`;
    }

    /**
      * Emit message on this channel
      */
    override emit(channel: string, status: string, payload?: unknown): boolean {
        super.emit(channel, status, this, payload);
        return super.emit(`${channel}:${status}`, this, payload);
    }

    /**
     * Fork: the connection, for an operation on it. Connects a connection that never was, as
     * upstream does, but never re-dials one that was closed or lost: its owner has dropped it,
     * so nobody would close the new one, and its auth handler has used up its keys, so the
     * re-dial would ask for a password out of nowhere. Only `connect()` starts over.
     */
    private whenConnected(): Promise<SSHConnection> {
        return this.released ? Promise.reject(new Error('SSH connection is closed')) : this.connect();
    }

    /**
     * Fork: show a prompt (password, passphrase, one-time code, host key) without the ready
     * deadline running out under it. A server that stops answering still times out: the
     * deadline starts afresh when the prompt closes.
     */
    async whilePrompting<T>(prompt: () => PromiseLike<T>): Promise<T> {
        return this.connecting ? this.connecting.deadline.pausedFor(prompt) : prompt();
    }

    /**
     * Get shell socket
     */
    shell(options: ShellOptions = {}): Promise<ClientChannel> {
        return this.whenConnected().then(() => {
            return new Promise<ClientChannel>((resolve, reject) => {
                this.sshConnection!.shell(options, (err, stream) => err ? reject(err) : resolve(stream));
            });
        });
    }

    /**
     * Fork: ssh2's `exec`, but a command the server has no channel for (sshd's `MaxSessions`)
     * waits its turn instead of failing. Tunnels are not sessions, so that limit spares them.
     *
     * A command withdrawn while it waits is never sent. One whose channel has been asked for
     * is out of our hands: ssh2 sends it as soon as the server grants the channel, late if the
     * link stalled just then.
     */
    private openExecChannel(cmd: string, options: ExecOptions & ChannelOptions, opened: (err: Error | undefined, stream: ClientChannel) => void): void {
        const { signal, stopWith, ...execOptions } = options;
        this.channels.open(callback => this.sshConnection!.exec(cmd, execOptions, callback), opened, { signal, stopWith });
    }

    /**
     * Exec a command
     */
    exec(cmd: string, params?: Array<string>, options: ExecOptions & ChannelOptions = {}): Promise<{ stdout: string; stderr: string }> {
        cmd += joinShellQuoted(params);
        return this.whenConnected().then(() => {
            return new Promise((resolve, reject) => {
                this.openExecChannel(cmd, options, (err, stream) => {
                    if (err) {
                        return reject(err);
                    }
                    let stdout = '';
                    let stderr = '';
                    // Fork: a character may be split across two packets.
                    const stdoutDecoder = new StringDecoder('utf8');
                    const stderrDecoder = new StringDecoder('utf8');
                    // Fork: `.on('error', reject)` — a channel 'error' without 'close'
                    // hung this promise forever (and was an uncaught exception).
                    stream.on('close', function () {
                        return resolve({ stdout, stderr });
                    }).on('error', reject).on('data', function (data: Buffer | string) {
                        stdout += typeof data === 'string' ? data : stdoutDecoder.write(data);
                    }).stderr.on('data', function (data: Buffer | string) {
                        stderr += typeof data === 'string' ? data : stderrDecoder.write(data);
                    });
                });
            });
        });
    }

    /**
     * Exec a command
     */
    execPartial(cmd: string, tester: (stdout: string, stderr: string) => boolean, params?: Array<string>, options: ExecOptions & ChannelOptions = {}): Promise<{ stdout: string; stderr: string }> {
        cmd += joinShellQuoted(params);
        return this.whenConnected().then(() => {
            return new Promise((resolve, reject) => {
                this.openExecChannel(cmd, options, (err, stream) => {
                    if (err) {
                        return reject(err);
                    }
                    let stdout = '';
                    let stderr = '';
                    // Fork: a character may be split across two packets.
                    const stdoutDecoder = new StringDecoder('utf8');
                    const stderrDecoder = new StringDecoder('utf8');
                    let resolved = false;
                    // Once `tester` has matched, the caller has its answer and everything
                    // after it is dead weight. The remote channel stays open regardless —
                    // `serverSetup` waits here for "Extension host agent listening on …"
                    // from a script that keeps running — so without this guard `stdout` grew
                    // without bound for the channel's whole life and `tester` was re-run
                    // over an ever-longer string on every chunk (quadratic work for an
                    // answer already given). The stream is deliberately NOT closed here:
                    // that would cut the remote script off mid-run.
                    stream.on('close', function () {
                        if (!resolved) {
                            return resolve({ stdout, stderr });
                        }
                    // Fork: as in exec() — a channel 'error' without 'close' hung this promise.
                    }).on('error', reject).on('data', function (data: Buffer | string) {
                        if (resolved) {
                            return;
                        }
                        stdout += typeof data === 'string' ? data : stdoutDecoder.write(data);

                        if (tester(stdout, stderr)) {
                            resolved = true;

                            return resolve({ stdout, stderr });
                        }
                    }).stderr.on('data', function (data: Buffer | string) {
                        if (resolved) {
                            return;
                        }
                        stderr += typeof data === 'string' ? data : stderrDecoder.write(data);

                        if (tester(stdout, stderr)) {
                            resolved = true;

                            return resolve({ stdout, stderr });
                        }
                    });
                });
            });
        });
    }

    /**
     * Forward out
     */
    forwardOut(srcIP: string, srcPort: number, destIP: string, destPort: number): Promise<ClientChannel> {
        return this.whenConnected().then(() => {
            return new Promise((resolve, reject) => {
                this.sshConnection!.forwardOut(srcIP, srcPort, destIP, destPort, (err, stream) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(stream);
                });
            });
        });
    }

    /**
     * Get a Socks Port
     */
    getSocksPort(localPort: number): Promise<number> {
        return this.addTunnel({ name: '__socksServer', socks: true, localPort: localPort }).then((tunnel) => {
            return tunnel.localPort!;
        });
    }

    /**
     * Close SSH Connection
     */
    close(): Promise<void> {
        this.emit(SSHConstants.CHANNEL.SSH, SSHConstants.STATUS.BEFOREDISCONNECT);
        this.released = true;
        // Fork: nor may a command that still waits for a channel be sent from here on.
        this.channels.close(new Error('SSH connection is closed'));
        // Fork: bounded, so a dead link can never stop the client below from being ended.
        return withDeadline(this.closeTunnel(), CLOSE_TUNNELS_DEADLINE_MS, 'closing SSH tunnels').catch(() => undefined).then(() => {
            if (this.sshConnection) {
                if (this.connecting) {
                    // Fork: `end()` waits for the peer to hang up, and one that never answered
                    // will not: the socket and the pending connect() stayed until the deadline.
                    this.connecting.deadline.clear();
                    this.connecting.reject(new Error('SSH connection closed before it was ready'));
                    this.connecting = null;
                    this.sshConnection.destroy();
                } else {
                    this.sshConnection.end();
                }
                // Without this, `__$connectPromise` still holds the settled (now
                // stale/ended) promise and a later connect() would return it
                // straight from cache instead of actually reconnecting.
                this.sshConnection = null;
                this.__$connectPromise = null;
                this.emit(SSHConstants.CHANNEL.SSH, SSHConstants.STATUS.DISCONNECT);
            }
        });
    }

    /**
     * Connect the SSH Connection
     */
    connect(c?: SSHConnectConfig): Promise<SSHConnection> {
        this.config = Object.assign(this.config, c);

        if (this.__$connectPromise) {
            return this.__$connectPromise;
        }

        // Fork: see isDeadStream(). Not cached: a new config.sock starts over.
        if (isDeadStream(this.config.sock)) {
            return Promise.reject(new Error('The stream to connect through is already closed'));
        }

        // Only count real connection attempts. Every call that hits the cache
        // above (shell()/exec()/tunnel handlers all call connect() whenever they
        // need the connection) must not inflate `__retries` — the 'close'
        // handler's `__retries <= reconnectTries` gate below would otherwise be
        // exhausted before a single real (re)connect attempt failed.
        ++this.__retries;
        this.released = false;

        this.__$connectPromise = new Promise((resolve, reject) => {
            this.emit(SSHConstants.CHANNEL.SSH, SSHConstants.STATUS.BEFORECONNECT);
            if (!this.config || typeof this.config === 'function' || !(this.config.host || this.config.sock) || !this.config.username) {
                reject(`Invalid SSH connection configuration host/username can't be empty`);
                this.__$connectPromise = null;
                return;
            }

            if (this.config.identity) {
                if (fs.existsSync(this.config.identity)) {
                    this.config.privateKey = fs.readFileSync(this.config.identity);
                }
                delete this.config.identity;
            }

            //Start ssh server connection
            const client = this.sshConnection = new Client();
            const channels = this.channels = new ChannelQueue<ClientChannel>();
            let closed = false;
            // ssh2's `Client` never passes an error to 'ready' — a connection
            // failure only ever surfaces via 'error'/'close' below. The `err`
            // parameter/branch here was dead code (this class's ssh2-promise
            // origin predates the current ssh2 API).
            this.sshConnection.on('ready', () => {
                this.connecting?.deadline.clear();
                this.connecting = null;
                this.emit(SSHConstants.CHANNEL.SSH, SSHConstants.STATUS.CONNECT);
                this.__retries = 0;
                this.__err = null;
                resolve(this);
            }).on('error', (err) => {
                // Fork: a client that close() or a newer connect() replaced has no say any more.
                if (this.sshConnection !== client) {
                    return;
                }
                this.emit(SSHConstants.CHANNEL.SSH, SSHConstants.STATUS.DISCONNECT, { err: err });
                this.__err = err;
            }).on('close', () => {
                // Fork: as above — its late 'close' dropped the newer client's cached promise.
                // And once per client: the ready deadline below reports it as well.
                if (closed || this.sshConnection !== client) {
                    return;
                }
                closed = true;
                channels.close(this.__err ?? new Error('SSH connection is closed'));
                const wasReady = this.connecting === null;
                this.connecting?.deadline.clear();
                this.connecting = null;
                this.emit(SSHConstants.CHANNEL.SSH, SSHConstants.STATUS.DISCONNECT, { err: this.__err });
                if (this.config.reconnect && this.__retries <= this.config.reconnectTries! && this.__err && this.__err.level !== 'client-authentication' && this.__err.code !== 'ENOTFOUND') {
                    setTimeout(() => {
                        this.__$connectPromise = null;
                        resolve(this.connect());
                    }, this.config.reconnectDelay);
                } else {
                    this.released = wasReady;
                    // Fork: a close with no prior 'error' left `__err` null, and a null
                    // rejection surfaced to the user as the error text "null".
                    // Fork: and a failed connect is not cached, so the next connect() retries.
                    this.__$connectPromise = null;
                    reject(this.__err ?? new Error('SSH connection closed before it was ready'));
                }
            }).connect({ ...withCurrentAuthMethods(this.config), readyTimeout: 0 });
            // Fork: ours instead of ssh2's `readyTimeout` — see ReadyDeadline. Reporting 'close'
            // settles a connect whose stream never does (a channel through a dead jump host).
            this.connecting = {
                reject,
                deadline: new ReadyDeadline(this.config.readyTimeout ?? DEFAULT_READY_TIMEOUT_MS, () => {
                    this.__err = Object.assign(new Error('Timed out while waiting for handshake'), { level: 'client-timeout' });
                    client.destroy();
                    client.emit('close');
                }),
            };
        });
        return this.__$connectPromise;
    }

    /**
     * Get existing tunnel by name
     */
    getTunnel(name: string) {
        return this.activeTunnels[name];
    }

    /**
     * Add new tunnel if not exist
     */
    addTunnel(SSHTunnelConfig: SSHTunnelConfig): Promise<SSHTunnelConfig & { server: Server }> {
        SSHTunnelConfig.name = SSHTunnelConfig.name || `${SSHTunnelConfig.remoteAddr}@${SSHTunnelConfig.remotePort || SSHTunnelConfig.remoteSocketPath}`;
        // Fork: nobody would close a server opened for a connection that is gone — see whenConnected().
        if (this.released) {
            return Promise.reject(new Error('SSH connection is closed'));
        }
        this.emit(SSHConstants.CHANNEL.TUNNEL, SSHConstants.STATUS.BEFORECONNECT, { SSHTunnelConfig: SSHTunnelConfig });
        if (this.getTunnel(SSHTunnelConfig.name)) {
            this.emit(SSHConstants.CHANNEL.TUNNEL, SSHConstants.STATUS.CONNECT, { SSHTunnelConfig: SSHTunnelConfig });
            return Promise.resolve(this.getTunnel(SSHTunnelConfig.name));
        } else {
            return new Promise((resolve, reject) => {
                let server: net.Server;
                if (SSHTunnelConfig.socks) {
                    server = createSocksServer({
                        connectionFilter: (destination: SocksConnectionInfo, origin: SocksConnectionInfo, callback: (err?: unknown, dest?: stream.Duplex) => void) => {
                            // Fork: simple-socks keeps the accepted socket to itself; closeChannelWith() needs it.
                            const socket = [...sockets].find(({ remotePort }) => remotePort === origin.port);
                            this.whenConnected().then(() => {
                                this.sshConnection!.forwardOut(
                                    origin.address,
                                    origin.port,
                                    destination.address,
                                    destination.port,
                                    (err, stream) => {
                                        if (err) {
                                            this.emit(SSHConstants.CHANNEL.TUNNEL, SSHConstants.STATUS.DISCONNECT, { SSHTunnelConfig: SSHTunnelConfig, err: err });
                                            return callback(err);
                                        }
                                        if (socket) {
                                            closeChannelWith(socket, stream);
                                        }
                                        return callback(null, stream);
                                    });
                            }).catch((err) => {
                                // connect() failed before we could hand off to forwardOut. The
                                // socks library owns the client socket here (we never got a
                                // handle on it), so routing the failure through its callback is
                                // what tears the pending SOCKS handshake down instead of leaving
                                // it hanging — and, without this, an unhandled rejection.
                                this.emit(SSHConstants.CHANNEL.TUNNEL, SSHConstants.STATUS.DISCONNECT, { SSHTunnelConfig: SSHTunnelConfig, err: err });
                                callback(err);
                            });
                        }
                    }).on('proxyError', (err: unknown) => {
                        this.emit(SSHConstants.CHANNEL.TUNNEL, SSHConstants.STATUS.DISCONNECT, { SSHTunnelConfig: SSHTunnelConfig, err: err });
                    });
                } else {
                    server = net.createServer()
                        .on('connection', (socket) => {
                            this.whenConnected().then(() => {
                                if (SSHTunnelConfig.remotePort) {
                                    this.sshConnection!.forwardOut('127.0.0.1', 0, SSHTunnelConfig.remoteAddr!, SSHTunnelConfig.remotePort!, (err, stream) => {
                                        if (err) {
                                            this.emit(SSHConstants.CHANNEL.TUNNEL, SSHConstants.STATUS.DISCONNECT, { SSHTunnelConfig: SSHTunnelConfig, err: err });
                                            // Fork: nothing else owns the accepted socket (see the connect() catch below).
                                            socket.destroy();
                                            return;
                                        }
                                        // An unhandled 'error' on either end of the pipe (e.g. ECONNRESET when the
                                        // local client drops the socket) would otherwise be an uncaught exception
                                        // that kills the extension host. Destroy the counterpart so the pipe tears
                                        // down cleanly instead.
                                        stream.on('error', () => socket.destroy());
                                        socket.on('error', () => stream.destroy());
                                        closeChannelWith(socket, stream);
                                        stream.pipe(socket);
                                        socket.pipe(stream);
                                    });
                                } else {
                                    this.sshConnection!.openssh_forwardOutStreamLocal(SSHTunnelConfig.remoteSocketPath!, (err, stream) => {
                                        if (err) {
                                            this.emit(SSHConstants.CHANNEL.TUNNEL, SSHConstants.STATUS.DISCONNECT, { SSHTunnelConfig: SSHTunnelConfig, err: err });
                                            // Fork: nothing else owns the accepted socket (see the connect() catch below).
                                            socket.destroy();
                                            return;
                                        }
                                        // Same rationale as the port-forward branch above.
                                        stream.on('error', () => socket.destroy());
                                        socket.on('error', () => stream.destroy());
                                        closeChannelWith(socket, stream);
                                        stream.pipe(socket);
                                        socket.pipe(stream);
                                    });
                                }
                            }).catch((err) => {
                                // connect() failed before we forwarded this already-accepted
                                // socket anywhere — nothing else owns it, so it would otherwise
                                // leak open (and this would be an unhandled rejection). Destroy it.
                                this.emit(SSHConstants.CHANNEL.TUNNEL, SSHConstants.STATUS.DISCONNECT, { SSHTunnelConfig: SSHTunnelConfig, err: err });
                                socket.destroy();
                            });
                        });
                }

                SSHTunnelConfig.localPort = SSHTunnelConfig.localPort || 0;
                const sockets = new Set<net.Socket>();
                this.tunnelSockets[SSHTunnelConfig.name!] = sockets;
                server.on('connection', (socket: net.Socket) => {
                    sockets.add(socket);
                    // Fork: a local client can reset while its channel is still being opened, and an
                    // 'error' nobody listens for kills the extension host. 'close' follows it.
                    socket.on('error', () => undefined);
                    socket.on('close', () => sockets.delete(socket));
                }).on('listening', () => {
                    // Fork: closed while the port was being opened — close() did not see this server.
                    if (this.released) {
                        server.close();
                        reject(new Error('SSH connection is closed'));
                        return;
                    }
                    SSHTunnelConfig.localPort = (server.address() as net.AddressInfo).port;
                    this.activeTunnels[SSHTunnelConfig.name!] = Object.assign({}, { server }, SSHTunnelConfig);
                    this.emit(SSHConstants.CHANNEL.TUNNEL, SSHConstants.STATUS.CONNECT, { SSHTunnelConfig: SSHTunnelConfig });
                    resolve(this.activeTunnels[SSHTunnelConfig.name!]);
                }).on('error', (err: unknown) => {
                    this.emit(SSHConstants.CHANNEL.TUNNEL, SSHConstants.STATUS.DISCONNECT, { SSHTunnelConfig: SSHTunnelConfig, err: err });
                    server.close();
                    reject(err);
                    delete this.activeTunnels[SSHTunnelConfig.name!];
                // Fork: loopback only. No host means every interface, and the SOCKS
                // tunnel is an unauthenticated relay into the remote's network.
                }).listen(SSHTunnelConfig.localPort, '127.0.0.1');
            });
        }
    }

    /**
     * Close the tunnel
     */
    closeTunnel(name?: string): Promise<void> {
        if (name && this.activeTunnels[name]) {
            return new Promise((resolve) => {
                const tunnel = this.activeTunnels[name];
                this.emit(
                    SSHConstants.CHANNEL.TUNNEL,
                    SSHConstants.STATUS.BEFOREDISCONNECT,
                    { SSHTunnelConfig: tunnel }
                );
                // Fork: `server.close` only calls back once every accepted socket has
                // ended; one waiting on a dead link never does. Drop them.
                for (const socket of this.tunnelSockets[name] ?? []) {
                    socket.destroy();
                }
                delete this.tunnelSockets[name];
                tunnel.server.close(() => {
                    this.emit(
                        SSHConstants.CHANNEL.TUNNEL,
                        SSHConstants.STATUS.DISCONNECT,
                        { SSHTunnelConfig: this.activeTunnels[name] }
                    );
                    delete this.activeTunnels[name];
                    resolve();
                });
            });
        } else if (!name) {
            const tunnels = Object.keys(this.activeTunnels).map((key) => this.closeTunnel(key));
            return Promise.all(tunnels).then(() => { });
        }

        return Promise.resolve();
    }
}
