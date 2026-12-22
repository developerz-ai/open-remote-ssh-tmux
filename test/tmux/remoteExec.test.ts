import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeadlineError } from '../../src/common/deadline';
import { createRemoteExec, onTmuxServer, parseExitCode, wrapWithExitCode, type RawExec } from '../../src/tmux/remoteExec';

// `SSHConnection#exec` (upstream, unchanged) resolves only on stream close and surfaces no
// exit code. The tmux layer's runner adds both without touching that signature: a deadline
// around the raw call, and an exit-code marker printed by the remote shell after the command.

const MARKER_LINE = (code: number): string => `\n__rc=${code}\n`;
/** The same as the shell with pid 42 writes it, which is what follows a `__out 42`. */
const MARKER_OF_42 = (code: number): string => `\n__rc=${code} 42\n`;

afterEach(() => {
    vi.useRealTimers();
});

describe('wrapWithExitCode', () => {
    it.skipIf(process.platform === 'win32')('marks where the output starts and what the command exited with', () => {
        const { stdout, stderr } = spawnSync('sh', ['-c', wrapWithExitCode(`printf 'a;b'; echo why >&2; (exit 3)`)], { encoding: 'utf8' });
        expect(stdout).toMatch(/^\n__out (\d+)\na;b\n__rc=3 \1\n$/);
        expect(stderr).toMatch(/^\n__out \d+\nwhy\n$/);
        expect(parseExitCode(stdout)).toEqual({ stdout: 'a;b', code: 3 });
    });
});

describe('parseExitCode', () => {
    it('reads the exit code and strips the marker from stdout', () => {
        // The wrapper prints its own leading newline, so the command's trailing one survives.
        expect(parseExitCode(`one\ntwo\n${MARKER_LINE(0)}`)).toEqual({ stdout: 'one\ntwo\n', code: 0 });
    });

    it('reads a non-zero exit code', () => {
        expect(parseExitCode(`${MARKER_LINE(1)}`)).toEqual({ stdout: '', code: 1 });
    });

    it('keeps output that did not end with a newline intact', () => {
        expect(parseExitCode(`partial${MARKER_LINE(0)}`)).toEqual({ stdout: 'partial', code: 0 });
    });

    it('tolerates login-shell banner noise before the marker', () => {
        const stdout = `Welcome to host!\nLast login: today\nrow 1${MARKER_LINE(2)}`;
        expect(parseExitCode(stdout)).toEqual({ stdout: 'Welcome to host!\nLast login: today\nrow 1', code: 2 });
    });

    it('reports code undefined when the marker is missing (stdout untouched)', () => {
        expect(parseExitCode('row 1\n')).toEqual({ stdout: 'row 1\n', code: undefined });
    });

    it('ignores a marker-looking token inside a line, and one cut short', () => {
        expect(parseExitCode('__rc=0 0 1 1700000000 0\n').code).toBeUndefined();
        expect(parseExitCode('row\n__rc=1').code).toBeUndefined();
    });

    // `echo -ne '\\e[5 q'` in config.fish or ~/.bashrc prints without a newline, so it glued
    // itself to the first line of output and that line was lost to every parser.
    it('drops everything the login shell printed before the command ran', () => {
        expect(parseExitCode(`motd\n\x1b[5 q\n__out 42\n__has 0 0 \n${MARKER_OF_42(0)}`)).toEqual({ stdout: '__has 0 0 \n', code: 0 });
    });

    // `__has 1 0 __spared` cut after the 0 reads "gone". A line is evidence only when all of it
    // arrived, and without the final marker the last one may not have.
    it('drops the unfinished last line of an answer that was cut short', () => {
        expect(parseExitCode('motd\n__out 42\n__has 0 0 \n__has 1 0 ')).toEqual({ stdout: '__has 0 0 \n', code: undefined });
        expect(parseExitCode('\n__out 42\ncut sho')).toEqual({ stdout: '', code: undefined });
        expect(parseExitCode('row 1\nrow')).toEqual({ stdout: 'row 1\n', code: undefined });
    });

    // `trap 'echo bye' EXIT` in ~/.bashrc runs after our command. Requiring the marker to be
    // the last line read every answer as "unknown", i.e. no persistent terminals at all.
    it('drops what the login shell prints on its way out', () => {
        expect(parseExitCode(`\n__out 42\nrow\n${MARKER_OF_42(1)}bye\n`)).toEqual({ stdout: 'row\n', code: 1 });
    });

    it('takes the last marker when the output contains a line that looks like one', () => {
        expect(parseExitCode(`\n__out 42\nx\n__rc=0\ny${MARKER_OF_42(4)}`)).toEqual({ stdout: 'x\n__rc=0\ny', code: 4 });
    });
});

