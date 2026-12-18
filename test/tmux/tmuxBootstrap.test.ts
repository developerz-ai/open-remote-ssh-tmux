import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIFETIME_PROBE_COMMAND, parseLifetimeFacts, PROBE_DEADLINE_MS, probeLifetimeRisk, probeTmux } from '../../src/tmux/tmuxBootstrap';

// The capability probe is dependency-inverted: it takes an exec function (not an
// `SSHConnection`), so the whole gate is unit-testable here with no ssh2. It
// decides, per connection, whether tmux-backed terminals are available — Unix
// remote + a tmux binary new enough for the options the session model uses (floor
// 2.6). Anything else must degrade to plain upstream behaviour (hard requirement:
// never break the base SSH connect), so the Windows and no-tmux paths are the ones
// exercised most.

/** Exact remote command the probe issues — pinned so a change is visible (it runs
 * on the remote via a shell; this is security-relevant surface). Wrapped in
 * `sh -c '…'` so it runs under POSIX sh even when the remote login shell is
 * csh/tcsh (which choke on `command -v` and POSIX `&&`). */
const PROBE_COMMAND = 'sh -c \'d="${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"; s="$d/default"; [ -S "$s" ] || { p=; r=; n=0; '
    + 'for i in $(S="$s" awk "BEGIN { s = ENVIRON[\\"S\\"]; gsub(\\"/+\\", \\"/\\", s) } NF >= 8 { p = \\$0; sub(\\"^[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ \\", \\"\\", p); gsub(\\"/+\\", \\"/\\", p) } NF >= 8 && \\$4 == \\"00010000\\" && p == s {print \\$7}" /proc/net/unix 2>/dev/null); do '
    + 'for q in $(pgrep -U "$(id -u)" -x "tmux: server" 2>/dev/null); do '
    + 'ls -l "/proc/$q/fd" 2>/dev/null | grep -q "socket:\\[$i\\]" && p=$q && n=$((n+1)); done; done; '
    + '[ "$n" = 1 ] && { [ -d "$d" ] || mkdir -m 700 "$d" || [ -d "$d" ]; } && { [ -S "$s" ] || { kill -USR1 "$p" && r=1; }; } && k=0 '
    + '&& until [ -S "$s" ] || [ $k -ge 20 ]; do sleep 0.1; k=$((k+1)); done; '
    + '[ "$r" = 1 ] && [ -S "$s" ] && echo orst-socket-recovered; }; command -v tmux && tmux -V\'';

/** A canned exec that resolves with the given stdout (stderr empty). */
const execWith = (stdout: string) => vi.fn(async () => ({ stdout, stderr: '' }));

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

    it('issues exactly the pinned probe command, once', async () => {
        const exec = execWith('tmux 3.2a');
        await probeTmux(exec);
        expect(exec).toHaveBeenCalledTimes(1);
        expect(exec).toHaveBeenCalledWith(PROBE_COMMAND);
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
    it('signals only the one server listening on the missing default socket, never chmod-ing a directory', () => {
        expect(PROBE_COMMAND).toContain('[ -S "$s" ] ||');
        expect(PROBE_COMMAND).toContain('/proc/net/unix');
        expect(PROBE_COMMAND).toContain('[ "$n" = 1 ] &&');
        expect(PROBE_COMMAND).toContain('kill -USR1 "$p"');
        expect(PROBE_COMMAND).not.toContain('pkill');
        expect(PROBE_COMMAND).not.toContain('chmod');
        expect(PROBE_COMMAND).not.toContain('mkdir -p');
    });

    it('stays one line with no history-expansion character, so csh login shells accept it', () => {
        expect(PROBE_COMMAND).not.toContain('\n');
        expect(PROBE_COMMAND).not.toContain('!');
    });

    it('reports a recovered socket alongside the capability', async () => {
        const exec = execWith('orst-socket-recovered\n/usr/bin/tmux\ntmux 3.4\n');
        expect(await probeTmux(exec)).toEqual({ available: true, version: '3.4', path: '/usr/bin/tmux', socketRecovered: true });
    });

    it('does not report a recovery when no marker was printed', async () => {
        expect(await probeTmux(execWith('/usr/bin/tmux\ntmux 3.4\n'))).not.toHaveProperty('socketRecovered');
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


    it('degrades (no throw) on a csh-style failure — error on stderr, empty stdout', async () => {
        // A csh/tcsh login shell that still choked on the probe: its complaint on
        // stderr, nothing usable on stdout. Must resolve unavailable, never throw.
        const exec = vi.fn(async () => ({ stdout: '', stderr: 'command: Command not found.' }));
        await expect(probeTmux(exec)).resolves.toEqual({ available: false, reason: 'not-installed' });
    });

    it('degrades when csh writes its error to stdout (no path, no version line)', async () => {
        const exec = execWith('command: Command not found.\ntmux: Command not found.');
        expect(await probeTmux(exec)).toEqual({ available: false, reason: 'not-installed' });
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
        answer({ stdout: 'tmux 3.4', stderr: '' });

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
