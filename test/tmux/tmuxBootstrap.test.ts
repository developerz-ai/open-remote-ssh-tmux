import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIFETIME_PROBE_COMMAND, parseLifetimeFacts, PROBE_DEADLINE_MS, probeLifetimeRisk, probeTmux } from '../../src/tmux/tmuxBootstrap';

// The capability probe is dependency-inverted: it takes an exec function (not an
// `SSHConnection`), so the whole gate is unit-testable here with no ssh2. It
// decides, per connection, whether tmux-backed terminals are available — Unix
// remote + a tmux binary new enough for the options the session model uses (floor
// 2.6). Anything else must degrade to plain upstream behaviour (hard requirement:
// never break the base SSH connect), so the Windows and no-tmux paths are the ones
// exercised most.

/** The remote command the probe issues, captured from the probe itself. */
let probeCommand = '';
beforeAll(async () => {
    await probeTmux(async command => {
        probeCommand = command;
        return { stdout: '', stderr: '' };
    });
});

/** A remote whose probe printed `stdout`, between the marks that say it ran to its end. */
const execWith = (stdout: string) => vi.fn(async () => ({ stdout: `\n__out 42\n${stdout}\n__rc=0 42\n`, stderr: '' }));

describe('probeTmux — available', () => {
    it('parses a found tmux (command -v path + version line) as available with its path', async () => {
        const exec = execWith('/usr/bin/tmux\ntmux 3.2a\n');
        expect(await probeTmux(exec)).toEqual({ available: true, version: '3.2a', path: '/usr/bin/tmux' });
    });

    it('accepts the 2.6 floor exactly', async () => {
        expect(await probeTmux(execWith('tmux 2.6'))).toEqual({ available: true, version: '2.6' });
    });

    it('accepts a newer major version', async () => {
        expect(await probeTmux(execWith('tmux 3.4'))).toEqual({ available: true, version: '3.4' });
    });

    it('asks once, in one command line every login shell passes on to POSIX sh', async () => {
        const exec = execWith('tmux 3.2a');
        await probeTmux(exec);
        expect(exec).toHaveBeenCalledTimes(1);
        expect(probeCommand).toMatch(/^sh -c '/);
        expect(probeCommand).not.toContain('\n');
    });
});

// The probe as a real `sh` runs it, over a PATH and a HOME made for the test. TMUX_TMPDIR
// points into the same directory, so no tmux server of this machine is ever looked at.
describe.skipIf(process.platform === 'win32')('probeTmux: the command itself', () => {
    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'orst-probe-'));
        mkdirSync(join(root, 'bin'));
        for (const tool of ['sh', 'awk', 'id', 'readlink', 'grep', 'ls', 'pgrep', 'mkdir', 'sleep']) {
            const found = (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, tool)).find(existsSync);
            if (found) {
                symlinkSync(found, join(root, 'bin', tool));
            }
        }
    });

    afterEach(() => rmSync(root, { recursive: true, force: true }));

    function fakeTmux(dir: string, version: string): string {
        mkdirSync(join(root, dir), { recursive: true });
        const file = join(root, dir, 'tmux');
        writeFileSync(file, `#!/bin/sh\necho 'tmux ${version}'\n`);
        chmodSync(file, 0o755);
        return file;
    }

    const probe = (env: Record<string, string> = {}, shellNoise = '') => probeTmux(async command => {
        const { stdout, stderr } = spawnSync(join(root, 'bin/sh'), ['-c', `${shellNoise}${command}`], {
            encoding: 'utf8',
            env: { PATH: join(root, 'bin'), HOME: root, TMUX_TMPDIR: root, ...env },
        });
        return { stdout, stderr };
    });

    it('finds tmux on PATH', async () => {
        const path = fakeTmux('bin', '3.4');
        expect(await probe()).toEqual({ available: true, version: '3.4', path, tmpdir: root });
    });

    // A non-login ssh command gets a short PATH: on a Mac with Homebrew, or with tmux in
    // ~/.local/bin or a nix profile, the feature was silently off ("not-installed").
    it.each(['.local/bin', '.nix-profile/bin', '.linuxbrew/bin'])('finds tmux outside PATH, in ~/%s', async dir => {
        fakeTmux(dir, '3.5a');
        expect(await probe()).toMatchObject({ available: true, version: '3.5a', path: join(root, dir, 'tmux') });
    });

    it('prefers the tmux on PATH', async () => {
        fakeTmux('.local/bin', '3.5a');
        const path = fakeTmux('bin', '3.4');
        expect(await probe()).toMatchObject({ version: '3.4', path });
    });

    // Where a terminal must look for the server: its environment comes from an interactive
    // login shell, which may set another TMUX_TMPDIR than the one these commands run with.
    it('reports the TMUX_TMPDIR the remote commands run with, and nothing when there is none', async () => {
        fakeTmux('bin', '3.4');
        const spaced = join(root, 'my  tmp');
        mkdirSync(spaced);
        expect(await probe({ TMUX_TMPDIR: spaced })).toMatchObject({ tmpdir: spaced });
        expect(await probeTmux(execWith('/usr/bin/tmux\ntmux 3.4\n'))).not.toHaveProperty('tmpdir');
    });

    // Tools that give every job a TMUX_TMPDIR of its own leave dozens of servers. Asked one after
    // the other on a busy host they used up the probe's deadline: no persistent terminals at all.
    // The clock is a fake one that moves a second whenever it is read.
    it.skipIf(process.platform !== 'linux')('gives up on other servers after two seconds, and tmux is available all the same', async () => {
        const path = fakeTmux('bin', '3.4');
        writeFileSync(path, `#!/bin/sh\n[ "$1" = -V ] && echo 'tmux 3.4' || echo asked >> '${root}/asked'\n`);
        for (const tool of ['sort', 'timeout', 'cat']) {
            symlinkSync((process.env.PATH ?? '').split(delimiter).map(dir => join(dir, tool)).find(existsSync)!, join(root, 'bin', tool));
        }
        const script = (name: string, body: string): void => {
            rmSync(join(root, 'bin', name), { force: true });
            writeFileSync(join(root, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        };
        const sockets = Array.from({ length: 3 }, (_, i) => join(root, String(i), `tmux-${process.getuid!()}`, 'default'));
        const servers = sockets.map(socket => {
            mkdirSync(join(socket, '..'), { recursive: true });
            return createServer().listen(socket);
        });
        await Promise.all(servers.map(server => server.listening || once(server, 'listening')));
        script('awk', `printf '%s\\n' ${sockets.join(' ')}`); // what it finds in /proc/net/unix
        script('date', `n=$(cat '${root}/clock' 2>/dev/null); echo $((n+1)) > '${root}/clock'; cat '${root}/clock'`);
        try {
            expect(await probe()).toEqual({ available: true, version: '3.4', path, tmpdir: root, otherServer: 'ignored' });
            expect(readFileSync(join(root, 'asked'), 'utf8').trim().split('\n')).toHaveLength(1);
        } finally {
            servers.forEach(server => server.close());
        }
    }, 20_000); // many small processes: slow on a busy machine

    it('is not misled by what the login shell prints', async () => {
        const path = fakeTmux('bin', '3.4');
        const noise = `printf 'tmux is installed here, try it\\n/etc/motd\\nno newline'; `;
        expect(await probe({}, noise)).toEqual({ available: true, version: '3.4', path, tmpdir: root });
    });
});

