import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as ssh2 from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import Log from '../src/common/logger';
import { configOverrides, executedCommands, inputBoxResponses, messageResponses, shownInputBoxes, shownMessages, window as mockWindow } from './mocks/vscode';
import { extensionContext, INSTALLED, SshHome, TestServer, type ServerOptions } from './authResolver.harness';
import { newKeyPair } from './ssh/support/keys';

vi.mock('vscode', async (importOriginal) => {
    const { withResolverApi } = await import('./authResolver.harness');
    return withResolverApi(await importOriginal<Record<string, unknown>>());
});
// The real thing, watched: a test needs to know whether the proxy has been started yet.
vi.mock('child_process', async (importOriginal) => {
    const original = await importOriginal<typeof childProcess>();
    return { ...original, spawn: vi.fn(original.spawn) };
});
vi.mock('../src/serverSetup', async (importOriginal) => ({
    ...await importOriginal<object>(),
    installCodeServer: vi.fn(),
}));
vi.mock('../src/tmux/tmuxBootstrap', () => ({ probeTmux: vi.fn(async () => ({ available: false, reason: 'test' })) }));

const { RemoteSSHResolver } = await import('../src/authResolver');
const { installCodeServer, ServerInstallError } = await import('../src/serverSetup');
const { resolveTarget } = await import('../src/ssh/connectTarget');
const { default: SSHConfiguration } = await import('../src/ssh/sshConfig');
const { default: SSHDestination } = await import('../src/ssh/sshDestination');
const { probeTmux } = await import('../src/tmux/tmuxBootstrap');
const install = vi.mocked(installCodeServer);

type Resolver = InstanceType<typeof RemoteSSHResolver>;

let home: SshHome;
let servers: TestServer[];
let resolvers: Resolver[];

beforeEach(() => {
    home = new SshHome(configOverrides);
    servers = [];
    resolvers = [];
    install.mockReset().mockResolvedValue({ ...INSTALLED });
    shownMessages.error.length = shownMessages.warning.length = shownInputBoxes.length = executedCommands.length = 0;
    inputBoxResponses.value = messageResponses.warning = undefined;
});

afterEach(async () => {
    vi.restoreAllMocks();
    resolvers.forEach((resolver) => resolver.dispose());
    await Promise.all(servers.map((server) => server.close()));
    home.remove();
});

async function serve(options?: ServerOptions): Promise<TestServer> {
    const server = await new TestServer(options).listen();
    servers.push(server);
    return server;
}

function newResolver(): { resolver: Resolver; log: Log } {
    const log = new Log('test');
    const resolver = new RemoteSSHResolver(extensionContext(), log);
    resolvers.push(resolver);
    return { resolver, log };
}

const resolve = (resolver: Resolver, host: string, resolveAttempt = 1) =>
    Promise.resolve(resolver.resolve(`ssh-remote+${host}`, { resolveAttempt } as vscode.RemoteAuthorityResolverContext));

const logText = (log: Log) => (log as unknown as { output: { lines: string[] } }).output.lines.join('\n');

/** A host block for `server` under the alias `name`, its key trusted. */
function hostBlock(name: string, server: TestServer, extra = ''): string {
    home.trust(server.knownHostsLine(`[127.0.0.1]:${server.port}`));
    return `Host ${name}\n    HostName 127.0.0.1\n    Port ${server.port}\n    User me\n${extra}`;
}

describe('resolve: a plain host', () => {
    it('connects', async () => {
        const server = await serve();
        home.write(hostBlock('box', server));
        const { resolver } = newResolver();

        await expect(resolve(resolver, 'box')).resolves.toMatchObject({ host: '127.0.0.1', connectionToken: 't' });
        expect(server.users[0]).toBe('me');
    });
});

