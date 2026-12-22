import { spawn } from 'node:child_process';

export interface RunResult {
    status: number | null;
    stdout: string;
    stderr: string;
}

export interface RunOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    /** Written to the child's stdin, which is closed either way. */
    input?: string;
    /** Milliseconds; the child and its own children are killed and the promise rejects when it runs out. */
    timeout?: number;
}

/**
 * `spawnSync` for tests that start real tools, without blocking the worker: several cases of
 * one file can then run side by side (`it.concurrent`), and most of their time is the tool's.
 * Rejects when the child cannot be started or outlives `timeout`; any exit status resolves.
 */
export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
    const { input = '', timeout = 60_000, ...spawnOptions } = options;
    return new Promise((resolve, reject) => {
        // A process group of its own, so that a shell's children end with it: one that outlived
        // the shell would hold the output open, and `close` would never come. Windows has no
        // groups (`detached` would open a console there).
        const ownGroup = process.platform !== 'win32';
        const child = spawn(command, args, { ...spawnOptions, stdio: 'pipe', detached: ownGroup });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
        // A child that exits without reading its input closes the pipe under us.
        child.stdin.on('error', () => undefined);
        const timer = setTimeout(() => {
            try {
                process.kill(ownGroup ? -child.pid! : child.pid!, 'SIGKILL');
            }
            catch {
                // Already gone: only its output is still held open, by a process outside the group.
            }
            // Not left to `close`: a child that moved to another group still holds the output.
            child.stdout.destroy();
            child.stderr.destroy();
            reject(new Error(`${command} ${args.join(' ')} timed out after ${timeout} ms\n${stdout}${stderr}`));
        }, timeout);
        child.on('error', error => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('close', (status, signal) => {
            clearTimeout(timer);
            if (signal !== null) {
                reject(new Error(`${command} ${args.join(' ')} ended on ${signal}\n${stdout}${stderr}`));
                return;
            }
            resolve({ status, stdout, stderr });
        });
        child.stdin.end(input);
    });
}