// A tmux server whose socket file was deleted (seen on a real host: the whole
// `/tmp/tmux-<uid>` directory vanished while the server ran on) keeps every session alive
// but unreachable. `tmux ls` then answered "no server", the reconcile pruned the window's
// sessions as dead, and the next terminal started a SECOND server — the user's running
// Claude Code sessions were orphaned, which reads exactly like "it killed my terminals".
// tmux's documented recovery is SIGUSR1: the server recreates its socket. The probe is the
// first tmux command of every connect, so it does that before anything else asks tmux.
describe('probeTmux — lost server socket', () => {
    // What it does is proven on real servers (test/integration/probe.itest.ts); these are the
    // guards a rewrite must not lose.
    it('signals one server of this user and this mount namespace, never chmod-ing a directory', () => {
        for (const guard of ['[ -S "$s" ] ||', '/proc/net/unix', '[ "$n" = 1 ] &&', 'kill -USR1 "$p"', 'pgrep -U "$(id -u)"', '/ns/mnt', '[ -O "$d" ]']) {
            expect(probeCommand).toContain(guard);
        }
        expect(probeCommand).not.toMatch(/pkill|chmod|mkdir -p/);
    });

    it('reports a recovered socket alongside the capability', async () => {
        const exec = execWith('orst-socket-recovered\n/usr/bin/tmux\ntmux 3.4\n');
        expect(await probeTmux(exec)).toEqual({ available: true, version: '3.4', path: '/usr/bin/tmux', socketRecovered: true });
    });

    it('does not report a recovery when no marker was printed', async () => {
        expect(await probeTmux(execWith('/usr/bin/tmux\ntmux 3.4\n'))).not.toHaveProperty('socketRecovered');
    });
});