// Which tmux server a command talks to is decided by TMUX_TMPDIR. The probe says which one this
// connection uses (`TmuxCapability.tmpdir`); terminals get it through their environment, our own
// commands here. One place, so the two cannot disagree.
describe('onTmuxServer', () => {
    it('changes nothing when the connection uses the default server', () => {
        expect(onTmuxServer('tmux ls', undefined)).toBe('tmux ls');
        expect(onTmuxServer('tmux ls', {})).toBe('tmux ls');
    });

    it.skipIf(process.platform === 'win32')('runs the script with that directory, quoted, and out of any surrounding tmux', () => {
        const tmpdir = `/home/u/it's $(id) "x"`;
        const { stdout } = spawnSync('sh', ['-c', onTmuxServer(`sh -c 'printf "%s|%s" "$TMUX_TMPDIR" "$TMUX"'`, { tmpdir })], {
            encoding: 'utf8', env: { ...process.env, TMUX: '/tmp/x,1,0' },
        });
        expect(stdout).toBe(`${tmpdir}|`);
    });
});

// A folder can be called anything, line breaks included, so output can hold a line that looks like
// the status. Whole or cut short, only the shell that opened the answer can close it.
describe('parseExitCode: a status line the command itself printed', () => {
    it.each(['__rc=0', '__rc=0 41', '__out 42\n__rc=0'])('is no end of an answer that was cut short: %j', line => {
        expect(parseExitCode(`\n__out 42\nfirst\n\n${line}\nsecond\n`).code).toBeUndefined();
    });

    it('nor is one in an answer whose beginning is missing', () => {
        expect(parseExitCode('row\n\n__rc=0 42\n').code).toBeUndefined();
    });
});

describe('createRemoteExec', () => {
    it('sends every command to the server the connection uses at that moment', async () => {
        const raw = vi.fn<RawExec>(async () => ({ stdout: '', stderr: '' }));
        const servers = [undefined, { tmpdir: '/run/user/1' }];
        const exec = createRemoteExec(raw, 1000, () => servers.shift());

        await exec('tmux ls');
        await exec('tmux ls');

        expect(raw.mock.calls.map(([command]) => command)).toEqual([wrapWithExitCode('tmux ls'), wrapWithExitCode(onTmuxServer('tmux ls', { tmpdir: '/run/user/1' }))]);
    });

    it('sends the wrapped command and returns stdout, stderr and the exit code', async () => {
        const raw = vi.fn<RawExec>(async () => ({ stdout: `out${MARKER_LINE(0)}`, stderr: 'warn' }));
        const exec = createRemoteExec(raw, 1000);

        expect(await exec('tmux ls')).toEqual({ stdout: 'out', stderr: 'warn', code: 0 });
        expect(raw.mock.calls.map(([command]) => command)).toEqual([wrapWithExitCode('tmux ls')]);
    });

    // `tmux ls` in ~/.bashrc writes "no server running" to stderr, which is what tells a session
    // that is gone from one we could not ask about.
    it('keeps what the login shell wrote to stderr out of the answer', async () => {
        const stderr = 'no server running on /tmp/tmux-1/default\n\n__out 42\nerror connecting to /x (Permission denied)\n';
        const exec = createRemoteExec(async () => ({ stdout: MARKER_LINE(1), stderr }), 1000);
        expect((await exec('tmux ls')).stderr).toBe('error connecting to /x (Permission denied)\n');
    });

    it('surfaces a missing marker as code undefined (the command never reported)', async () => {
        const exec = createRemoteExec(async () => ({ stdout: '', stderr: '' }), 1000);
        expect((await exec('tmux ls')).code).toBeUndefined();
    });

    it('passes a channel failure through as a rejection', async () => {
        const exec = createRemoteExec(async () => { throw new Error('channel closed'); }, 1000);
        await expect(exec('tmux ls')).rejects.toThrow('channel closed');
    });

    it('rejects with a DeadlineError when the remote never answers', async () => {
        vi.useFakeTimers();
        const exec = createRemoteExec(() => new Promise(() => { /* never settles */ }), 8000);

        const pending = exec('tmux ls');
        const assertion = expect(pending).rejects.toBeInstanceOf(DeadlineError);
        await vi.advanceTimersByTimeAsync(8000);
        await assertion;
    });

    // On a server that limits commands one may wait for a channel. Its caller has moved on at
    // the deadline, so a kill that ran after it would hit whatever is there by then.
    it('withdraws the command at its deadline, not a moment earlier', async () => {
        vi.useFakeTimers();
        const raw = vi.fn<RawExec>(() => new Promise(() => { /* waits */ }));
        createRemoteExec(raw, 8000)('tmux ls').catch(() => undefined);
        const { signal } = raw.mock.lastCall![2]!;

        await vi.advanceTimersByTimeAsync(7999);
        expect(signal!.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signal!.aborted).toBe(true);
    });
});