// A window's running terminals live in the tmux server found when it connected. A reconnect
// whose probe got no answer used to forget where that is: the terminal layer then asked the
// default server, was told "no such session", and dropped terminals that were still running.
describe('resolve: the tmux capability across reconnects', () => {
    const FOUND = { available: true, path: '/opt/tmux', tmpdir: '/run/x' };
    const UNANSWERED = { available: false, reason: 'unreachable' } as const;

    async function capabilitiesAfter(...probes: Awaited<ReturnType<typeof probeTmux>>[]) {
        const server = await serve();
        home.write(hostBlock('box', server));
        const { resolver } = newResolver();
        const seen = [];
        for (const [i, probe] of probes.entries()) {
            vi.mocked(probeTmux).mockResolvedValueOnce(probe);
            await resolve(resolver, 'box', i + 1);
            seen.push(resolver.getTmuxCapability());
        }
        return seen;
    }

    // "Not installed" as well: in the middle of a package upgrade it is not true.
    it.each(['unreachable', 'not-installed', 'too-old', 'windows'] as const)('keeps the path and TMUX_TMPDIR, and nothing else, while the answer is %s', async (reason) => {
        const unavailable = { available: false, reason };
        const kept = { ...unavailable, path: '/opt/tmux', tmpdir: '/run/x' };
        const found = { ...FOUND, version: '3.4', otherServer: 'followed' } as const;
        await expect(capabilitiesAfter(found, unavailable, unavailable)).resolves.toEqual([found, kept, kept]);
    });

    it('takes a new location over the old one', async () => {
        const moved = { available: true, path: '/usr/bin/tmux' };
        await expect(capabilitiesAfter(FOUND, moved, UNANSWERED)).resolves.toEqual([FOUND, moved, { ...UNANSWERED, path: '/usr/bin/tmux' }]);
    });

    it.each([
        ['followed', 'found them on another tmux server of this user, working there'],
        ['ignored', 'another tmux server of this user may hold some, but it is not clear which to use, staying on the default one'],
        [undefined, undefined],
    ] as const)('says in the log when another tmux server is involved: %s', async (otherServer, line) => {
        const server = await serve();
        home.write(hostBlock('box', server));
        vi.mocked(probeTmux).mockResolvedValueOnce(otherServer ? { ...FOUND, otherServer } : FOUND);
        const { resolver, log } = newResolver();

        await resolve(resolver, 'box');

        const lines = logText(log).split('\n').filter((text) => text.includes('Persistent terminals:'));
        expect(lines).toEqual(line ? [expect.stringMatching(/^\[Info/)] : []);
        expect(lines.join()).toContain(line ? `Persistent terminals: ${line}` : '');
    });

    it('knows nothing when the first probe goes unanswered', async () => {
        await expect(capabilitiesAfter(UNANSWERED)).resolves.toEqual([UNANSWERED]);
    });
});

// SendEnv was ignored (upstream #241). The values may be tokens, so they may reach the server
// only as SSH `env` requests, and never the log.
describe('resolve: SendEnv', () => {
    it('hands the matching local variables to the install, and logs only their names', async () => {
        const server = await serve();
        home.write(hostBlock('box', server, '    SendEnv RESOLVER_TEST_*\n'));
        vi.stubEnv('RESOLVER_TEST_TOKEN', 'hunter2');
        try {
            const { resolver, log } = newResolver();
            await resolve(resolver, 'box');

            expect(install.mock.calls[0].at(-1)).toMatchObject({ RESOLVER_TEST_TOKEN: 'hunter2' });
            expect(logText(log)).toContain('RESOLVER_TEST_TOKEN');
            expect(logText(log)).not.toContain('hunter2');
            expect(JSON.stringify(log.recent())).not.toContain('hunter2');
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

// ssh2 learns that the stream under a proxied connect died from its 'close' event alone.
// Reading known_hosts between the spawn and the connect gave the proxy time to die unseen:
// the window then sat on "Setting up SSH Host" for ever, past every timeout. A read here waits
// for the death of a proxy that was already started, so the order is what is tested, not luck.
describe('resolve: a ProxyCommand that fails', () => {
    it.each([
        ['cannot be started', 'no-such-proxy-binary %h', 'ENOENT'],
        ['exits before the handshake', `${process.execPath} -e "process.exit(1)"`, 'ProxyCommand exited (code 1)'],
    ])('fails at once, saying why, when it %s', async (_name, command, reason) => {
        home.write(`Host box\n    User me\n    ProxyCommand ${command}\n`);
        const spawn = vi.mocked(childProcess.spawn).mockClear();
        const { readFile } = fs.promises;
        vi.spyOn(fs.promises, 'readFile').mockImplementation((async (...args: Parameters<typeof readFile>) => {
            const proxy = spawn.mock.results[0]?.value as childProcess.ChildProcess | undefined;
            if (args[0] === home.knownHosts && proxy) {
                await new Promise((done) => proxy.once('close', done).once('error', done));
                await new Promise((done) => setImmediate(done));
            }
            return readFile(...args);
        }) as typeof readFile);
        const { resolver, log } = newResolver();

        await expect(resolve(resolver, 'box')).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });
        await vi.waitFor(() => expect(logText(log)).toContain(reason));
    });
});

describe('resolve: what a failed attempt leaves behind', () => {
    it('closes the connection when the install fails', async () => {
        const server = await serve();
        home.write(hostBlock('box', server));
        install.mockRejectedValue(new ServerInstallError('no'));
        const { resolver } = newResolver();

        await expect(resolve(resolver, 'box')).rejects.toMatchObject({ kind: 'NotAvailable' });

        await vi.waitFor(() => expect(server.open.size).toBe(0));
        expect(resolver.getSSHConnection()).toBeUndefined();
    });
});

// VS Code retries only reconnects, so on a window's first connect the user decides.
describe('resolve: a first connect that fails', () => {
    it.each([
        ['Close Remote', 'workbench.action.remote.close'],
        ['Retry', 'workbench.action.reloadWindow'],
        [undefined, undefined],
    ])('asks once, with nothing left open behind the dialog, and obeys %s', async (answer, command) => {
        const server = await serve({ authenticate: (ctx) => ctx.reject([]) });
        home.write(hostBlock('box', server));
        const { resolver } = newResolver();
        const connectionDuringDialog = vi.fn();
        const dialog = vi.spyOn(mockWindow, 'showErrorMessage').mockImplementation(() => {
            connectionDuringDialog(resolver.getSSHConnection());
            return Promise.resolve(answer);
        });

        await expect(resolve(resolver, 'box')).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });

        expect(dialog).toHaveBeenCalledTimes(1);
        expect(connectionDuringDialog).toHaveBeenCalledWith(undefined);
        expect(executedCommands.map((c) => c.command)).toEqual(command ? [command] : []);
    });
});

// What `installCodeServer` throws: a plain Error for "try again" (the link dropped, the server
// is still starting, another window is installing it), a ServerInstallError for the rest.
describe('resolve: an install that fails', () => {
    const REASON = 'Couldn\'t install vscode server on remote server, another window is still installing it';

    async function failing(error: Error) {
        const server = await serve();
        home.write(hostBlock('box', server));
        install.mockRejectedValue(error);
        return newResolver();
    }

    it('says why in the dialog of a first connect, asks once and does not loop', async () => {
        const { resolver } = await failing(new Error(REASON));

        await expect(resolve(resolver, 'box')).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });

        expect(shownMessages.error).toEqual([['Could not establish connection to "box"', { modal: true, detail: REASON }, 'Close Remote', 'Retry']]);
        expect(install).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['leaves a retryable one to VS Code', new Error(REASON), 'TemporarilyNotAvailable'],
        ['gives up on a final one', new ServerInstallError(REASON), 'NotAvailable'],
    ])('on a reconnect, without a dialog, %s', async (_name, error, kind) => {
        const { resolver } = await failing(error);

        await expect(resolve(resolver, 'box', 2)).rejects.toMatchObject({ kind, message: REASON });

        expect(shownMessages.error).toEqual([]);
        expect(install).toHaveBeenCalledTimes(1);
    });

    it.each([1, 2])('does not let the server speak through a disconnect (attempt %i); the log has its text', async (attempt) => {
        const { resolver, log } = await failing(Object.assign(new Error('Your password expired, call 555-0100'), { code: 2 }));

        const outcome = await resolve(resolver, 'box', attempt).catch((err: Error) => err) as Error;

        expect(outcome).toMatchObject({ kind: 'TemporarilyNotAvailable', message: expect.stringContaining('ended the connection (reason 2)') as string });
        expect(JSON.stringify(shownMessages.error)).not.toContain('555-0100');
        expect(logText(log)).toContain('555-0100');
    });

    it('keeps a secret out of the dialog, VS Code\'s own message and the log, which has the full text', async () => {
        const long = `downloading https://ci:hunter2@mirror.example/v.tar.gz failed ${'x'.repeat(600)} end`;
        const { resolver, log } = await failing(new ServerInstallError(long));

        const outcome = await resolve(resolver, 'box').catch((err: Error) => err) as Error;

        expect(outcome.message).not.toContain('hunter2');
        expect(JSON.stringify(shownMessages.error)).not.toContain('hunter2');
        expect(logText(log)).toContain('x end');
        expect(logText(log)).not.toContain('hunter2');
        expect(log.recent().at(-1)?.error).toEqual({ name: 'Error' });
    });
});

