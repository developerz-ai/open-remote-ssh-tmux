import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SSHConfiguration from '../../src/ssh/sshConfig';
import SSHDestination from '../../src/ssh/sshDestination';
import { currentHostKeys, currentTmuxIdentity, deriveTmuxSessionContext, sessionIdentity, workspaceIdentities } from '../../src/tmux/workspaceIdentity';
import { configOverrides, workspace as mockWorkspace } from '../mocks/vscode';
import { sshConfigSaying } from '../support/sshConfig';

// `currentTmuxSessionContext` keyed the session hash off `vscode.env.remoteName`, which is
// the remote *type* ('ssh-remote') and identical for every SSH host — so tmuxSession.ts's
// host+workspace identity collapsed to workspace-only, and the cwd fell back to a fabricated
// literal `/home/user`. `deriveTmuxSessionContext` is the pure seam: it decodes the real host
// from the `ssh-remote+<encoded-dest>` authority the resolver put on the workspace-folder URI
// (SSHDestination.parseEncoded, exactly as getRemoteWorkspaceLocationData does), and keys the
// cwd to the real folder path — no fabrication.
describe('deriveTmuxSessionContext: (host, workspace) parsed from the resolved authority', () => {
    /** Build the `ssh-remote+<hex-json>` authority VS Code carries for a resolved host. */
    function remoteFolder(hostName: string, path: string, user = 'me', port = 22) {
        const encoded = Buffer.from(JSON.stringify({ hostName, user, port })).toString('hex');
        return { scheme: 'vscode-remote', authority: `ssh-remote+${encoded}`, path };
    }

    it('parses the real hostname from the authority, never the literal "ssh-remote" type', () => {
        const ctx = deriveTmuxSessionContext(remoteFolder('prod.example.com', '/home/deploy/app'));
        expect(ctx).toEqual({ hostKey: 'prod.example.com', workspaceKey: '/home/deploy/app' });
        expect(ctx?.hostKey).not.toBe('ssh-remote'); // the bug this fixes
    });

    it('decodes an \\x-escaped (uppercase-preserving) authority form too', () => {
        // SSHDestination.toEncodedString() escapes uppercase as \xHH (M=0x4d, H=0x48);
        // parseEncoded reverses it, so we must not naively read the authority verbatim.
        const ctx = deriveTmuxSessionContext({ scheme: 'vscode-remote', authority: 'ssh-remote+\\x4dy\\x48ost', path: '/w' });
        expect(ctx?.hostKey).toBe('MyHost');
    });

    it('keys workspaceKey to the folder path (the tmux -c cwd), never a fabricated /home/user', () => {
        const ctx = deriveTmuxSessionContext(remoteFolder('h', '/srv/project'));
        expect(ctx?.workspaceKey).toBe('/srv/project');
    });

    it('gives two hosts sharing a workspace path distinct identities (host is part of the key)', () => {
        const a = deriveTmuxSessionContext(remoteFolder('host-a', '/home/me/app'));
        const b = deriveTmuxSessionContext(remoteFolder('host-b', '/home/me/app'));
        expect(a?.hostKey).toBe('host-a');
        expect(b?.hostKey).toBe('host-b');
        expect(a?.hostKey).not.toBe(b?.hostKey);
    });

    it('returns undefined with no workspace folder (empty window — nothing to key, nothing fabricated)', () => {
        expect(deriveTmuxSessionContext(undefined)).toBeUndefined();
    });

    it('returns undefined for a non-remote (local) folder', () => {
        expect(deriveTmuxSessionContext({ scheme: 'file', authority: '', path: '/local' })).toBeUndefined();
    });

    it('returns undefined for a different remote type (not ssh-remote, e.g. WSL)', () => {
        expect(deriveTmuxSessionContext({ scheme: 'vscode-remote', authority: 'wsl+Ubuntu', path: '/w' })).toBeUndefined();
    });

    it('returns undefined for an empty/undecodable host (ssh-remote+ with nothing after)', () => {
        expect(deriveTmuxSessionContext({ scheme: 'vscode-remote', authority: 'ssh-remote+', path: '/w' })).toBeUndefined();
    });
});

