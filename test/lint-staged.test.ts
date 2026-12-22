import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from './support/run';

const root = path.resolve(__dirname, '..');

// Native ESM keeps this tied to the installed matcher, not a reimplemented glob.
const nativeSetup = `
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const require = createRequire(path.join(process.env.TOOLING_ROOT, 'package.json'));
const packagePath = require.resolve('lint-staged/package.json');
const lintStagedRequire = createRequire(packagePath);
const { parse } = lintStagedRequire('yaml');
const config = parse(readFileSync(path.join(process.env.TOOLING_ROOT, '.lintstagedrc.yml'), 'utf8'));
const internal = (name) => import(pathToFileURL(path.join(path.dirname(packagePath), 'lib', name)).href);
const { generateTasks } = await internal('generateTasks.js');
const files = JSON.parse(process.env.STAGED_FILES).map((file) => ({
    filepath: path.resolve(file), status: 'M',
}));
const tasks = generateTasks({ config, cwd: process.cwd(), files });
`;

async function native(script: string, files: string[], env: NodeJS.ProcessEnv = {}, cwd = root, timeout = 15000): Promise<string> {
    const result = await run(process.execPath, ['--input-type=module', '--eval', nativeSetup + script], {
        cwd,
        env: { ...process.env, ...env, TOOLING_ROOT: root, STAGED_FILES: JSON.stringify(files) },
        timeout,
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    return result.stdout;
}

function findExecutable(name: string): string | null {
    for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
        const candidate = path.join(directory, name);
        try {
            accessSync(candidate, constants.X_OK);
            return realpathSync(candidate);
        } catch {
            // Continue searching; a miss only demotes this prerequisite to optional.
        }
    }
    return null;
}

const pipxPath = findExecutable('pipx');
const python3Path = findExecutable('python3');

// The real-acquisition test needs PyPI once; an unreachable index is an
// environment gap to report, not a security-assertion failure.
async function pypiReachable(): Promise<boolean> {
    try {
        const response = await fetch('https://pypi.org/simple/', { method: 'HEAD', signal: AbortSignal.timeout(5000) });
        return response.ok;
    } catch {
        return false;
    }
}

async function runTask(pattern: string, files: string[], cwd: string, env: NodeJS.ProcessEnv, timeout = 15000): Promise<{
    failed: boolean; exitCode: number; output: string; files: string[];
}> {
    return JSON.parse(await native(`
const task = tasks.find((task) => task.pattern === ${JSON.stringify(pattern)});
const { getSpawnedTask } = await internal('getSpawnedTask.js');
const { getInitialState } = await internal('state.js');
const ctx = getInitialState();
let failed = false;
let exitCode = 0;
try {
    await getSpawnedTask({
        abortController: new AbortController(), command: task.commands,
        cwd: process.cwd(), topLevelDir: process.cwd(), isFn: false, verbose: true,
        files: task.fileList.map((file) => file.filepath),
    })(ctx);
} catch (error) {
    failed = true;
    exitCode = error.cause?.exitCode ?? null;
}
console.log(JSON.stringify({ failed, exitCode, output: ctx.output.join('\\n'), files: task.fileList.map((file) => file.filepath) }));
`, files, env, cwd, timeout));
}

interface Task {
    pattern: string;
    commands: string | string[];
    fileList: { filepath: string; status: string }[];
}

// The pre-commit harness (husky + lint-staged) is POSIX contributor tooling: these tests swap
// PATH and acquire tools (eslint shims, pipx) the way a Linux dev box does. The Linux CI job
// covers them; the Windows/macOS jobs exist to exercise the extension's own code.
//
// Concurrent: nearly all of the time is the real tools', and every case has its own directory.
describe.runIf(process.platform === 'linux').concurrent('staged tooling', { timeout: 60_000 }, () => {
    const zizmorVersion = '1.33.1';
    const eslintPattern = '*.{ts,mts,js,mjs,cjs}';
    const workflowPattern = '.github/{workflows/*.yml,actions/**/action.yml}';
    const zizmor = `pipx run --spec zizmor==${zizmorVersion} zizmor`;

    // First, because it takes longest and only so many cases run at once.
    it('acquires real zizmor with pipx and propagates an actual unsafe-workflow finding', async (ctx) => {
        const pipx = pipxPath;
        const python3 = python3Path;
        const pypi = pipx !== null && python3 !== null ? await pypiReachable() : null;
        if (pipx === null || python3 === null || pypi !== true) {
            const missing = [
                pipx === null ? 'pipx on PATH' : null,
                python3 === null ? 'python3 on PATH' : null,
                pypi === false ? 'network access to https://pypi.org/simple/' : null,
            ].filter((piece): piece is string => piece !== null);
            console.info(`Skipped real zizmor acquisition — environment lacks: ${missing.join(', ')}`);
            ctx.skip();
            return;
        }
        const directory = mkdtempSync(path.join(tmpdir(), 'staged-zizmor-'));
        try {
            const bin = path.join(directory, 'bin');
            mkdirSync(bin);
            // Only these real prerequisites are exposed: no global zizmor on PATH.
            symlinkSync(pipx, path.join(bin, 'pipx'));
            symlinkSync(python3, path.join(bin, 'python3'));
            const env = {
                PATH: bin,
                PIPX_HOME: path.join(directory, 'pipx'),
                PIPX_BIN_DIR: path.join(directory, 'apps'),
                PIPX_MAN_DIR: path.join(directory, 'man'),
                PIPX_DEFAULT_PYTHON: python3,
                XDG_CACHE_HOME: path.join(directory, 'cache'),
                PIP_CACHE_DIR: path.join(directory, 'pip-cache'),
                PIPX_USE_UV: '0',
                NO_COLOR: '1',
            };
            const output = async (command: string, args: string[], environment: NodeJS.ProcessEnv = { ...process.env, ...env }) => {
                const result = await run(command, args, { env: environment, timeout: 120000 });
                expect(result.status, result.stdout + result.stderr).toBe(0);
                return result.stdout.trim();
            };
            // pipx's own pip, which it builds once per home (5 s of an 8 s run) and is not what
            // this test is about: start from a copy of this machine's, if it has one. The home,
            // the venv and the download caches stay empty, so zizmor itself is still acquired.
            const sharedLibs = await output(pipx, ['environment', '--value', 'PIPX_SHARED_LIBS'], process.env);
            if (existsSync(sharedLibs)) {
                cpSync(sharedLibs, path.join(env.PIPX_HOME, 'shared'), { recursive: true, verbatimSymlinks: true });
            }
            const [pythonVersion, pipxVersion] = await Promise.all([output('python3', ['--version']), output('pipx', ['--version'])]);
            console.info(`Prerequisites: Node ${process.version}; Python ${pythonVersion}; pipx ${pipxVersion}`);
            // This cold-cache call must acquire the package, not find a global binary.
            console.info(`Acquired: ${await output('pipx', ['run', '--spec', `zizmor==${zizmorVersion}`, 'zizmor', '--version'])}; version exit=0`);
            const workflows = path.join(directory, '.github/workflows');
            mkdirSync(workflows, { recursive: true });
            const workflow = (command: string) => `name: probe\non: issues\npermissions: {}\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${command}\n`;
            await Promise.all(([
                ['valid', 'echo safe', true],
                ['unsafe', 'echo "${{ github.event.issue.title }}"', false],
            ] as const).map(async ([name, command, valid]) => {
                const file = `.github/workflows/${name}.yml`;
                writeFileSync(path.join(directory, file), workflow(command));
                const result = await runTask(workflowPattern, [file], directory, env, 120000);
                expect(result.files).toEqual([path.join(directory, file)]);
                expect(result.failed, result.output).toBe(!valid);
                if (valid) {
                    expect(result.exitCode, result.output).toBe(0);
                } else {
                    expect(result.exitCode, result.output).toBeGreaterThan(0);
                    expect(result.output).toContain('template-injection');
                    expect(result.output).toContain('unsafe.yml');
                }
                console.info(`Real zizmor ${name}: exit=${result.exitCode}; task failed=${result.failed}\n${result.output}`);
            }));
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 360000);

    it('sends root and nested sources, but not unrelated files, to ESLint, as strictly as `npm run lint`', async () => {
        const tasks: Task[] = JSON.parse(await native('console.log(JSON.stringify(tasks));', [
            'root.ts', 'src/tmux/nested.ts', 'vitest.config.mts', 'webpack.config.js', 'eslint.config.mjs', 'scripts/tool.cjs',
            'src/notes.md', 'README.md', '.github/workflows/check.yml',
        ]));
        const eslint = tasks.find(task => task.pattern === eslintPattern);
        expect(eslint?.commands).toBe('eslint --max-warnings 0 --no-warn-ignored');
        expect(eslint?.fileList.map(file => path.relative(root, file.filepath))).toEqual([
            'root.ts', 'src/tmux/nested.ts', 'vitest.config.mts', 'webpack.config.js', 'eslint.config.mjs', 'scripts/tool.cjs',
        ]);
        expect(tasks.find(task => task.pattern === './package.json')?.commands).toEqual(['fixpack']);
    });

    it('keeps standalone workflow lint and fix scripts on the same acquisition path', () => {
        const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
        expect(manifest.scripts['ci:lint']).toBe(`${zizmor} .`);
        expect(manifest.scripts['ci:lint:fix']).toBe(`${zizmor} . --fix=all`);
    });

    // Bumping audit.yml's ZIZMOR_VERSION to 1.33.1 is a separate gate-owner change:
    // the workflow is merge-gate config and cannot be edited from this PR. Pin the
    // local tools here, and require only that the scheduled audit still declares a
    // valid pin (test/workflows.test.ts checks that shape) until the gate owner
    // lands the matching bump.
    it('pins local zizmor to 1.33.1 while the scheduled audit keeps a valid pin', () => {
        const audit = readFileSync(path.join(root, '.github/workflows/audit.yml'), 'utf8');
        const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

        expect(manifest.scripts['ci:lint']).toBe(`${zizmor} .`);
        expect(manifest.scripts['ci:lint:fix']).toBe(`${zizmor} . --fix=all`);
        expect(/ZIZMOR_VERSION:\s*'?(\d+\.\d+\.\d+)'?/.exec(audit)?.[1]).toBeDefined();
    });

    // The stubs below are `#!/bin/sh` scripts found on PATH, which Windows cannot execute.
    const posixStubs = process.platform !== 'win32';

    it.runIf(posixStubs).each([0, 17])('appends workflow and shared-action paths and propagates stubbed pipx status %i', async (status) => {
        const directory = mkdtempSync(path.join(tmpdir(), 'staged-workflow-'));
        try {
            const argumentsFile = path.join(directory, 'arguments');
            writeFileSync(path.join(directory, 'pipx'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGUMENTS_FILE"\nexit "$CHECKER_STATUS"\n', { mode: 0o755 });
            const output = await native(`
const task = tasks.find((task) => task.pattern === ${JSON.stringify(workflowPattern)});
const { getSpawnedTask } = await internal('getSpawnedTask.js');
let failed = false;
try {
    await getSpawnedTask({
        abortController: new AbortController(), command: task.commands,
        cwd: process.cwd(), topLevelDir: process.cwd(), isFn: false,
        files: task.fileList.map((file) => file.filepath),
    })();
} catch {
    failed = true;
}
console.log(JSON.stringify({ command: task.commands, failed }));
`, ['.github/workflows/ci-pr.yml', '.github/actions/setup/action.yml', '.github/dependabot.yml', 'docs/unrelated.yml'], {
                PATH: `${directory}${path.delimiter}${process.env.PATH}`,
                ARGUMENTS_FILE: argumentsFile,
                CHECKER_STATUS: String(status),
            });
            expect(JSON.parse(output)).toEqual({ command: zizmor, failed: status !== 0 });
            expect(readFileSync(argumentsFile, 'utf8').trim().split('\n')).toEqual([
                'run', '--spec', `zizmor==${zizmorVersion}`, 'zizmor', path.resolve(root, '.github/workflows/ci-pr.yml'),
                path.resolve(root, '.github/actions/setup/action.yml'),
            ]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it.each([
        ['accepts valid code', 'export const answer = 42;\n', 0],
        ['refuses an explicit any', 'export const answer: any = 42;\n', 1],
    ] as const)('real ESLint, through the staged task runner, on a nested TypeScript file: %s', async (_case, source, status) => {
        const directory = mkdtempSync(path.join(tmpdir(), 'staged-eslint-'));
        try {
            mkdirSync(path.join(directory, 'src/tmux'), { recursive: true });
            writeFileSync(path.join(directory, 'eslint.config.mjs'),
                `export { default } from ${JSON.stringify(pathToFileURL(path.join(root, 'eslint.config.mjs')).href)};\n`);
            // `src/**` is linted with type information, so the fixture needs a project to
            // be part of, as the real `src/` is part of the root tsconfig.json.
            writeFileSync(path.join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true }, include: ['src'] }));
            writeFileSync(path.join(directory, 'src/tmux/probe.ts'), source);
            const env = { PATH: `${path.join(root, 'node_modules/.bin')}${path.delimiter}${process.env.PATH}` };

            const result = await runTask(eslintPattern, ['src/tmux/probe.ts'], directory, env, 40000);

            expect(result.files).toEqual([path.join(directory, 'src/tmux/probe.ts')]);
            expect(result.exitCode, result.output).toBe(status);
            expect(result.failed, result.output).toBe(status !== 0);
            if (status !== 0) {
                expect(result.output).toContain('@typescript-eslint/no-explicit-any');
            }
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('fails loudly when pipx is absent from the staged task PATH', async () => {
        const directory = mkdtempSync(path.join(tmpdir(), 'staged-nopipx-'));
        try {
            const bin = path.join(directory, 'bin');
            mkdirSync(bin);
            mkdirSync(path.join(directory, '.github/workflows'), { recursive: true });
            const file = '.github/workflows/probe.yml';
            writeFileSync(path.join(directory, file),
                'name: probe\non: issues\npermissions: {}\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo safe\n');
            const result = await runTask(workflowPattern, [file], directory, { PATH: bin });
            expect(result.files).toEqual([path.join(directory, file)]);
            expect(result.failed, result.output).toBe(true);
            expect(result.exitCode, result.output).not.toBe(0);
            expect(result.output).toContain('Task failed to spawn');
            console.info(`No-pipx guard: staged workflow task failed (exitCode=${result.exitCode}) with only an empty bin/ on PATH`);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    // The real hook with the real locked commitlint: `npx --no commitlint --edit` made npm 11
    // read `--edit` as its own `--editor`, so commitlint got no message and refused every commit.
    it.runIf(posixStubs).each([
        ['fix: a valid message\n', 0],
        ['not conventional\n', 1],
    ])('commit-msg hook lints the message file %j (exit %i)', async (message, status) => {
        const directory = mkdtempSync(path.join(tmpdir(), 'commit-msg-hook-'));
        try {
            const file = path.join(directory, 'COMMIT_EDITMSG');
            writeFileSync(file, message);
            const result = await run('sh', ['-e', path.join(root, '.husky/commit-msg'), file], { cwd: root });
            expect(result.status, result.stdout + result.stderr).toBe(status);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it.runIf(posixStubs).each([0, 23])('propagates stubbed checker exit %i under Husky-equivalent sh -e', async (status) => {
        const directory = mkdtempSync(path.join(tmpdir(), 'staged-hook-'));
        try {
            const calls = path.join(directory, 'calls');
            writeFileSync(path.join(directory, 'npx'), '#!/bin/sh\nprintf "npx %s\\n" "$*" >> "$CALLS"\nexit "$CHECKER_STATUS"\n', { mode: 0o755 });
            writeFileSync(path.join(directory, 'npm'), '#!/bin/sh\nprintf "npm %s\\n" "$*" >> "$CALLS"\n', { mode: 0o755 });
            const result = await run('sh', ['-e', path.join(root, '.husky/pre-commit')], {
                cwd: root,
                env: { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}`, CALLS: calls, CHECKER_STATUS: String(status) },
                timeout: 15000,
            });
            expect(result.status, result.stdout + result.stderr).toBe(status);
            const [first, ...rest] = readFileSync(calls, 'utf8').trim().split('\n');
            expect(first).toBe('npx --no lint-staged');
            // Compile and test only once lint-staged is done with the tree, and then together.
            expect(rest.sort()).toEqual(status === 0 ? ['npm run compile:src', 'npm test'] : []);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});