// VS Code gives up for good on NotAvailable ("Cannot reconnect. Please reload the window").
describe('resolve: a link that drops during the install', () => {
    it('is retryable, although the cut-off output reads as a failed install', async () => {
        const server = await serve();
        home.write(hostBlock('box', server));
        install.mockImplementation(async (connection) => {
            const closed = connection.exec('wait');
            server.drop();
            await closed.catch(() => undefined);
            throw new ServerInstallError('Failed parsing install script output');
        });
        const { resolver } = newResolver();

        await expect(resolve(resolver, 'box', 2)).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });
    });
});

describe('resolve: a refused host key', () => {
    const REFUSED = 'does not match the one recorded in known_hosts';
    const refusals = () => shownMessages.error.filter(([message]) => String(message).includes(REFUSED));

    it('is final on a first connect', async () => {
        const server = await serve();
        home.write(hostBlock('box', server));
        fs.writeFileSync(home.knownHosts, (await serve()).knownHostsLine(`[127.0.0.1]:${server.port}`));

        await expect(resolve(newResolver().resolver, 'box')).rejects.toMatchObject({ kind: 'NotAvailable' });
        expect(server.authMethods).toEqual([]);
        expect(refusals()).toHaveLength(1);
    });

    // A laptop that wakes before its VPN can reach another machine under the same name. The
    // window must neither talk to it nor give up, and not put a dialog up every 30 seconds.
    it('is waited out on a reconnect: refused each time, told once per key, back when the right host answers', async () => {
        const right = await serve();
        const wrong = [await serve(), await serve()];
        const at = (server: TestServer) => home.write(`Host box\n    HostName 127.0.0.1\n    Port ${server.port}\n    HostKeyAlias box\n    User me\n`);
        home.trust(right.knownHostsLine('box'));
        messageResponses.warning = 'Continue'; // whatever is asked, the user says yes
        const { resolver, log } = newResolver();
        at(right);
        await expect(resolve(resolver, 'box')).resolves.toBeDefined();

        at(wrong[0]);
        for (const attempt of [2, 3, 4]) {
            await expect(resolve(resolver, 'box', attempt)).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });
        }
        expect(shownMessages.error).toHaveLength(1);
        expect(refusals()).toHaveLength(1);
        expect(logText(log).split('presented key does not match known_hosts').length - 1).toBe(3);

        at(wrong[1]);
        await expect(resolve(resolver, 'box', 5)).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });
        expect(refusals()).toHaveLength(2);

        at(right);
        await expect(resolve(resolver, 'box', 6)).resolves.toBeDefined();
        expect(wrong.flatMap((server) => server.authMethods)).toEqual([]);
        expect(shownMessages.warning).toEqual([]);
        expect(fs.readFileSync(home.knownHosts, 'utf8')).toBe(right.knownHostsLine('box'));
    });

    it('stays final on a reconnect when the key was revoked', async () => {
        const server = await serve();
        home.write(hostBlock('box', server));
        home.trust(`@revoked * ${server.knownHostsLine('x').split(' ').slice(1).join(' ')}`);

        await expect(resolve(newResolver().resolver, 'box', 2)).rejects.toMatchObject({ kind: 'NotAvailable' });
        expect(server.authMethods).toEqual([]);
    });

    it('is final when the user declines an unknown host', async () => {
        const server = await serve();
        home.write(hostBlock('box', server));
        fs.writeFileSync(home.knownHosts, '');
        const { resolver } = newResolver();

        await expect(resolve(resolver, 'box', 2)).rejects.toMatchObject({ kind: 'NotAvailable' });
        expect(server.authMethods).toEqual([]);
        expect(fs.readFileSync(home.knownHosts, 'utf8')).toBe('');
    });
});