describe('sessionIdentity: the same target reached by alias or address is one identity', () => {
    const local = (): string => 'local';
    const identity = (dest: SSHDestination, config: Record<string, string>, before = config, folderPath = '/srv/api/') =>
        sessionIdentity({ hostKey: dest.hostname, workspaceKey: folderPath }, dest, sshConfigSaying(config, before), local);

    it('an alias resolves through HostName/User/Port to what typing the address gives', () => {
        const viaAlias = identity(new SSHDestination('myvps'), { HostName: '203.0.113.7', User: 'dev' });
        const viaAddress = identity(new SSHDestination('203.0.113.7', 'dev'), {});

        expect(viaAlias.hostKey).toBe('dev@203.0.113.7:22');
        expect(viaAddress.hostKey).toBe(viaAlias.hostKey);
    });

    it('expands %h in HostName against the host as typed, and ignores the case of a name', () => {
        expect(identity(new SSHDestination('Box'), { HostName: '%h.LAN' }).hostKey).toBe('local@box.lan:22');
    });

    it('has the canonical folder path as its key and the path as typed for the cwd', () => {
        expect(identity(new SSHDestination('h'), {})).toMatchObject({ workspaceKey: '/srv/api', cwd: '/srv/api/' });
    });

    // The resolver's own precedence (OpenSSH's): the destination beats ssh_config. Read the
    // other way round, `dev@myvps` was named after the config's user while the connection was
    // dev's, so a machine that typed `dev@203.0.113.7` never found those terminals.
    it('takes the typed user and port over the config, as the connection does', () => {
        const config = { HostName: '203.0.113.7', User: 'deploy', Port: '2222' };

        expect(identity(new SSHDestination('myvps', 'dev', 2200), config).hostKey).toBe('dev@203.0.113.7:2200');
        expect(identity(new SSHDestination('myvps'), config).hostKey).toBe('deploy@203.0.113.7:2222');
        expect(identity(new SSHDestination('h'), {}).hostKey).toBe('local@h:22');
    });

    it('evaluates the config for the user the destination names', () => {
        const asked = vi.fn((_host: string, user?: string): Record<string, string> => user === 'deploy' ? { HostName: '10.0.0.5' } : {});

        expect(sessionIdentity({ hostKey: 'web', workspaceKey: '/w' }, new SSHDestination('web', 'deploy'), sshConfigSaying(asked, {}), local).hostKey)
            .toBe('deploy@10.0.0.5:22');
        expect(asked).toHaveBeenCalledWith('web', 'deploy');
    });

    describe('and the names older versions gave its sessions are still known', () => {
        const alias = { hostKey: 'myvps', workspaceKey: '/srv/api/' };

        it('before 1.3: the alias and the path, both as typed', () => {
            expect(identity(new SSHDestination('myvps'), { HostName: '203.0.113.7', User: 'deploy' }).legacy).toEqual([alias]);
        });

        it('up to 1.5.1: the config\'s user and port, where they lost to the typed ones when connecting', () => {
            expect(identity(new SSHDestination('myvps', 'dev', 2200), { HostName: '203.0.113.7', User: 'deploy', Port: '2222' }).legacy)
                .toEqual([alias, { hostKey: 'deploy@203.0.113.7:2222', workspaceKey: '/srv/api' }]);
        });
    });
});

