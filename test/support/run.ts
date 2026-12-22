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
    /** Milliseconds; the child is killed and the promise rejects when it runs out. */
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
        const child = spawn(command, args, { ...spawnOptions, stdio: 'pipe', timeout, killSignal: 'SIGKILL' });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
        // A child that exits without reading its input closes the pipe under us.
        child.stdin.on('error', () => undefined);
        child.on('error', reject);
        child.on('close', (status, signal) => {
            if (signal !== null) {
                reject(new Error(`${command} ${args.join(' ')} ended on ${signal}\n${stdout}${stderr}`));
                return;
            }
            resolve({ status, stdout, stderr });
        });
        child.stdin.end(input);
    });
}