describe('resolve: an unknown host key', () => {
    const EROFS = Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    const warnings = () => shownMessages.warning.filter(([message]) => String(message).includes('could not be saved'));

    async function unknownHost(extra = '') {
        const server = await serve();
        home.write(hostBlock('box', server, extra));
        fs.writeFileSync(home.knownHosts, '');
        messageResponses.warning = 'Continue';
        return { server, identity: `[127.0.0.1]:${server.port}` };
    }

    it('connects when the accepted key cannot be saved, and says so once per window', async () => {
        const { identity } = await unknownHost();
        vi.spyOn(fs.promises, 'open').mockRejectedValue(EROFS);
        const { resolver, log } = newResolver();

        await expect(resolve(resolver, 'box')).resolves.toBeDefined();
        await expect(resolve(resolver, 'box', 2)).resolves.toBeDefined();

        expect(warnings()).toEqual([[`The host key for ${identity} was accepted but could not be saved to ${home.knownHosts}. You will be asked again next time.`]]);
        expect(logText(log).split('EROFS: read-only file system').length - 1).toBeGreaterThanOrEqual(2);
    });

    it('says nothing when it was saved', async () => {
        await unknownHost();
        await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
        expect(warnings()).toEqual([]);
        expect(fs.readFileSync(home.knownHosts, 'utf8')).not.toBe('');
    });

    // Another window records the host's real key while this one is still asking.
    it('refuses, accepted or not, when another key was recorded meanwhile', async () => {
        const { server, identity } = await unknownHost();
        vi.spyOn(mockWindow, 'showWarningMessage').mockImplementation(async () => {
            home.trust(`${identity} ${newKeyPair().public.split(' ').slice(0, 2).join(' ')}\n`);
            return 'Continue';
        });

        await expect(resolve(newResolver().resolver, 'box', 2)).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });
        expect(server.authMethods).toEqual([]);
        expect(shownMessages.error).toHaveLength(1);
    });

    describe('with StrictHostKeyChecking', () => {
        // ssh may trust the key in each of these. We cannot check any of them, and a click is no check.
        it.each([
            ['a KnownHostsCommand', '    KnownHostsCommand /bin/keys %H\n'],
            ['VerifyHostKeyDNS', '    VerifyHostKeyDNS yes\n'],
            ['CanonicalizeHostname', '    CanonicalizeHostname yes\n'],
            ['a certificate authority for the host', '', (port: number) => `@cert-authority [127.0.0.1]:${port}`],
            ['a certificate authority for the host on any port', '', () => '@cert-authority 127.0.0.1'],
        ])('yes refuses it whatever else could vouch for it: %s', async (_name, option, authority?: (port: number) => string) => {
            const { server } = await unknownHost(`    StrictHostKeyChecking yes\n${option}`);
            if (authority) {
                home.trust(`${authority(server.port)} ${newKeyPair().public.split(' ').slice(0, 2).join(' ')}\n`);
            }

            await expect(resolve(newResolver().resolver, 'box')).rejects.toMatchObject({ kind: 'NotAvailable' });
            expect(shownMessages.warning).toEqual([]);
            expect(shownMessages.error[0]).toEqual([expect.stringMatching(/Host certificates .*not supported.* add the host's own key/), { modal: true }]);
            expect(server.authMethods).toEqual([]);
        });

        it.each(['yes', 'YES', 'true'])('%s refuses it without asking, for good', async (value) => {
            const { server, identity } = await unknownHost(`    stricthostkeychecking ${value}\n    StrictHostKeyChecking no\n`);

            await expect(resolve(newResolver().resolver, 'box', 2)).rejects.toMatchObject({ kind: 'NotAvailable' });
            expect(shownMessages.warning).toEqual([]);
            expect(shownMessages.error).toEqual([[expect.stringContaining(identity), { modal: true }]]);
            expect(server.authMethods).toEqual([]);
            expect(fs.readFileSync(home.knownHosts, 'utf8')).toBe('');
        });

        // It may only ever make us stricter.
        it.each(['no', 'off', 'accept-new', 'ask'])('%s still asks, and takes no for an answer', async (value) => {
            const { server } = await unknownHost(`    StrictHostKeyChecking ${value}\n`);
            messageResponses.warning = undefined;

            await expect(resolve(newResolver().resolver, 'box', 2)).rejects.toMatchObject({ kind: 'NotAvailable' });
            expect(shownMessages.warning).toHaveLength(1);
            expect(server.authMethods).toEqual([]);
        });

        it('no does not let a changed key through', async () => {
            const { server, identity } = await unknownHost('    StrictHostKeyChecking no\n');
            home.trust(`${identity} ${newKeyPair().public.split(' ').slice(0, 2).join(' ')}\n`);

            await expect(resolve(newResolver().resolver, 'box')).rejects.toMatchObject({ kind: 'NotAvailable' });
            expect(server.authMethods).toEqual([]);
        });
    });

    // OpenSSH's check_host_key: a host unknown under `[host]:port` is looked up as `host` too.
    describe('on a port other than 22, known without its port', () => {
        const line = (name: string, server: { hostKey: { public: string } }) => `${name} ${server.hostKey.public.split(' ').slice(0, 2).join(' ')}\n`;

        it.each(['yes', 'ask', 'no'])('is known by the same key, without a question (StrictHostKeyChecking %s)', async (value) => {
            const { server } = await unknownHost(`    StrictHostKeyChecking ${value}\n`);
            home.trust(line('127.0.0.1', server));

            await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
            expect(shownMessages.warning).toEqual([]);
            expect(fs.readFileSync(home.knownHosts, 'utf8')).toBe(line('127.0.0.1', server));
        });

        it('is still unknown when that line has another key: asked, not refused as changed', async () => {
            await unknownHost();
            home.trust(line('127.0.0.1', await serve()));

            await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
            expect(shownMessages.warning).toHaveLength(1);
        });

        it.each([['', false], [', also when it is on file with its port', true]])('is refused when that line revokes the key%s', async (_name, pinned) => {
            const { server, identity } = await unknownHost();
            home.trust(`@revoked ${line('127.0.0.1', server)}`, pinned ? line(identity, server) : '');

            await expect(resolve(newResolver().resolver, 'box')).rejects.toMatchObject({ kind: 'NotAvailable' });
            expect(shownMessages.warning).toEqual([]);
            expect(server.authMethods).toEqual([]);
        });

        it('does not count under a HostKeyAlias', async () => {
            const { server } = await unknownHost('    HostKeyAlias other\n');
            home.trust(line('127.0.0.1', server));

            await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
            expect(shownMessages.warning).toHaveLength(1);
        });
    });
});

// Half supported, as before: the blocks for the full name apply, but we dial the name as written.
describe('resolve: CanonicalizeHostname', () => {
    it.each([['yes', 1], ['Always', 1], ['no', 0]])('%s: notes in the log what we do with it', async (value, notes) => {
        const server = await serve();
        home.write(hostBlock('box', server, `    CanonicalizeHostname ${value}\n`));
        const { resolver, log } = newResolver();

        await expect(resolve(resolver, 'box')).resolves.toBeDefined();
        expect(logText(log).split('CanonicalizeHostname is not fully supported').length - 1).toBe(notes);
    });
});

describe('resolve: UserKnownHostsFile with tokens', () => {
    it('verifies against the expanded file', async () => {
        const server = await serve();
        home.write(hostBlock('box', server, `    UserKnownHostsFile ${home.dir}/kh_%k\n`));
        home.file('kh_box', server.knownHostsLine(`[127.0.0.1]:${server.port}`));

        await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
        expect(shownMessages.warning).toEqual([]);
    });

    // Each target's %j is the host just before it: three files, three keys, no question.
    it('gives every host of a jump chain its own %j', async () => {
        const box = await serve();
        const inner = await serve({ routes: { 'box.lan:22': box.port } });
        const outer = await serve({ routes: { 'inner.lan:22': inner.port } });
        home.write(`Host outer\n    HostName 127.0.0.1\n    Port ${outer.port}\nHost inner\n    HostName inner.lan\n    ProxyJump ops@outer\n`
            + `Host box\n    HostName box.lan\n    ProxyJump ops@inner\nHost *\n    User me\n    UserKnownHostsFile ${home.dir}/kh_%j\n`);
        home.file('kh_', outer.knownHostsLine(`[127.0.0.1]:${outer.port}`));
        home.file('kh_outer', inner.knownHostsLine('inner.lan'));
        home.file('kh_inner', box.knownHostsLine('box.lan'));

        await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
        expect(shownMessages.warning).toEqual([]);
    });

    // Both are everyday settings for throw-away machines ("do not remember this host"), and as
    // in 1.5.1 they mean just that: ask on every connect, connect on a yes, record nothing.
    it.each(['none', '/dev/null'])('%s asks each time, connects and records nothing', async (value) => {
        const server = await serve();
        home.write(hostBlock('box', server, `    UserKnownHostsFile ${value}\n`));
        messageResponses.warning = 'Continue';
        const { resolver } = newResolver();

        await expect(resolve(resolver, 'box')).resolves.toBeDefined();
        await expect(resolve(resolver, 'box', 2)).resolves.toBeDefined();

        expect(shownMessages.warning.map(([message]) => String(message).split('\n')[0])).toEqual(Array(2).fill(`The authenticity of host '[127.0.0.1]:${server.port}' can't be established.`));
        expect(shownMessages.error).toEqual([]);
    });

    it('refuses to connect, rather than ask, when it cannot tell which file is meant', async () => {
        const server = await serve();
        home.write(hostBlock('box', server, '    UserKnownHostsFile ${RESOLVER_TEST_UNSET}/known_hosts\n'));

        await expect(resolve(newResolver().resolver, 'box', 2)).rejects.toMatchObject({ kind: 'NotAvailable', message: expect.stringContaining('RESOLVER_TEST_UNSET') as string });
        expect(server.accepted).toBe(0);
        expect(shownMessages.warning).toEqual([]);
    });
});

// ssh2 throws when it is told to forward an agent it has not been given.
describe('resolve: ForwardAgent yes without an agent', () => {
    it.each(['none', '$RESOLVER_TEST_UNSET'])('connects, forwarding nothing, with IdentityAgent %s', async (agent) => {
        const server = await serve();
        home.write(hostBlock('box', server, `    ForwardAgent yes\n    IdentityAgent ${agent}\n`));

        await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
        expect(install.mock.calls[0][4]).toEqual([]);
    });

    it('connects through a jump host that has none', async () => {
        const box = await serve();
        const gate = await serve({ routes: { [`127.0.0.1:${box.port}`]: box.port } });
        home.write(`${hostBlock('gate', gate, '    ForwardAgent yes\n')}\n${hostBlock('box', box, '    ProxyJump gate\n')}`);

        await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
    });
});

describe('resolve: Match user', () => {
    it('applies to the user written in the destination', async () => {
        const server = await serve();
        home.write(hostBlock('real', server) + '\nMatch originalhost box user admin\n    HostName 127.0.0.1\n' + `    Port ${server.port}\n`);

        await expect(resolve(newResolver().resolver, 'admin@box')).resolves.toBeDefined();
        expect(server.users[0]).toBe('admin');
    });
});

// Running terminals are named after it: any other spelling of the target loses them.
describe('resolve: getTarget()', () => {
    it('is what resolveTarget() said when dialling, and stays that when the config changes or the link is gone', async () => {
        const server = await serve();
        home.write(hostBlock('box', server));
        const { resolver } = newResolver();
        expect(resolver.getTarget()).toBeUndefined();

        await resolve(resolver, 'box');

        const { hostName, user, port } = resolveTarget(SSHDestination.parse('box'), await SSHConfiguration.loadFromFS(), () => 'nobody');
        expect(resolver.getTarget()).toEqual({ hostName, user, port });
        expect(resolver.getTarget()).toEqual({ hostName: '127.0.0.1', user: 'me', port: server.port });

        home.write('Host box\n    HostName other.example\n    User somebody\n');
        resolver.dispose();
        expect(resolver.getTarget()).toEqual({ hostName, user, port });
    });
});

// One resolver serves the window for life. A run overtaken by a newer one (or by dispose)
// used to go on: it stored its connection over the newer one's, which nothing then closed.
describe('resolve: a run that has been overtaken', () => {
    // Hold the older run at config-loader entry, before asynchronous file access can reorder the reads.
    it('never dials, and leaves the newer run its connection and target', async () => {
        const server = await serve();
        home.write(hostBlock('box', server));
        const loadFromFS = SSHConfiguration.loadFromFS.bind(SSHConfiguration);
        let entered = () => { /* set below */ };
        const started = new Promise<void>((done) => { entered = done; });
        let release = () => { /* set below */ };
        const held = new Promise<void>((done) => { release = done; });
        vi.spyOn(SSHConfiguration, 'loadFromFS').mockImplementationOnce(async (...args) => {
            entered();
            await held;
            return loadFromFS(...args);
        });
        const { resolver } = newResolver();

        const older = resolve(resolver, 'late@box', 1);
        let connection: ReturnType<Resolver['getSSHConnection']>;
        try {
            // Surface an early failure instead of waiting for an entry signal that will not come.
            await Promise.race([started, older]);
            await expect(resolve(resolver, 'box', 2)).resolves.toBeDefined();
            connection = resolver.getSSHConnection();
        } finally {
            release();
            await Promise.allSettled([older]);
        }
        await expect(older).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });

        expect(server.accepted).toBe(1);
        expect(server.open.size).toBe(1);
        expect(resolver.getSSHConnection()).toBe(connection);
        expect(resolver.getTarget()).toMatchObject({ user: 'me' });
        await expect(connection!.exec('true')).resolves.toBeDefined();
        expect(shownMessages.error).toEqual([]);
    });

    it('stops when the resolver is disposed during the install', async () => {
        const server = await serve();
        home.write(hostBlock('box', server));
        let installing = () => { /* set below */ };
        const started = new Promise<void>((done) => { installing = done; });
        let finish = () => { /* set below */ };
        install.mockImplementation(() => new Promise((done) => {
            finish = () => done({ ...INSTALLED });
            installing();
        }));
        const { resolver } = newResolver();
        const resolved = vi.fn();
        resolver.onResolveSuccessfullyCompleted(resolved);

        const run = resolve(resolver, 'box');
        const outcome = expect(run).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });
        await started;
        resolver.dispose();
        finish();
        await outcome;

        await vi.waitFor(() => expect(server.open.size).toBe(0));
        expect(resolved).not.toHaveBeenCalled();
        expect(shownMessages.error).toEqual([]);
    });
});