// Proven on real servers in test/integration/probe.itest.ts ("TMUX_TMPDIR set in the login
// profile only"); here, what the answer means.
describe('probeTmux — terminals on another server of this user', () => {
    it('works there when the remote says so: its directory replaces the one the commands had', async () => {
        const stdout = 'orst-tmpdir /run/a\n/usr/bin/tmux\ntmux 3.4\norst-follow /home/u/my tmp\n';
        expect(await probeTmux(execWith(stdout))).toEqual({
            available: true, version: '3.4', path: '/usr/bin/tmux', tmpdir: '/home/u/my tmp', otherServer: 'followed',
        });
    });

    it('stays and says so when the remote could not decide', async () => {
        expect(await probeTmux(execWith('/usr/bin/tmux\ntmux 3.4\norst-other-ignored\n'))).toEqual({
            available: true, version: '3.4', path: '/usr/bin/tmux', otherServer: 'ignored',
        });
    });
});

describe('probeTmux — not installed', () => {
    it('reports not-installed when `command -v` fails and short-circuits (no version line)', async () => {
        expect(await probeTmux(execWith(''))).toEqual({ available: false, reason: 'not-installed' });
    });

    it('reports not-installed when only the resolved path is present but no version', async () => {
        // Defensive: tmux resolved but `tmux -V` produced nothing usable.
        expect(await probeTmux(execWith('/usr/bin/tmux'))).toEqual({ available: false, reason: 'not-installed' });
    });


    // "Not installed" is an answer; this is the lack of one. It matters: after `not-installed`
    // the layer stays off, after `unreachable` it is tried again on the next connect.
    it.each([
        ['a connection that dropped half-way', '\n__out 42\n/usr/bin/tmux\ntmux 3.'],
        ['a login shell that cannot run it', 'sh: Command not found.\n'],
        ['nothing at all', ''],
    ])('does not take %s for "not installed"', async (_what, stdout) => {
        await expect(probeTmux(async () => ({ stdout, stderr: '' }))).resolves.toEqual({ available: false, reason: 'unreachable' });
    });
});

describe('probeTmux — too old', () => {
    it('rejects a version below the 2.6 floor, keeping the reported version', async () => {
        expect(await probeTmux(execWith('tmux 2.1')))
            .toEqual({ available: false, version: '2.1', reason: 'too-old' });
    });

    it('rejects an ancient 1.x build', async () => {
        expect(await probeTmux(execWith('tmux 1.8')))
            .toEqual({ available: false, version: '1.8', reason: 'too-old' });
    });
});

describe('probeTmux — exotic build', () => {
    it('treats an unparseable version as available but version-unknown (does not punish exotic builds)', async () => {
        const result = await probeTmux(execWith('tmux master'));
        expect(result).toEqual({ available: true });
        expect(result.version).toBeUndefined();
    });

    it('still reports the resolved path for an exotic build with no comparable version', async () => {
        const exec = execWith('/opt/tmux/bin/tmux\ntmux master');
        expect(await probeTmux(exec)).toEqual({ available: true, path: '/opt/tmux/bin/tmux' });
    });
});

