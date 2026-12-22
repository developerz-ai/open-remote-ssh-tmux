import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configOverrides } from '../mocks/vscode';
import SSHConfiguration, { sendEnvVariables } from '../../src/ssh/sshConfig';

// What a config says about a host, file to answer. Every expectation here is what
// `ssh -G -F <config> <host>` prints (OpenSSH 9.6) for the same files.
describe('evaluating an ssh_config', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ssh-config-eval-'));
    });

    afterEach(async () => {
        configOverrides.clear();
        await fs.promises.rm(dir, { recursive: true, force: true });
    });

    /** Load `files` (name → content; `@` is their directory), starting from the one named `config`. */
    async function load(files: Record<string, string>): Promise<SSHConfiguration> {
        const root = dir.replace(/\\/g, '/');
        for (const [name, content] of Object.entries(files)) {
            const file = path.join(dir, name);
            await fs.promises.mkdir(path.dirname(file), { recursive: true });
            await fs.promises.writeFile(file, content.replace(/@/g, root));
        }
        configOverrides.set('remote.SSH.configFile', path.join(dir, 'config'));
        return SSHConfiguration.loadFromFS(path.join(dir, 'no-system-config'));
    }

    // ssh_config has no end-of-block, so an `Include` at the end of a file belongs to its last
    // `Host` or `Match`. The hosts it brought in were neither listed nor applied: `web1` was
    // dialled literally, as the local user (upstream #332, #340).
    describe('an Include below a Host or Match line', () => {
        const web1 = 'Host web1\n  HostName 10.0.0.1\n  User deploy\n';

        it.each(['Host *', 'Match all'])('applies the hosts it brings in, under %s', async (block) => {
            const config = await load({
                config: `${block}\n  ServerAliveInterval 30\nInclude @/conf.d/*\n`,
                'conf.d/web': web1,
            });

            expect(config.getHostConfiguration('web1')).toMatchObject({ HostName: '10.0.0.1', User: 'deploy', ServerAliveInterval: '30' });
            expect(config.getDisplayConfiguration('web1')).toMatchObject({ HostName: '10.0.0.1', User: 'deploy' });
            expect(config.getAllConfiguredHosts()).toEqual(['web1']);
        });

        it('applies them only where the enclosing block matches, but lists them all the same', async () => {
            const config = await load({
                config: 'Host work-*\n  Include @/work\nHost *\n  Port 2222\n',
                work: 'Host work-db\n  User dba\nHost *\n  ProxyJump work-gate\n',
            });

            expect(config.getHostConfiguration('work-db')).toMatchObject({ User: 'dba', ProxyJump: 'work-gate', Port: '2222' });
            expect(config.getHostConfiguration('home')).toEqual({ Port: '2222' });
            expect(config.getAllConfiguredHosts()).toEqual(['work-db']);
        });

        it('goes on with the enclosing block after the included file, whatever that ended with', async () => {
            const config = await load({ config: 'Match host web1\n  Include @/other\n  Port 2222\n', other: 'Host other\n  Port 1\n' });

            expect(config.getHostConfiguration('web1')['Port']).toBe('2222');
        });

        it('decides once whether the block matches, even if a HostName inside changes the answer', async () => {
            const config = await load({
                config: 'Match host web1\n  Include @/web\n  Port 2222\n',
                web: 'Host web1\n  HostName 10.0.0.1\n',
            });

            expect(config.getHostConfiguration('web1')).toMatchObject({ HostName: '10.0.0.1', Port: '2222' });
        });
    });

    // glob(3) sorts and npm's glob does not. The first value wins, so the order on disk chose
    // which of `10-work` and `90-defaults` counted.
    it('reads the files of an Include pattern in name order', async () => {
        const names = Array.from({ length: 30 }, (_, i) => String(i).padStart(2, '0'));
        const files = Object.fromEntries([...names].reverse().map((name) => [`conf.d/${name}`, `Host host${name}\n\nHost *\n  Port 22${name}\n`]));
        const config = await load({ config: 'Include @/conf.d/*\n', ...files });

        expect(config.getHostConfiguration('x')['Port']).toBe('2200');
        expect(config.getAllConfiguredHosts()).toEqual(names.map((name) => `host${name}`));
    });

    // `conf.d/*` with an `old/` in it: reading the directory threw, and with it every connect.
    it('ignores a directory that an Include pattern matches', async () => {
        const config = await load({ config: 'Include @/conf.d/*\n', 'conf.d/a': 'Host a\n  Port 2201\n', 'conf.d/old/b': 'Host b\n' });

        expect(config.getHostConfiguration('a')['Port']).toBe('2201');
        expect(config.getAllConfiguredHosts()).toEqual(['a']);
    });

    it('reads a file with a byte order mark and CRLF line ends', async () => {
        const config = await load({ config: '\ufeffHost a\r\n  HostName a.example\r\n  User bob\r\n' });

        expect(config.getHostConfiguration('a')).toMatchObject({ HostName: 'a.example', User: 'bob' });
    });

    describe('matching', () => {
        it('takes ? for exactly one character, and a comma in Host literally', async () => {
            const config = await load({ config: 'Host web?\n  Port 2201\nHost a,web\n  Port 2202\nHost *\n  Port 2203\n' });

            expect(config.getHostConfiguration('web1')['Port']).toBe('2201');
            expect(config.getHostConfiguration('web')['Port']).toBe('2203');
        });

        it('lets a negated pattern veto the whole Host line', async () => {
            const config = await load({ config: 'Host *.corp !gate.corp\n  ProxyJump gate.corp\n' });

            expect(config.getHostConfiguration('db.corp')['ProxyJump']).toBe('gate.corp');
            expect(config.getHostConfiguration('gate.corp')['ProxyJump']).toBeUndefined();
        });

        it('compares Match host with the HostName so far, %h expanded', async () => {
            const config = await load({ config: 'Host web\n  HostName %h.corp\nMatch host *.corp\n  User corp\nMatch originalhost web !host web\n  Port 2222\n' });

            expect(config.getHostConfiguration('web')).toMatchObject({ User: 'corp', Port: '2222' });
        });

        // `admin@box` read the blocks of the config's (or the local) user.
        it('compares Match user with the user the destination names', async () => {
            const config = await load({ config: 'Match user admin\n  Port 2222\nHost *\n  User bob\nMatch user bob\n  Port 2223\n' });

            expect(config.getHostConfiguration('box', 'admin')).toMatchObject({ User: 'admin', Port: '2222' });
            expect(config.getHostConfiguration('box')).toMatchObject({ User: 'bob', Port: '2223' });
        });

        it('reads the file again for Match final, with the HostName settled by then', async () => {
            const config = await load({ config: 'Host web\n  HostName web.corp\nHost *.corp\n  User corp\nMatch final host *.corp\n  Port 2222\n  HostName late\n  IdentityFile ~/a\nHost *\n  IdentityFile ~/a\n' });

            expect(config.getHostConfiguration('web')).toMatchObject({ HostName: 'web.corp', User: 'corp', Port: '2222', IdentityFile: ['~/a'] });
        });

        it('never matches a criterion it cannot evaluate, negated or not', async () => {
            const config = await load({ config: 'Match tagged x\n  Port 1\nMatch !tagged x\n  Port 2\n' });

            expect(config.getHostConfiguration('web')['Port']).toBeUndefined();
        });

        it.skipIf(process.platform === 'win32')('does not run a Match exec command guarded by a criterion that failed', async () => {
            const config = await load({ config: 'Match host other exec "touch @/ran"\n  Port 1\nMatch host web exec "test ! -e @/ran"\n  Port 2\n' });

            expect(config.getHostConfiguration('web')['Port']).toBe('2');
        });

        // The host name can come from a link. It must never become part of a shell command.
        it.skipIf(process.platform === 'win32')('hands a Match exec command to the shell as written, without the host name', async () => {
            const config = await load({ config: 'Match exec "echo %h %n %r > @/ran"\n  Port 2222\n' });

            config.getHostConfiguration('$(touch pwned)');

            expect(await fs.promises.readFile(path.join(dir, 'ran'), 'utf8')).toBe('%h %n %r\n');
        });
    });

    it('does not list the names systemd\'s ssh_config fragment declares for its proxy', async () => {
        const config = await load({ config: 'Host .host machine/.host\n  ProxyCommand x\nHost unix/* vsock/*\n  ProxyCommand y\nHost real.host\n' });

        expect(config.getAllConfiguredHosts()).toEqual(['real.host']);
    });

    describe('SendEnv', () => {
        it('adds up over all blocks, and takes back what a -pattern matches', async () => {
            const config = await load({ config: 'Host web\n  sendenv LANG LC_*\n  SendEnv -LA*\nHost *\n  SendEnv EDITOR LANG\n' });

            expect(config.getHostConfiguration('web')['SendEnv']).toEqual(['LC_*', 'EDITOR', 'LANG']);
            expect(config.getHostConfiguration('db')['SendEnv']).toEqual(['EDITOR', 'LANG']);
        });

        it('takes back a pattern by its text, not variables from inside it', async () => {
            const config = await load({ config: 'SendEnv LC_* LANG\nSendEnv -LC_ALL -LANG\n' });

            expect(config.getHostConfiguration('web')['SendEnv']).toEqual(['LC_*']);
        });

        it('names the local variables to send', () => {
            const env = { LANG: 'C', LC_ALL: 'x', LC_TIME: '', LCX: 'no', AB: '1', A: 'no', SECRET: 'no', GONE: undefined };

            expect(sendEnvVariables(['LANG', 'LC_*', 'A?', 'GONE'], env)).toEqual({ LANG: 'C', LC_ALL: 'x', LC_TIME: '', AB: '1' });
            expect(sendEnvVariables('LANG', env)).toEqual({ LANG: 'C' });
            expect(sendEnvVariables([], env)).toEqual({});
            expect(sendEnvVariables(undefined, env)).toEqual({});
        });
    });
});