/** Accept exactly this public key. */
const onlyKey = (key: { public: string }): ServerOptions['authenticate'] => (ctx) => {
    const wanted = (ssh2.utils.parseKey(key.public) as ssh2.ParsedKey).getPublicSSH();
    if (ctx.method === 'publickey' && ctx.key.data.equals(wanted)) {
        return ctx.accept();
    }
    ctx.reject(['publickey']);
};

describe('resolve: jump hosts', () => {
    /** `box` behind `inner` behind `outer`; only `outer` can be dialled. */
    async function chain(options: { inner?: ServerOptions; outer?: ServerOptions } = {}) {
        const box = await serve();
        const inner = await serve({ ...options.inner, routes: { 'box.lan:22': box.port } });
        const outer = await serve({ ...options.outer, routes: { 'inner.lan:2222': inner.port } });
        home.trust(box.knownHostsLine('box.lan'), inner.knownHostsLine('[inner.lan]:2222'));
        return { box, inner, outer };
    }

    const config = (outer: TestServer, extra = '') => hostBlock('outer', outer)
        + '\nHost inner\n    HostName inner.lan\n    Port 2222\n    User hop\n    ProxyJump outer\n'
        + `\nHost box\n    HostName box.lan\n    User me\n    ProxyJump inner\n${extra}`;

    it('follows a jump host that has a jump host of its own', async () => {
        const { box, inner, outer } = await chain();
        home.write(config(outer));

        await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();

        expect(outer.forwards).toEqual(['inner.lan:2222']);
        expect(inner.forwards).toEqual(['box.lan:22']);
        expect([outer.users[0], inner.users[0], box.users[0]]).toEqual(['me', 'hop', 'me']);
    });

    it.each(['outer', 'inner', 'box'] as const)('refuses the changed host key of %s, wherever it is in the chain', async (name) => {
        const servers = await chain();
        home.write(config(servers.outer));
        const lines = fs.readFileSync(home.knownHosts, 'utf8').split('\n');
        const at = { box: 0, inner: 1, outer: 2 }[name];
        lines[at] = (await serve()).knownHostsLine(lines[at].split(' ')[0]).trim();
        fs.writeFileSync(home.knownHosts, lines.join('\n'));

        await expect(resolve(newResolver().resolver, 'box')).rejects.toMatchObject({ kind: 'NotAvailable' });

        expect(servers[name].authMethods).toEqual([]);
        await vi.waitFor(() => expect(servers.outer.open.size + servers.inner.open.size + servers.box.open.size).toBe(0));
    });

    it('starts the ProxyCommand of the first jump host', async () => {
        const { box, inner } = await chain();
        const relay = `const s=require('net').connect(${inner.port},'127.0.0.1');process.stdin.pipe(s).pipe(process.stdout)`;
        home.write(`Host inner\n    HostName inner.lan\n    Port 2222\n    User hop\n    ProxyCommand ${process.execPath} -e "${relay}" %h\n\nHost box\n    HostName box.lan\n    User me\n    ProxyJump inner\n`);

        await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
        expect(box.users[0]).toBe('me');
    });

    // Every option of a hop comes from its own block; the destination's used to be applied.
    it('authenticates to a hop with the methods and keys of the hop', async () => {
        const hopKey = newKeyPair();
        const { outer, inner } = await chain({ inner: { authenticate: onlyKey(hopKey) } });
        home.file('hop_inner.lan_2222', hopKey.private);
        const byHop = `\nMatch originalhost inner\n    PreferredAuthentications publickey\n    IdentityFile ${home.dir}/%r_%h_%p\n`;
        home.write(config(outer, '    PreferredAuthentications password\n') + byHop);

        await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
        expect(inner.authMethods).toContain('publickey');
    });

    it('does not retry a ProxyJump loop: the config will not change', async () => {
        home.write('Host a\n    ProxyJump b\nHost b\n    ProxyJump c\nHost c\n    ProxyJump b\n');

        await expect(resolve(newResolver().resolver, 'a', 2)).rejects.toMatchObject({ kind: 'NotAvailable', message: expect.stringContaining('ProxyJump loops') as string });
    });

    // The first hop is dialled over the bare network, like a destination without a proxy, so a
    // window restored while the network comes up must retry it as well.
    it('retries the first hop while the network comes up', async () => {
        const { box, outer } = await chain();
        home.write(config(outer));
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
            const dial = vi.spyOn(net.Socket.prototype, 'connect').mockImplementationOnce(function (this: net.Socket) {
                process.nextTick(() => this.destroy(Object.assign(new Error('getaddrinfo ENOTFOUND outer'), { code: 'ENOTFOUND' })));
                return this;
            });
            const run = resolve(newResolver().resolver, 'box');
            await vi.waitFor(() => expect(dial).toHaveBeenCalled());
            expect(box.accepted).toBe(0);
            await vi.waitFor(() => expect(box.accepted).toBe(1), { timeout: 10_000 });

            await expect(run).resolves.toBeDefined();
        } finally {
            vi.useRealTimers();
        }
    });
});

