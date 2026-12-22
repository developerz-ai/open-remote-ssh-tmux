import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from './run';

describe('run', () => {
    const node = (script: string) => ['-e', script];

    it('resolves with the exit status and both outputs', async () => {
        await expect(run(process.execPath, node('process.stdin.pipe(process.stdout); console.error("err"); process.exitCode = 3'), { input: 'in' }))
            .resolves.toEqual({ status: 3, stdout: 'in', stderr: 'err\n' });
    });

    it('rejects when the command does not exist', async () => {
        await expect(run('no-such-command-here', [])).rejects.toThrow(/ENOENT/);
    });
});

// A shell script, and process groups: neither exists on Windows.
describe.runIf(process.platform !== 'win32')('run, out of time', () => {
    let directory: string;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'run-timeout-'));
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
        vi.useRealTimers();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    // Killing the shell alone left its child holding the output pipes: they never closed, so the
    // promise never settled, the test hung until its own limit, and the child lived on.
    it('rejects, and ends the command\'s children with it', async () => {
        const pidFile = path.join(directory, 'pid');
        const result = run('sh', ['-c', `echo started; sleep 300 & echo $! > "${pidFile}.new"; mv "${pidFile}.new" "${pidFile}"; wait`], { timeout: 5_000 });
        const rejection = expect(result).rejects.toThrow(/timed out after 5000 ms[^]*started/);
        await expect.poll(() => fs.existsSync(pidFile), { timeout: 10_000 }).toBe(true);
        const child = Number(fs.readFileSync(pidFile, 'utf8'));
        // `started` is in the pipe by now; one turn of the event loop reads it.
        await new Promise(resolve => setImmediate(() => setImmediate(resolve)));

        vi.advanceTimersByTime(5_000);

        await rejection;
        const isAlive = () => {
            try {
                return process.kill(child, 0);
            } catch {
                return false;
            }
        };
        await expect.poll(isAlive, { timeout: 5_000 }).toBe(false);
    }, 20_000);

    // `setsid` leaves the group, so nothing here can end that process; the caller is still told.
    it.runIf(process.platform === 'linux')('rejects when the command is gone and only an escaped process holds its output', async () => {
        const pidFile = path.join(directory, 'pid');
        const result = run('sh', ['-c', `setsid sh -c 'echo $$ > "${pidFile}.new"; mv "${pidFile}.new" "${pidFile}"; exec sleep 300' &`], { timeout: 5_000 });
        const rejection = expect(result).rejects.toThrow(/timed out after 5000 ms/);
        await expect.poll(() => fs.existsSync(pidFile), { timeout: 10_000 }).toBe(true);

        vi.advanceTimersByTime(5_000);

        await rejection;
        process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
    }, 20_000);
});
