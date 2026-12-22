import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');

interface Run {
    status: number | null;
    output: string;
    calls: string[];
}

// bin/check is the local gate, the pre-commit hook's second half and release-it's
// `before:init`: any failing step must fail it, and be readable. A stub npm on PATH stands in
// for the steps themselves; CI and every commit run the real ones.
describe.runIf(process.platform !== 'win32')('bin/check', { timeout: 20_000 }, () => {
    let directory: string;
    let calls: string;

    /** Put an executable `#!/bin/sh` script on the PATH the scripts under test see. */
    function stub(name: string, body: string): void {
        fs.writeFileSync(path.join(directory, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bin-check-'));
        calls = path.join(directory, 'calls');
        fs.writeFileSync(calls, '');
        // Exits 3 for the command named in FAILING, 4 for the one in ALSO_FAILING.
        stub('npm', [
            'echo "$*" >> "$CALLS"',
            'echo "output of $*"',
            '[ "$*" = "$FAILING" ] && exit 3',
            '[ "$*" = "$ALSO_FAILING" ] && exit 4',
            'exit 0',
        ].join('\n'));
        stub('docker', 'exit 0');
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    function start(args: string[], env: NodeJS.ProcessEnv, checkout = root) {
        return spawn(path.join(checkout, 'bin', 'check'), args, {
            env: { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}`, CALLS: calls, ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    }

    async function run(args: string[] = [], env: NodeJS.ProcessEnv = {}, checkout = root): Promise<Run> {
        const child = start(args, env, checkout);
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        const status = await new Promise<number | null>((resolve, reject) => {
            child.on('error', reject);
            child.on('close', resolve);
        });
        return { status, output, calls: fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
    }

    it('runs compile, lint and the unit tests, and reports each', async () => {
        const { status, output, calls } = await run();

        expect(status, output).toBe(0);
        expect(calls.sort()).toEqual(['run compile:src', 'run lint', 'test']);
        expect(output).toMatch(/^ok +compile \(\d+s\)$/m);
        expect(output).toMatch(/^ok +lint \(\d+s\)$/m);
        expect(output).toMatch(/^ok +unit \(\d+s\)$/m);
        expect(output, 'a passing step\'s log is noise').not.toContain('output of');
    });

    it.each([
        ['run compile:src', 'compile'],
        ['run lint', 'lint'],
        ['test', 'unit'],
    ])('fails with the step\'s status and log, and skips the rig, when `npm %s` fails', async (command, label) => {
        const { status, output, calls } = await run(['--full'], { FAILING: command });

        expect(status).toBe(3);
        expect(output).toMatch(new RegExp(`^FAILED +${label} \\(exit 3, \\d+s\\)$`, 'm'));
        expect(output).toContain(`output of ${command}`);
        expect(calls.filter(call => call.startsWith('run test:tmux'))).toEqual([]);
    });

    it('reports every failing step in one run, and exits with the first one\'s status', async () => {
        const { status, output } = await run([], { FAILING: 'run compile:src', ALSO_FAILING: 'test' });

        expect(status).toBe(3);
        expect(output).toContain('output of run compile:src');
        expect(output).toMatch(/^FAILED +unit \(exit 4, /m);
        expect(output).toContain('output of test');
    });

    // Each stub waits for the other two, so a serial gate never gets past the first.
    it('runs the steps at the same time', async () => {
        stub('npm', [
            'echo "$*" >> "$CALLS"',
            'tries=0',
            'until [ "$(wc -l < "$CALLS")" -ge 3 ]; do',
            '  tries=$((tries + 1)); [ "$tries" -lt 250 ] || exit 9',
            '  sleep 0.02',
            'done',
        ].join('\n'));

        const { status, output } = await run();

        expect(status, output).toBe(0);
    });

    it('keeps vitest\'s counts visible, so a skipped test is not hidden by a green step', async () => {
        stub('npm', '[ "$*" = test ] && echo "      Tests  1751 passed | 1 skipped (1752)"\nexit 0');

        expect((await run()).output).toContain('Tests  1751 passed | 1 skipped (1752)');
    });

    it.each(['SIGINT', 'SIGTERM'] as const)('stops the running steps, children included, on %s', async (signal) => {
        const pidFile = path.join(directory, 'pid');
        // Like npm: the tool is a child of the process bin/check started.
        stub('npm', '[ "$*" = test ] || exit 0\nsleep 300 &\necho $! > "$PID_FILE.new"\nmv "$PID_FILE.new" "$PID_FILE"\nwait');
        const child = start([], { PID_FILE: pidFile });
        const closed = new Promise<number | null>(resolve => child.on('close', resolve));
        await expect.poll(() => fs.existsSync(pidFile), { timeout: 10_000 }).toBe(true);
        const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));

        child.kill(signal);

        expect(await closed).toBe(signal === 'SIGINT' ? 130 : 143);
        const isAlive = () => {
            try {
                return process.kill(grandchild, 0);
            } catch {
                return false;
            }
        };
        await expect.poll(isAlive, { timeout: 5_000 }).toBe(false);
    });

    // The rig skips itself, exit 0, where docker is missing. Docker can also stop after the
    // check below, while the other steps run, so the rig is told that skipping is not an option.
    it('--full runs the rig after the other steps, and does not let it skip itself', async () => {
        const { status, calls } = await run(['--full']);

        expect(status).toBe(0);
        expect(calls[calls.length - 1]).toBe('run test:tmux -- --require-docker');
        expect(calls).toHaveLength(4);
    });

    // test/rig/run.sh skips itself, exit 0, without docker: green for a rig that never ran.
    it('--full refuses to start without docker', async () => {
        stub('docker', 'exit 1');

        const { status, output, calls } = await run(['--full']);

        expect(status).toBe(1);
        expect(output).toContain('docker');
        expect(calls).toEqual([]);
    });

    it('--no-lint leaves only the lint step out', async () => {
        expect((await run(['--no-lint'])).calls.sort()).toEqual(['run compile:src', 'test']);
    });

    it('says to run bin/setup in a checkout that never installed', async () => {
        const checkout = path.join(directory, 'checkout');
        fs.cpSync(path.join(root, 'bin'), path.join(checkout, 'bin'), { recursive: true });
        fs.copyFileSync(path.join(root, '.nvmrc'), path.join(checkout, '.nvmrc'));

        const { status, output, calls } = await run([], {}, checkout);

        expect(status).toBe(1);
        expect(output).toContain('node_modules is missing; run bin/setup first');
        expect(calls).toEqual([]);
    });

    it('warns about a Node major other than .nvmrc\'s, and still runs', async () => {
        stub('node', '[ "$1" = -v ] && echo v18.0.0 || echo 18');

        const { status, output } = await run();

        expect(status, output).toBe(0);
        expect(output).toMatch(/warning: Node v18\.0\.0 is in use, but \.nvmrc pins v\d+/);
    });

    it('refuses an option it does not know, rather than running a smaller gate', async () => {
        const { status, output, calls } = await run(['--ful']);

        expect(status).toBe(2);
        expect(output).toContain('usage: bin/check');
        expect(calls).toEqual([]);
    });
});