// VS Code reaches the remote server, and every port it forwards, through the local port that
// resolve() returns. A dropped link must not leave that port hanging, and the next resolve
// must bring forwarding back.
describe('resolve: forwarding after the link dropped', () => {
    const echo = async () => {
        const server = net.createServer((socket) => socket.on('error', () => undefined).pipe(socket));
        await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
        return { port: (server.address() as net.AddressInfo).port, close: () => server.close() };
    };

    /** What comes back for `ping`, or 'closed' when the port drops us. */
    const ping = (port: number) => new Promise<string>((done) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.write('ping'));
        socket.on('data', (data) => { done(data.toString()); socket.destroy(); });
        socket.on('error', () => undefined).on('close', () => done('closed'));
    });

    it.each([['through SOCKS', true], ['through a plain tunnel', false]])('works, fails fast and recovers %s', async (_name, dynamic) => {
        const target = await echo();
        try {
            const server = await serve({ routes: { [`127.0.0.1:${target.port}`]: target.port } });
            home.write(hostBlock('box', server));
            configOverrides.set('remote.SSH.enableDynamicForwarding', dynamic);
            install.mockResolvedValue({ ...INSTALLED, listeningOn: target.port });
            const { resolver } = newResolver();

            const first = await resolve(resolver, 'box') as vscode.ResolvedAuthority;
            await expect(ping(first.port)).resolves.toBe('ping');

            server.drop();
            await vi.waitFor(() => expect(server.open.size).toBe(0));
            await expect(ping(first.port)).resolves.toBe('closed');
            expect(server.accepted).toBe(1);

            const second = await resolve(resolver, 'box', 2) as vscode.ResolvedAuthority;
            await expect(ping(second.port)).resolves.toBe('ping');
            await expect(ping(first.port)).resolves.toBe('closed');
        } finally {
            target.close();
        }
    });
});

// The server this window talks to can hang up, or never answer; so can the user's window.
describe('resolve: a window that closes while connecting', () => {
    it('ends the connect at once, without a dialog or another dial', async () => {
        const accepted = vi.fn();
        const silent = net.createServer((socket) => { accepted(); socket.on('error', () => undefined).resume(); });
        await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done));
        try {
            home.write(`Host box\n    HostName 127.0.0.1\n    Port ${(silent.address() as net.AddressInfo).port}\n    User me\n`);
            const { resolver } = newResolver();
            const run = expect(resolve(resolver, 'box')).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });
            await vi.waitFor(() => expect(accepted).toHaveBeenCalled());

            resolver.dispose();

            await run;
            expect(accepted).toHaveBeenCalledTimes(1);
            expect(shownMessages.error).toEqual([]);
        } finally {
            silent.close();
        }
    });
});

