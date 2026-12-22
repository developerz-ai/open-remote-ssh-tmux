import { once } from 'events';
import * as net from 'net';
import * as ssh2 from 'ssh2';
import { newKeyPair } from './keys';

/**
 * A real ssh2 server on loopback, in this process: what `SSHConnection` does to a live
 * transport (sockets closed, channels released) cannot be seen through a fake `Client`.
 * Everybody who logs in is let in; the tests decide what happens to each channel.
 */
export class TestSSHServer {
    readonly clients: ssh2.Connection[] = [];
    /** Called for each `direct-tcpip` request; the test accepts it when it wants to. */
    onForward: (accept: () => ssh2.ServerChannel) => void = (accept) => void accept();
    /** Called with the channel of each exec request. */
    onExec: (channel: ssh2.ServerChannel) => void = (channel) => channel.end();

    private readonly server: ssh2.Server;

    constructor() {
        const hostKey = newKeyPair().private;
        this.server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
            this.clients.push(client);
            client.on('error', () => { /* a dropped client is what these tests do */ });
            client.on('authentication', (context) => context.accept());
            client.on('ready', () => {
                client.on('tcpip', (accept) => this.onForward(accept));
                client.on('session', (acceptSession) => {
                    acceptSession().on('exec', (acceptExec) => this.onExec(acceptExec()));
                });
            });
        });
    }

    async listen(): Promise<number> {
        this.server.listen(0, '127.0.0.1');
        await once(this.server, 'listening');
        return (this.server.address() as net.AddressInfo).port;
    }

    close(): void {
        for (const client of this.clients) {
            client.end();
        }
        this.server.close();
    }
}

/**
 * A TCP server that accepts and never says a word, nor hangs up when the client does: a host
 * that hangs before its SSH banner.
 */
export async function silentServer(): Promise<{ port: number; sockets: net.Socket[]; close(): void }> {
    const sockets: net.Socket[] = [];
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        sockets.push(socket);
        socket.on('error', () => { /* reset by the client */ });
        socket.resume();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        port: (server.address() as net.AddressInfo).port,
        sockets,
        close: () => {
            sockets.forEach((socket) => socket.destroy());
            server.close();
        },
    };
}