describe('probeTmux — resolved path', () => {
    it('captures the `command -v` path line alongside the version', async () => {
        const exec = execWith('/usr/local/bin/tmux\ntmux 3.4\n');
        expect(await probeTmux(exec)).toEqual({ available: true, version: '3.4', path: '/usr/local/bin/tmux' });
    });

    it('omits path when only the version line is present (no `command -v` line)', async () => {
        expect(await probeTmux(execWith('tmux 3.4'))).toEqual({ available: true, version: '3.4' });
    });

    it('does not mistake the `tmux <version>` line for a path (must be an absolute path)', async () => {
        const result = await probeTmux(execWith('tmux 3.2a'));
        expect(result.path).toBeUndefined();
    });

    // A login shell's rc file can print before the probe runs (`echo Welcome` in
    // ~/.bashrc, a motd). Reading only line 1 dropped the path and launched a bare `tmux`,
    // which breaks nix / ~/.local/bin installs — reproduced on the real-tmux rig.
    it('finds the path after login-shell banner lines', async () => {
        const exec = execWith('Welcome to the rig\nLast login: today\n/usr/local/bin/tmux\ntmux 3.4\n');
        expect(await probeTmux(exec)).toEqual({ available: true, version: '3.4', path: '/usr/local/bin/tmux' });
    });

    it('takes the LAST absolute-path line when a banner line also starts with /', async () => {
        const exec = execWith('/etc/motd says hi\n/home/u/.nix-profile/bin/tmux\ntmux 3.4\n');
        expect((await probeTmux(exec)).path).toBe('/home/u/.nix-profile/bin/tmux');
    });

    it('keeps a path containing spaces whole', async () => {
        const exec = execWith('/home/a b/.local/bin/tmux\r\ntmux 3.4\r\n');
        expect((await probeTmux(exec)).path).toBe('/home/a b/.local/bin/tmux');
    });

    it('ignores absolute-path lines printed after the version line', async () => {
        const exec = execWith('/usr/bin/tmux\ntmux 3.4\n/etc/logout-noise\n');
        expect((await probeTmux(exec)).path).toBe('/usr/bin/tmux');
    });
});

describe('probeTmux — version token edges', () => {
    it('accepts a lettered patch release (3.0a)', async () => {
        expect(await probeTmux(execWith('tmux 3.0a'))).toEqual({ available: true, version: '3.0a' });
    });

    it('accepts a double-digit major (10.0)', async () => {
        expect(await probeTmux(execWith('tmux 10.0'))).toEqual({ available: true, version: '10.0' });
    });

    it('accepts a prerelease token (next-3.4)', async () => {
        expect(await probeTmux(execWith('tmux next-3.4'))).toEqual({ available: true, version: 'next-3.4' });
    });
});

describe('probeTmux — platform gate', () => {
    it('short-circuits on a Windows remote without touching exec', async () => {
        const exec = execWith('tmux 3.2a');
        expect(await probeTmux(exec, 'windows')).toEqual({ available: false, reason: 'windows' });
        expect(exec).not.toHaveBeenCalled();
    });

    it('still probes when the platform is unlabelled (a Unix remote serverSetup left undefined)', async () => {
        const exec = execWith('tmux 3.2a');
        await probeTmux(exec, undefined);
        expect(exec).toHaveBeenCalledTimes(1);
    });

    it('probes an explicitly non-Windows platform', async () => {
        const exec = execWith('tmux 3.2a');
        await probeTmux(exec, 'linux');
        expect(exec).toHaveBeenCalledTimes(1);
    });
});