describe('resolve: authentication', () => {
    it('tries the methods in PreferredAuthentications order', async () => {
        const server = await serve({ authenticate: (ctx) => ctx.reject(['password', 'keyboard-interactive']) });
        home.write(hostBlock('box', server, '    PreferredAuthentications keyboard-interactive,password\n'));
        inputBoxResponses.value = 'x';

        await resolve(newResolver().resolver, 'box', 2).catch(() => undefined);

        expect(server.authMethods.filter((method, i, all) => method !== all[i - 1])).toEqual(['none', 'keyboard-interactive', 'password']);
    });

    it('gives up on keyboard-interactive a server refuses without asking anything', async () => {
        const server = await serve({ authenticate: (ctx) => ctx.reject(['keyboard-interactive']) });
        home.write(hostBlock('box', server));

        await expect(resolve(newResolver().resolver, 'box', 2)).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });
        expect(server.authMethods).toEqual(['none', ...Array<string>(3).fill('keyboard-interactive')]);
    });

    // PAM asks for the password and the one-time code in two rounds of one attempt.
    it('allows three attempts however many rounds each one takes', async () => {
        let attempts = 0;
        const server = await serve({
            authenticate: (ctx) => {
                if (ctx.method !== 'keyboard-interactive') {
                    return ctx.reject(['keyboard-interactive']);
                }
                attempts++;
                const last = attempts === 3;
                ctx.prompt([{ prompt: 'Password:', echo: false }], 'login', 'Challenge 42', () =>
                    ctx.prompt([{ prompt: 'Code:', echo: false }], () => last ? ctx.accept() : ctx.reject(['keyboard-interactive'])));
            },
        });
        home.write(hostBlock('box', server));
        inputBoxResponses.value = 'x';

        await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
        expect(attempts).toBe(3);
        expect(shownInputBoxes).toHaveLength(6);
        // What the server says next to its question is part of the question.
        expect(shownInputBoxes[0]).toMatchObject({ title: '(me@127.0.0.1) Password:', prompt: 'Challenge 42' });
    });

    it('moves on from a key file it may not read', async () => {
        const key = newKeyPair();
        const server = await serve({
            authenticate: (ctx) => ctx.method === 'password' ? ctx.accept() : ctx.reject(['publickey', 'password']),
        });
        const file = home.file('id', key.private);
        home.file('id.pub', key.public);
        home.write(hostBlock('box', server, `    IdentityFile ${file}\n`));
        inputBoxResponses.value = 'secret';
        const { readFile } = fs.promises;
        vi.spyOn(fs.promises, 'readFile').mockImplementation((async (...args: Parameters<typeof readFile>) => {
            if (args[0] === file) {
                throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
            }
            return readFile(...args);
        }) as typeof readFile);

        await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
    });

    describe('an encrypted key', () => {
        const PASSPHRASE = 'correct horse';
        /** Answer the prompts in order; `undefined` is Escape. */
        const type = (...answers: (string | undefined)[]) => {
            const ask = vi.spyOn(mockWindow, 'showInputBox');
            answers.forEach((answer) => ask.mockResolvedValueOnce(answer));
            return ask;
        };

        async function encrypted() {
            let key = newKeyPair();
            do {
                key = ssh2.utils.generateKeyPairSync('ed25519', { cipher: 'aes256-ctr', passphrase: PASSPHRASE, rounds: 1 });
            } while (ssh2.utils.parseKey(key.private, PASSPHRASE) instanceof Error);
            const server = await serve({ authenticate: (ctx) => ctx.method === 'password' ? ctx.accept() : onlyKey(key)!(ctx) });
            home.write(hostBlock('box', server, `    IdentityFile ${home.file('id', key.private)}\n`));
            return server;
        }

        it('is unlocked with the passphrase, after a typo', async () => {
            const server = await encrypted();
            const ask = type('typo', PASSPHRASE);
            const { resolver, log } = newResolver();

            await expect(resolve(resolver, 'box')).resolves.toBeDefined();
            expect(ask).toHaveBeenCalledTimes(2);
            expect(server.authMethods).toContain('publickey');
            expect(logText(log)).not.toContain(PASSPHRASE);
        });

        it('is asked for three times, then left out', async () => {
            const server = await encrypted();
            const ask = type('a', 'b', 'c');

            await expect(resolve(newResolver().resolver, 'box', 2)).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable' });
            expect(ask).toHaveBeenCalledTimes(3);
            expect(server.authMethods).toEqual(['none']);
        });
    });

    describe('a prompt the user dismisses', () => {
        it('ends a password login without sending an empty password', async () => {
            const server = await serve({ authenticate: (ctx) => ctx.reject(['password', 'keyboard-interactive']) });
            home.write(hostBlock('box', server));

            await expect(resolve(newResolver().resolver, 'box', 2)).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable', message: 'The login was cancelled' });
            expect(shownInputBoxes).toHaveLength(1);
            expect(server.authMethods).toEqual(['none']);
        });

        // It used to answer the server with an empty code — a failed login, which can lock the
        // account — and then to open a password box.
        it.each([
            ['dismissed', () => Promise.resolve(undefined)],
            ['broken', () => Promise.reject(new Error('no window'))],
        ])('ends a keyboard-interactive login when it is %s: one box, no answer sent', async (_name, box) => {
            const answers: string[][] = [];
            const server = await serve({
                authenticate: (ctx) => {
                    if (ctx.method !== 'keyboard-interactive') {
                        return ctx.reject(['keyboard-interactive', 'password']);
                    }
                    ctx.prompt([{ prompt: 'Password:', echo: false }, { prompt: 'Code:', echo: false }], (given) => {
                        answers.push(given);
                        ctx.reject(['keyboard-interactive', 'password']);
                    });
                },
            });
            home.write(hostBlock('box', server, '    PreferredAuthentications keyboard-interactive,password\n'));
            const ask = vi.spyOn(mockWindow, 'showInputBox').mockImplementation(box);

            await expect(resolve(newResolver().resolver, 'box')).rejects.toMatchObject({ kind: 'TemporarilyNotAvailable', message: 'The login was cancelled' });
            await vi.waitFor(() => expect(server.open.size).toBe(0));

            expect(ask).toHaveBeenCalledTimes(1);
            expect(answers).toEqual([]);
            expect(server.authMethods).toEqual(['none', 'keyboard-interactive']);
            expect(shownMessages.error).toEqual([['Could not establish connection to "box"', { modal: true, detail: 'The login was cancelled' }, 'Close Remote', 'Retry']]);
        });
    });

    // sshd's count (auth2.c): only the first `none` and a partial success are free.
    describe('against a low MaxAuthTries', () => {
        /** `answer` accepts, or names the methods left. Hangs up, as sshd does, at the limit. */
        function counting(maxAuthTries: number, answer: (ctx: ssh2.AuthContext) => true | { left: string[]; partial?: boolean }): ServerOptions['authenticate'] {
            let failures = 0;
            let requests = 0;
            return (ctx) => {
                requests++;
                const result = answer(ctx);
                if (result === true) {
                    return ctx.accept();
                }
                if (!result.partial && (ctx.method !== 'none' || requests > 1) && ++failures >= maxAuthTries) {
                    return servers.forEach((server) => server.drop());
                }
                ctx.reject(result.left as ssh2.AuthenticationType[], result.partial);
            };
        }

        function agentWith(...keys: Array<{ private: string }>): ssh2.ParsedKey[] {
            const parsed = keys.map((key) => ssh2.utils.parseKey(key.private) as ssh2.ParsedKey);
            vi.spyOn(ssh2.OpenSSHAgent.prototype, 'getIdentities').mockImplementation((callback) => callback(undefined, parsed));
            const sign = (key: ssh2.ParsedKey, data: Buffer, options?: unknown, callback?: ssh2.SignCallback): boolean => {
                (typeof options === 'function' ? options as ssh2.SignCallback : callback)?.(undefined, key.sign(data));
                return true;
            };
            vi.spyOn(ssh2.OpenSSHAgent.prototype, 'sign').mockImplementation(sign as ssh2.OpenSSHAgent['sign']);
            return parsed;
        }

        // `AuthenticationMethods publickey,password`. ssh2 does not say which methods are left after
        // an agent key, so the password was never asked for; asking the server cost a try.
        it('asks for the second factor after an agent key, with no try to spare', async () => {
            agentWith(newKeyPair());
            let keyAccepted = false;
            const server = await serve({
                authenticate: counting(1, (ctx) => {
                    if (ctx.method === 'publickey' && !keyAccepted) {
                        if (!ctx.signature) {
                            return true; // "that key would do"
                        }
                        keyAccepted = true;
                        return { left: ['password'], partial: true };
                    }
                    return ctx.method === 'password' && keyAccepted ? true : { left: [keyAccepted ? 'password' : 'publickey'] };
                }),
            });
            home.write(hostBlock('box', server, `    IdentityAgent ${path.join(home.dir, 'agent.sock')}\n`));
            inputBoxResponses.value = 'second factor';

            await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
            expect(server.authMethods).toEqual(['none', 'publickey', 'publickey', 'password']);
        });

        it('goes on to the next agent key when a signature is turned down', async () => {
            const [, good] = agentWith(newKeyPair(), newKeyPair());
            const server = await serve({
                authenticate: counting(2, (ctx) => ctx.method === 'publickey' && (!ctx.signature || ctx.key.data.equals(good.getPublicSSH())) ? true : { left: ['publickey'] }),
            });
            home.write(hostBlock('box', server, `    IdentityAgent ${path.join(home.dir, 'agent.sock')}\n`));

            await expect(resolve(newResolver().resolver, 'box')).resolves.toBeDefined();
            expect(server.authMethods).toEqual(['none', 'publickey', 'publickey', 'publickey', 'publickey']);
        });
    });

    // A first connect is dialled again after a network failure, with the same SSHConnection.
    it.each(['box', 'behind'])('offers the only key again when the connection was reset right after it: %s', async (host) => {
        const key = newKeyPair();
        const blob = (ssh2.utils.parseKey(key.public) as ssh2.ParsedKey).getPublicSSH();
        let resets = 1;
        const routes: Record<string, number> = {};
        const server = await serve({
            routes,
            authenticate: (ctx) => {
                if (ctx.method === 'publickey' && ctx.key.data.equals(blob)) {
                    if (resets-- > 0) {
                        return server.drop('reset');
                    }
                    return ctx.accept();
                }
                ctx.reject(['publickey']);
            },
        });
        const target = await serve();
        routes[`127.0.0.1:${target.port}`] = target.port;
        home.write(hostBlock('box', server, `    IdentityFile ${home.file('id', key.private)}\n`) + hostBlock('behind', target, '    ProxyJump box\n'));
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
            const run = expect(resolve(newResolver().resolver, host)).resolves.toBeDefined();
            await vi.waitFor(() => expect(server.accepted).toBe(2), { timeout: 10_000 });
            await run;
        } finally {
            vi.useRealTimers();
        }
    });

    // The connect timeout used to run on while the user looked for their phone: the connection
    // went away under the open prompt, and a second dial put a new, empty box over it.
    describe('while the user is being asked', () => {
        const MINUTE = 60_000;
        let answer: (value: string) => void;

        beforeEach(() => {
            // Not the socket's own timers: only what the resolver schedules is under control.
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
            configOverrides.set('remote.SSH.connectTimeout', 10);
            vi.spyOn(mockWindow, 'showInputBox').mockImplementation(() => new Promise((done) => { answer = done; }));
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        const asked = () => vi.waitFor(() => expect(mockWindow.showInputBox).toHaveBeenCalledTimes(1));

        it('waits for the answer, however long it takes', async () => {
            const server = await serve({ authenticate: (ctx) => ctx.method === 'password' ? ctx.accept() : ctx.reject(['password']) });
            home.write(hostBlock('box', server));

            const run = resolve(newResolver().resolver, 'box');
            await asked();
            await vi.advanceTimersByTimeAsync(10 * MINUTE);
            answer('secret');

            await expect(run).resolves.toBeDefined();
            expect(server.accepted).toBe(1);
        });

        it('does not dial again, and ask again, when the server then goes silent', async () => {
            let passwords = 0;
            const server = await serve({
                authenticate: (ctx) => {
                    if (ctx.method === 'password') {
                        passwords++; // and never an answer
                    } else {
                        ctx.reject(['password']);
                    }
                },
            });
            home.write(hostBlock('box', server));

            const run = expect(resolve(newResolver().resolver, 'box')).rejects.toMatchObject({ message: 'Timed out while waiting for handshake' });
            await asked();
            answer('secret');
            await vi.waitFor(() => expect(passwords).toBe(1));
            await vi.advanceTimersByTimeAsync(2 * MINUTE);

            await run;
            expect(server.accepted).toBe(1);
        });
    });
});