// 1.6 reads the SSH config as OpenSSH does (configEvaluator.ts); up to 1.5.1 nested sections were
// skipped, `web?` also matched `web`, and `Match user` never saw the user typed. A host whose
// address, user or port that changes has another identity now, and its running terminals are only
// found if the old one is still looked for. Both columns come from the real evaluations.
describe('an upgrade across the change in reading the SSH config', () => {
    const me = os.userInfo().username;
    const configSetting = 'remote.SSH.configFile';
    const resolveOnce = 'workspace-identity-resolve-once';
    // ssh-config wraps Match exec in a shell function; the current evaluator passes it as written.
    const legacyCommand = (command: string) => `main() {\n          ${command}\n        }\n        main`;
    const exitStatuses = new Map([
        ['true', 0], [legacyCommand('true'), 0],
        ['false', 1], [legacyCommand('false'), 1],
        [resolveOnce, 0], [legacyCommand(resolveOnce), 0],
    ]);
    const stubShell = () => vi.spyOn(childProcess, 'spawnSync').mockImplementation((command) => {
        const status = exitStatuses.get(command);
        if (status === undefined) {
            throw new Error(`Unexpected subprocess: ${JSON.stringify(command)}`);
        }
        const empty = Buffer.alloc(0);
        return { status, signal: null, pid: 0, stdout: empty, stderr: empty, output: [null, empty, empty] };
    });
    let shell: ReturnType<typeof stubShell>;

    beforeEach(() => {
        // Patch the actual built-in for external CommonJS and update the evaluator's ESM binding.
        shell = stubShell();
        syncBuiltinESMExports();
    });
    afterEach(() => {
        shell.mockRestore();
        syncBuiltinESMExports();
    });

    function readConfig(file: string, systemFile: string): Promise<SSHConfiguration> {
        const previous = configOverrides.get(configSetting);
        configOverrides.set(configSetting, file);
        try {
            // loadFromFS reads the setting before its first await; don't leave it set across I/O.
            return SSHConfiguration.loadFromFS(systemFile);
        } finally {
            if (previous === undefined) {
                configOverrides.delete(configSetting);
            } else {
                configOverrides.set(configSetting, previous);
            }
        }
    }

    /** `Include INC` in `config` names a file holding `included`. */
    async function loadConfig(config: string, included: string): Promise<SSHConfiguration> {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orst-identity-'));
        try {
            const include = path.join(dir, 'included');
            const file = path.join(dir, 'config');
            fs.writeFileSync(include, included);
            fs.writeFileSync(file, config.replace(/Include INC/g, () => `Include "${include.replace(/\\/g, '/')}"`));
            return await readConfig(file, path.join(dir, 'no-system-config'));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    function nameIdentities(dest: SSHDestination, parsed: SSHConfiguration) {
        const found = sessionIdentity({ hostKey: dest.hostname, workspaceKey: '/w' }, dest, parsed, () => me);
        return { now: found.hostKey, older: (found.legacy ?? []).map(({ hostKey }) => hostKey).filter(key => key !== dest.hostname) };
    }

    async function identities(typed: string, config: string, included: string) {
        const dest = SSHDestination.parse(typed);
        return nameIdentities(dest, await loadConfig(config, included));
    }

    interface Case {
        readonly what: string;
        readonly typed?: string;
        readonly config: string;
        readonly included?: string;
        /** What 1.5.1 named the sessions after, and what they are named after now. */
        readonly before: string;
        readonly now: string;
    }

    it.each<Case>([
        {
            what: 'an address included below a Host line, not seen before',
            config: 'Host web\n  Include INC\n', included: 'Host web\n  HostName 10.0.0.5\n  Port 2222\n',
            before: `${me}@web:22`, now: `${me}@10.0.0.5:2222`,
        },
        {
            what: 'the same, where a later line gave a name before',
            config: 'Host web\n  Include INC\nHost *\n  HostName %h.corp\n', included: 'Host web\n  HostName 10.0.0.5\n',
            before: `${me}@web.corp:22`, now: `${me}@10.0.0.5:22`,
        },
        {
            what: 'the port of a `web?` that is not about `web`',
            config: 'Host web?\n  Port 2222\nHost web\n  HostName 10.0.0.5\n',
            before: `${me}@10.0.0.5:2222`, now: `${me}@10.0.0.5:22`,
        },
        {
            what: 'the domain of a `web?` that is not about `web`',
            config: 'Host web?\n  HostName %h.corp\n',
            before: `${me}@web.corp:22`, now: `${me}@web:22`,
        },
        {
            what: 'an address for the user typed',
            typed: 'deploy@web', config: 'Match user deploy\n  HostName 10.0.0.5\n',
            before: 'deploy@web:22', now: 'deploy@10.0.0.5:22',
        },
        {
            // Named after the config's user, though the connection was the typed one's.
            what: 'a user typed over the one in the config',
            typed: 'deploy@web', config: 'Host web\n  HostName 10.0.0.5\n  User ops\n',
            before: 'ops@10.0.0.5:22', now: 'deploy@10.0.0.5:22',
        },
        {
            what: 'the same, with an address for the user typed',
            typed: 'deploy@web', config: 'Match user deploy\n  HostName 10.0.0.5\nHost web\n  User ops\n',
            before: 'ops@web:22', now: 'deploy@10.0.0.5:22',
        },
    ])('adopts across $what', async ({ typed = 'web', config, included = '', before, now }) => {
        expect(await identities(typed, config, included)).toEqual({ now, older: [before] });
    });

    // The command of a `Match exec` block is not run again for a name: both answers are tried.
    it.each<Case>([
        {
            what: 'its address',
            typed: 'me@web', config: 'Match host web exec "true"\n  HostName 10.0.0.5\nHost web\n  User ops\n',
            before: 'ops@10.0.0.5:22', now: 'me@10.0.0.5:22',
        },
        {
            what: 'its address, and the port typed over the one in the config',
            typed: 'web:2200', config: 'Match exec "true"\n  HostName 10.0.0.5\nHost web\n  Port 2222\n',
            before: `${me}@10.0.0.5:2222`, now: `${me}@10.0.0.5:2200`,
        },
        {
            what: 'its user, over the one typed',
            typed: 'me@web', config: 'Match originalhost web !exec "false"\n  User ops\n  Port 2222\n',
            before: 'ops@web:2222', now: 'me@web:2222',
        },
        {
            what: 'its command failing',
            typed: 'me@web', config: 'Match exec "false"\n  HostName 10.0.0.9\nHost web\n  User ops\n',
            before: 'ops@web:22', now: 'me@web:22',
        },
    ])('looks for the name after a `Match exec` block too: $what', async ({ typed = 'web', config, before, now }) => {
        const found = await identities(typed, config, '');
        expect(found.now).toBe(now);
        expect(found.older).toContain(before);
    });

    // Without such a block the old reading is known, and a made-up name could be another entry's.
    it('looks for no name that 1.5.1 cannot have given', async () => {
        expect((await identities('web:2200', 'Host web\n  Include INC\n', 'Host web\n  HostName 10.0.0.5\n  Port 2222\n')).older)
            .toEqual([`${me}@web:2200`]);
    });

    /**
     * Everything together: random configs, each read by 1.5.1's own rules (ssh-config's
     * `compute()` with the commands run, the config's user and port first) and by today's.
     * Wherever 1.5.1 connected to the same account, its name is found, or the reason why not is
     * one of the two known ones.
     */
    it('finds the 1.5.1 name of random configs, except in the known cases', async () => {
        let seed = 20261222;
        const random = (n: number): number => {
            seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
            return Math.floor((seed / 0x80000000) * n);
        };
        const pick = <T>(...of: T[]): T => of[random(of.length)];
        const block = (): string => {
            const head = pick('Host web', 'Host web?', 'Host w*', 'Host *', 'Host db web', 'Host * !web', 'Match user deploy', `Match user ${me}`,
                'Match host web', 'Match host 10.0.0.5', 'Match all', 'Match originalhost web', 'Match exec "true"', 'Match host web exec "true"', 'Match exec "false"');
            const lines = [pick('HostName 10.0.0.5', 'HostName 10.0.0.9', 'HostName %h.corp', 'HostName WEB'), pick('User ops', 'User deploy', `User ${me}`), pick('Port 2222', 'Port 22')];
            return [head, ...lines.filter(() => random(3) === 0), ...(random(4) === 0 ? ['Include INC'] : [])].join('\n  ');
        };
        const counts = { same: 0, adopted: 0, otherAddress: 0, commandsDiffer: 0 };

        for (let run = 0; run < 100; run++) {
            const typed = pick('web', 'web', 'deploy@web', 'web:2200', 'deploy@web:2200');
            const text = Array.from({ length: 1 + random(4) }, block).join('\n') + '\n';
            const included = `${block().replace(/\n {2}Include INC/, '')}\n`;
            const dest = SSHDestination.parse(typed);
            const parsed = await loadConfig(text, included);
            const { now, older } = nameIdentities(dest, parsed);
            const { HostName, User, Port } = parsed['sshConfig'].compute(dest.hostname);
            if (Array.isArray(HostName) || Array.isArray(User) || Array.isArray(Port)) {
                throw new Error('Expected scalar legacy HostName, User and Port');
            }
            const address = (HostName ?? '%h').replace(/%h/g, dest.hostname).toLowerCase();
            const before = `${User ?? dest.user ?? me}@${address}:${Port ?? dest.port ?? 22}`;
            const what = `${typed} in\n${text.replace(/INC/g, `{ ${included} }`)}was ${before}, is ${[now, ...older].join(', ')}`;

            const account = (key: string): string => key.split(/[@:]/)[1];
            if (before === now) {
                counts.same++;
            } else if (older.includes(before)) {
                counts.adopted++;
            } else if (address !== account(now) && /^10\./.test(address)) {
                counts.otherAddress++; // a fixed address, which may be another entry's by now
            } else {
                // One command succeeded and another one did not.
                expect(text, what).toMatch(/exec "true"/);
                expect(text, what).toMatch(/exec "false"/);
                counts.commandsDiffer++;
            }
        }

        // Not vacuous, and the known gaps stay the exception.
        expect(counts.adopted).toBeGreaterThan(20);
        expect(counts.commandsDiffer).toBeLessThan(5);
        // Both evaluators exercised both outcomes through the spy, not a platform shell.
        const commands = new Set(shell.mock.calls.map(([command]) => command));
        expect(commands).toEqual(new Set(['true', 'false', legacyCommand('true'), legacyCommand('false')]));
    });

    // The old address is a fixed one that this host does not have any more, and that another
    // entry has: `web1` is `me@10.0.0.9:22` today. On a machine with both addresses `web` would
    // take the terminals of `web1`. A new name, once, is the smaller loss.
    it.each<Case>([
        {
            what: 'the address of a `web?` that is not about `web`',
            config: 'Host web?\n  HostName 10.0.0.9\nHost web\n  HostName 10.0.0.5\n',
            before: `${me}@10.0.0.9:22`, now: `${me}@10.0.0.5:22`,
        },
        {
            what: 'an address meant for another user than the one typed',
            typed: 'deploy@web', config: `Match user ${me}\n  HostName 10.0.0.9\n`,
            before: 'deploy@10.0.0.9:22', now: 'deploy@web:22',
        },
    ])('does not adopt across $what', async ({ typed = 'web', config, included = '', now }) => {
        expect(await identities(typed, config, included)).toEqual({ now, older: [] });
    });

    // Another account has a tmux server of its own: the old name is looked for, and is not there.
    it('a user that changed cannot be bridged, whatever is looked for', async () => {
        expect(await identities('web', 'Host *\n  Include INC\n', 'Host web\n  User deploy\n'))
            .toEqual({ now: 'deploy@web:22', older: [`${me}@web:22`] });
    });

    it('looks for nothing more where both readings agree', async () => {
        expect(await identities('web', 'Host web\n  HostName 10.0.0.5\n', '')).toEqual({ now: `${me}@10.0.0.5:22`, older: [] });
    });

    // 1.5.1 ran the command too, but only to name sessions it is not run once more. That matters
    // only where the reading ALSO changed: this address is the same in both, so nothing is lost.
    it('never runs a `Match exec` command for the old reading', async () => {
        // Start the next load before the first can read from disk. With a shared config path,
        // both loads could read the command fixture and run its command.
        const [withoutCommand, found] = await Promise.all([
            identities('web', 'Host web\n  HostName 10.0.0.9\n', ''),
            identities('web', `Match exec "${resolveOnce}"\n  HostName 10.0.0.5\n`, ''),
        ]);

        expect(shell.mock.calls).toEqual([[resolveOnce, { shell: true }]]);
        expect(withoutCommand.now).toBe(`${me}@10.0.0.9:22`);
        expect(found.now).toBe(`${me}@10.0.0.5:22`);
    });
});

describe('currentTmuxIdentity: this window, from its folder and the SSH config', () => {
    afterEach(() => {
        mockWorkspace.workspaceFolders = undefined;
        vi.restoreAllMocks();
    });
    const log = { trace: vi.fn() };
    const open = (authority: string): void => {
        mockWorkspace.workspaceFolders = [{ uri: { scheme: 'vscode-remote', authority, path: '/w' } }];
    };

    it('resolves the open folder\'s host through the config', async () => {
        open('ssh-remote+me@box');
        vi.spyOn(SSHConfiguration, 'loadFromFS').mockResolvedValue(sshConfigSaying({ HostName: '10.0.0.5' }));

        expect(await currentTmuxIdentity(log)).toMatchObject({ hostKey: 'me@10.0.0.5:22', workspaceKey: '/w' });
    });

    // The config may have been edited since, and reading it again would run its Match exec commands.
    it('goes by the host the window is connected to, not by what the config says now', async () => {
        open('ssh-remote+me@box');
        const getHostConfiguration = vi.fn(() => ({ HostName: '10.0.0.6' }));
        vi.spyOn(SSHConfiguration, 'loadFromFS').mockResolvedValue(Object.assign(sshConfigSaying({}), { getHostConfiguration }));
        const target = { hostName: '10.0.0.5', user: 'me', port: 22 };

        expect(await currentTmuxIdentity(log, target)).toMatchObject({ hostKey: 'me@10.0.0.5:22', legacy: [{ hostKey: 'box' }, { hostKey: 'me@box:22' }] });
        expect(await currentHostKeys('ssh-remote+me@box', log, target)).toEqual(['me@10.0.0.5:22', 'box', 'me@box:22']);
        expect(getHostConfiguration).not.toHaveBeenCalled();
    });

    it('falls back to the destination as typed when the config cannot be read', async () => {
        open('ssh-remote+me@box');
        vi.spyOn(SSHConfiguration, 'loadFromFS').mockRejectedValue(new Error('EACCES'));

        expect(await currentTmuxIdentity(log)).toMatchObject({ hostKey: 'me@box:22' });
        expect(log.trace).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
    });

    it('knows the host\'s keys without any folder', async () => {
        vi.spyOn(SSHConfiguration, 'loadFromFS').mockResolvedValue(sshConfigSaying({ HostName: '10.0.0.5' }));

        expect(await currentHostKeys('ssh-remote+me@box', log)).toEqual(['me@10.0.0.5:22', 'box']);
        expect(await currentHostKeys('wsl+Ubuntu', log)).toEqual([]);
    });

    it('is undefined without a folder of ours', async () => {
        expect(await currentTmuxIdentity(log)).toBeUndefined();
        open('wsl+Ubuntu');
        expect(await currentTmuxIdentity(log)).toBeUndefined();
    });
});

describe('workspaceIdentities: every name this workspace\'s sessions may carry', () => {
    const canonical = { hostKey: 'dev@h:22', workspaceKey: '/w' };

    it('is the canonical one plus the older ones still to be adopted', () => {
        const legacy = { hostKey: 'h', workspaceKey: '/w/' };
        const older = { hostKey: 'dev@h.lan:22', workspaceKey: '/w' };
        expect(workspaceIdentities({ ...canonical, cwd: '/w/', legacy: [legacy, older] })).toEqual([canonical, legacy, older]);
    });

    it('is just the canonical one when there is no older one', () => {
        expect(workspaceIdentities({ ...canonical, cwd: '/w' })).toEqual([canonical]);
    });
});