describe('probeTmux — unreachable (bounded, never breaks the connect)', () => {
    // `probeTmux` is awaited inside the resolver's `resolve()`, so a probe that hangs on a
    // half-dead channel would hang the base SSH connect with it. The deadline lives here,
    // in the probe itself, so no caller can forget it.
    afterEach(() => {
        vi.useRealTimers();
    });

    it('degrades to unreachable if the probe channel errors', async () => {
        const exec = vi.fn(async () => { throw new Error('channel closed'); });
        expect(await probeTmux(exec)).toEqual({ available: false, reason: 'unreachable' });
    });

    it('settles as unreachable (no throw) when the probe never answers', async () => {
        vi.useFakeTimers();
        const exec = vi.fn(() => new Promise<{ stdout: string; stderr: string }>(() => { /* hung */ }));

        const result = probeTmux(exec);
        await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS);

        await expect(result).resolves.toEqual({ available: false, reason: 'unreachable' });
    });

    it('does not give up before the deadline', async () => {
        vi.useFakeTimers();
        let answer!: (value: { stdout: string; stderr: string }) => void;
        const exec = vi.fn(() => new Promise<{ stdout: string; stderr: string }>(res => { answer = res; }));

        const result = probeTmux(exec);
        await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS - 1);
        answer(await execWith('tmux 3.4')());

        await expect(result).resolves.toEqual({ available: true, version: '3.4' });
    });

    it('uses a five-second deadline', () => {
        expect(PROBE_DEADLINE_MS).toBe(5000);
    });
});

describe('terminal lifetime facts (05 k: hosts that end a user\'s processes at logout)', () => {
    // systemd-logind with `KillUserProcesses=yes` terminates the login session's scope —
    // and the tmux server started from it — when the SSH connection closes. Every terminal
    // then dies on disconnect, silently. We only detect and warn (no wrapper).

    it('flags the risk when logind kills user processes at logout', () => {
        expect(parseLifetimeFacts('KillUserProcesses=yes\nLinger=no\n')).toEqual({ killUserProcesses: true, linger: false, lifetimeRisk: true });
    });

    it('lingering does not protect the login session scope — still a risk', () => {
        expect(parseLifetimeFacts('KillUserProcesses=yes\nLinger=yes\n').lifetimeRisk).toBe(true);
    });

    it('no risk on the common default (processes survive logout)', () => {
        expect(parseLifetimeFacts('KillUserProcesses=no\nLinger=no\n')).toEqual({ killUserProcesses: false, linger: false, lifetimeRisk: false });
    });

    it('unknown (no loginctl, a non-systemd host, garbage) is not a risk', () => {
        expect(parseLifetimeFacts('')).toEqual({ lifetimeRisk: false });
        expect(parseLifetimeFacts('Failed to connect to bus: No such file or directory')).toEqual({ lifetimeRisk: false });
        expect(parseLifetimeFacts('KillUserProcesses=maybe')).toEqual({ lifetimeRisk: false });
    });

    it('tolerates banner noise and CRLF', () => {
        expect(parseLifetimeFacts('Welcome!\r\nKillUserProcesses=yes\r\n').lifetimeRisk).toBe(true);
    });

    it('asks logind only, with every call bounded and every failure silent', () => {
        expect(LIFETIME_PROBE_COMMAND).toContain('loginctl show-session -p KillUserProcesses');
        expect(LIFETIME_PROBE_COMMAND).toContain('loginctl show-user "$(id -un)" -p Linger');
        expect(LIFETIME_PROBE_COMMAND).toContain('timeout');
        expect(LIFETIME_PROBE_COMMAND).not.toContain('\n'); // one line: a csh login shell rejects newlines
    });

    it('probeLifetimeRisk runs the command and reads its answer', async () => {
        const exec = vi.fn(async () => ({ stdout: 'KillUserProcesses=yes\nLinger=no\n', stderr: '', code: 0 }));

        expect(await probeLifetimeRisk(exec)).toMatchObject({ lifetimeRisk: true });
        expect(exec).toHaveBeenCalledWith(LIFETIME_PROBE_COMMAND);
    });

    it('probeLifetimeRisk reads a failed or rejected probe as "unknown", never throws', async () => {
        expect(await probeLifetimeRisk(vi.fn(async () => { throw new Error('deadline'); }))).toEqual({ lifetimeRisk: false });
    });
});
