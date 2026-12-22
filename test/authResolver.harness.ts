import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import * as ssh2 from 'ssh2';
import type * as vscode from 'vscode';
import { newKeyPair } from './ssh/support/keys';

// Runs the resolver's real `resolve()` with the real ssh2 client against an SSH server in this
// process. Only the two steps after the connect are faked by the test file (server install,
// tmux probe): the defects this covers live between the resolver, ssh2 and the config, where
// tests of the extracted helpers do not reach.
//
// This file must not import `./mocks/vscode`: test files load it from their `vi.mock('vscode')`
// factory, and the alias makes those the same module, so the import would wait for itself.

/** Mirror of `vscode.RemoteAuthorityResolverError`: what tells VS Code to retry or give up. */
export class RemoteAuthorityResolverError extends Error {
    constructor(message: string | undefined, readonly kind: 'NotAvailable' | 'TemporarilyNotAvailable') {
        super(message);
    }
    static NotAvailable(message?: string): RemoteAuthorityResolverError {
        return new RemoteAuthorityResolverError(message, 'NotAvailable');
    }
    static TemporarilyNotAvailable(message?: string): RemoteAuthorityResolverError {
        return new RemoteAuthorityResolverError(message, 'TemporarilyNotAvailable');
    }
}

class ResolvedAuthority {
    constructor(readonly host: string, readonly port: number, readonly connectionToken?: string) {}
}

/** The shared `vscode` stub plus the resolver API, which only `resolve()` needs. For `vi.mock('vscode', …)`. */
export function withResolverApi(stub: Record<string, unknown>): Record<string, unknown> {
    return {
        ...stub,
        RemoteAuthorityResolverError,
        ResolvedAuthority,
        ProgressLocation: { Notification: 15 },
        window: Object.assign(stub.window as object, {
            withProgress: (_options: unknown, task: () => Promise<unknown>) => task(),
        }),
        workspace: Object.assign(stub.workspace as object, {
            registerResourceLabelFormatter: () => ({ dispose: () => undefined }),
        }),
    };
}

/** What a server is asked and how it answers. */
export interface ServerOptions {
    /** Decide one authentication request. Default: accept. */
    authenticate?: (ctx: ssh2.AuthContext) => void;
    /** Where a forwarded channel really goes: `host:port` as asked -> a local port. */
    routes?: Record<string, number>;
    /** Called for every exec, with the channel to answer on. */
    exec?: (command: string, channel: ssh2.ServerChannel) => void;
}

/** An SSH server on loopback that records who connected, and what is still open. */
export class TestServer {
    readonly hostKey = newKeyPair();
    readonly authMethods: string[] = [];
    readonly users: string[] = [];
    readonly forwards: string[] = [];
    readonly open = new Set<ssh2.Connection>();
    readonly events = new EventEmitter();
    accepted = 0;
    port = 0;
    private readonly server: ssh2.Server;

    constructor(options: ServerOptions = {}) {
        this.server = new ssh2.Server({ hostKeys: [this.hostKey.private] }, (client) => {
            this.accepted++;
            this.open.add(client);
            client.on('error', () => undefined);
            client.on('close', () => { this.open.delete(client); this.events.emit('closed'); });
            client.on('authentication', (ctx) => {
                this.authMethods.push(ctx.method);
                this.users.push(ctx.username);
                (options.authenticate ?? ((c) => c.accept()))(ctx);
            });
            client.on('session', (accept) => {
                accept().on('exec', (acceptExec, _reject, info) => {
                    const channel = acceptExec();
                    (options.exec ?? ((_command, c) => { c.exit(0); c.end(); }))(info.command, channel);
                });
            });
            client.on('tcpip', (accept, reject, info) => {
                const target = `${info.destIP}:${info.destPort}`;
                this.forwards.push(target);
                const port = options.routes?.[target];
                if (port === undefined) {
                    reject();
                    return;
                }
                const socket = net.connect(port, '127.0.0.1', () => {
                    const channel = accept();
                    channel.on('error', () => socket.destroy());
                    socket.on('close', () => channel.end());
                    channel.on('close', () => socket.destroy());
                    socket.pipe(channel).pipe(socket);
                });
                socket.on('error', () => undefined);
            });
        });
    }

    async listen(): Promise<this> {
        await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
        this.port = (this.server.address() as net.AddressInfo).port;
        return this;
    }

    /** Cut every open connection, as a dropped network does; `reset`: the client gets ECONNRESET. */
    drop(how?: 'reset'): void {
        for (const client of this.open) {
            const { _sock: socket } = client as unknown as { _sock: net.Socket };
            if (how === 'reset') {
                socket.resetAndDestroy();
            } else {
                socket.destroy();
            }
        }
    }

    async close(): Promise<void> {
        this.drop();
        await new Promise<void>((resolve) => this.server.close(() => resolve()));
    }

    /** The known_hosts line that trusts this server under `name`. */
    knownHostsLine(name: string): string {
        return `${name} ${this.hostKey.public.split(' ').slice(0, 2).join(' ')}\n`;
    }
}

/** A scratch ssh config + known_hosts, wired in as `remote.SSH.configFile`. */
export class SshHome {
    readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolver-'));
    readonly knownHosts = path.join(this.dir, 'known_hosts');

    constructor(private readonly settings: Map<string, unknown>) {}

    /** `config` gets the lines every test wants: no real agent, key or known_hosts file. */
    write(config: string): void {
        const file = path.join(this.dir, 'config');
        fs.writeFileSync(file, `${config}\nHost *\n    IdentityAgent none\n    IdentityFile ${path.join(this.dir, 'no-key')}\n    UserKnownHostsFile ${this.knownHosts}\n    GlobalKnownHostsFile none\n`);
        this.settings.set('remote.SSH.configFile', file);
    }

    trust(...lines: string[]): void {
        fs.appendFileSync(this.knownHosts, lines.join(''));
    }

    file(name: string, content: string, mode = 0o600): string {
        const file = path.join(this.dir, name);
        fs.writeFileSync(file, content, { mode });
        return file;
    }

    remove(): void {
        this.settings.clear();
        fs.rmSync(this.dir, { recursive: true, force: true });
    }
}

/** What `installCodeServer` reports when the install went fine. */
export const INSTALLED = { exitCode: 0, listeningOn: 1, connectionToken: 't', logFile: '', osReleaseId: '', arch: '', platform: 'linux', tmpDir: '' };

export const extensionContext = (): vscode.ExtensionContext => ({
    extensionPath: '',
    environmentVariableCollection: { persistent: false, replace: () => undefined, delete: () => undefined },
} as unknown as vscode.ExtensionContext);
