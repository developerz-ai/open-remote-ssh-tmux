import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

// Release-gate contract: the workflows and release config are what decide
// whether an untested or mis-versioned build can ship. These tests read the
// real files (no fixture copies), so a gate quietly dropped from a workflow
// fails here instead of at the next release.

const root = path.resolve(__dirname, '..');
const workflowsDir = path.join(root, '.github', 'workflows');
const vsixGuardPath = path.join(root, '.github', 'scripts', 'check-vsix-contents.js');

interface VsixGuardModule {
    whitelistPatterns(vscodeignore: string): string[];
    compareEntries(entries: string[], patterns: string[]): { unexpected: string[]; missing: string[] };
}

// A plain CommonJS script (package.json declares no "type"), loaded the same
// way publish-node-engines.test.ts loads the packaging-Node guard.
const nodeRequire = createRequire(__filename);
const vsixGuard = nodeRequire(vsixGuardPath) as VsixGuardModule;

interface ChangelogModule {
    changelogBody(contents: string, version: string): string | undefined;
}

const changelogScript = nodeRequire(path.join(root, '.github', 'scripts', 'get-changelog.js')) as ChangelogModule;

interface PackageJson {
    version: string;
    license?: string;
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
}

interface LockEntry {
    bin?: Record<string, string> | string;
}

function readPackageJson(): PackageJson {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as PackageJson;
}

function readWorkflow(name: string): string {
    return fs.readFileSync(path.join(workflowsDir, name), 'utf8');
}

const workflowNames = fs.readdirSync(workflowsDir).filter(name => /\.ya?ml$/.test(name));

function read(relative: string): string {
    return fs.readFileSync(path.join(root, relative), 'utf8');
}

/**
 * Everything a runner executes for us, repo-relative: the workflows, the composite actions
 * they share and the scripts both call. A rule that only read the workflows would stop
 * holding for a step the moment it moved into an action.
 */
const ciFiles = [
    ...workflowNames.map(name => `.github/workflows/${name}`),
    ...fs.readdirSync(path.join(root, '.github', 'actions')).map(name => `.github/actions/${name}/action.yml`),
    ...fs.readdirSync(path.join(root, '.github', 'scripts')).filter(name => name.endsWith('.sh')).map(name => `.github/scripts/${name}`),
];

/** The steps of a workflow job or composite action, each from its `- name:` line on. */
function stepsOf(contents: string): string[] {
    return contents.split(/^ +- (?=(?:name|uses): )/m).slice(1);
}

/** The bins `npm ci` puts on `node_modules/.bin` from the repo's own pinned (direct) dependencies. */
function lockedDirectBins(): Set<string> {
    const pkg = readPackageJson();
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as {
        packages: Record<string, LockEntry>;
    };
    const bins = new Set<string>();
    for (const name of [...Object.keys(pkg.dependencies), ...Object.keys(pkg.devDependencies)]) {
        const bin = lock.packages[`node_modules/${name}`]?.bin;
        if (typeof bin === 'string') {
            bins.add(name.replace(/^@[^/]+\//, ''));
        }
        else if (bin) {
            Object.keys(bin).forEach(entry => bins.add(entry));
        }
    }
    return bins;
}

/**
 * The block of one top-level job (`  <name>:` under `jobs:`), up to the next
 * job. Workflows are 2-space YAML, so a job header is the only line at exactly
 * two spaces of indentation inside `jobs:`.
 */
function jobBlock(contents: string, job: string): string | undefined {
    const lines = contents.split('\n');
    const start = lines.findIndex(line => line === `  ${job}:`);
    if (start === -1) {
        return undefined;
    }
    const end = lines.findIndex((line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line));
    return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

/** The names of the top-level jobs (the two-space keys under `jobs:`). */
function jobNames(contents: string): string[] {
    const lines = contents.split('\n');
    const start = lines.indexOf('jobs:');
    return lines.slice(start + 1)
        .map(line => /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)?.[1])
        .filter((name): name is string => name !== undefined);
}

function indexOrFail(contents: string, needle: string, file: string): number {
    const index = contents.indexOf(needle);
    expect(index, `${file} does not run \`${needle}\``).toBeGreaterThan(-1);
    return index;
}

describe('workflow hygiene (every workflow, shared action and CI script)', () => {
    // `$/` is this repository at the commit that is running: as pinned as a SHA. `./` is
    // whatever is in the workspace by then, which an earlier step could have written.
    it.each(ciFiles)('pins every action in %s to a full commit SHA, with its version beside it', (name) => {
        const unpinned = read(name)
            .split('\n')
            .map(line => /^\s*(?:-\s*)?uses:\s*(.+)/.exec(line)?.[1])
            .filter((ref): ref is string => ref !== undefined && !ref.startsWith('$/'))
            .filter(ref => !/^\S+@[0-9a-f]{40} # v\d+\.\d+\.\d+/.test(ref));

        expect(unpinned, `${name} uses actions not pinned to a 40-hex SHA`).toEqual([]);
    });

    it.each(ciFiles)('only calls shared actions that exist in %s', (name) => {
        const missing = [...read(name).matchAll(/uses:\s*\$\/(\S+)/g)]
            .map(match => match[1])
            .filter(action => !fs.existsSync(path.join(root, action, 'action.yml')));

        expect(missing).toEqual([]);
    });

    it.each(ciFiles)('never masks a failure with `|| true` in %s', (name) => {
        expect(read(name)).not.toMatch(/\|\|\s*true/);
    });

    // A step's script can read the token checkout leaves in .git/config, tests and
    // dependencies included.
    it.each(workflowNames)('never leaves the token in the checkout in %s', (name) => {
        const checkouts = stepsOf(readWorkflow(name)).filter(step => step.includes('actions/checkout@'));

        checkouts.forEach(step => expect(step).toContain('persist-credentials: false'));
    });

    it.each(ciFiles.filter(name => name.endsWith('.sh')))('%s is executable and stops at the first error', (name) => {
        expect(read(name)).toMatch(/^#!\/usr\/bin\/env bash\n/);
        expect(read(name)).toMatch(/^set -euo pipefail$/m);
        if (process.platform !== 'win32') {
            expect(fs.statSync(path.join(root, name)).mode & 0o111, 'executable bit').not.toBe(0);
        }
    });

    // `npx <bin>` only runs a locked version when that bin comes from one of
    // the repo's own pinned dependencies; anything else is fetched from the
    // registry at whatever version is current — unreviewed code in CI.
    it.each(ciFiles)('only runs `npx` bins that the lockfile pins in %s', (name) => {
        const bins = lockedDirectBins();
        const invocations = [...read(name).matchAll(/\bnpx\s+((?:--?[\w-]+\s+)*)(\S+)/g)].map(match => match[2]);

        const unpinned = invocations.filter(bin => !bins.has(bin));
        expect(unpinned, `${name} runs npx bins that are not pinned dependencies`).toEqual([]);
    });

    it.each(ciFiles)('pins every pipx-run tool to an exact version in %s', (name) => {
        const unpinned = [...read(name).matchAll(/\bpipx\s+(?:run|install)\b[^\n]*/g)]
            .map(match => match[0])
            .filter(line => !/==\S+/.test(line) && !/\$\{?[A-Z_]+VERSION/.test(line));

        expect(unpinned, `${name} runs pipx tools without an exact version`).toEqual([]);
    });

    // GitHub's default is 360 minutes: a hung step (an ssh2 handshake, a docker pull)
    // would otherwise hold a runner for six hours before anyone sees red.
    it.each(workflowNames)('bounds every job in %s with timeout-minutes', (name) => {
        const contents = readWorkflow(name);
        const jobs = jobNames(contents);
        expect(jobs.length, `${name} has no jobs`).toBeGreaterThan(0);

        const unbounded = jobs.filter(job => !/^ {4}timeout-minutes:\s*\d+\s*$/m.test(jobBlock(contents, job)!));
        expect(unbounded, `${name} has jobs without timeout-minutes`).toEqual([]);
    });

    it('ignores zizmor findings by rule inline, never by line number in .github/zizmor.yml', () => {
        const config = path.join(root, '.github', 'zizmor.yml');
        if (fs.existsSync(config)) {
            expect(fs.readFileSync(config, 'utf8')).not.toMatch(/\.ya?ml:\d+/);
        }
    });
});

describe('package.json scripts', () => {
    it('never masks a failure with `|| true`', () => {
        const masked = Object.entries(readPackageJson().scripts)
            .filter(([, command]) => /\|\|\s*true/.test(command))
            .map(([name]) => name);

        expect(masked).toEqual([]);
    });

    it('keeps `lint:all` as the full local gate', () => {
        const { scripts } = readPackageJson();

        expect(scripts['lint:all']).toContain('npm run lint:package');
        expect(scripts['lint:all']).toContain('npm run audit:check');
        expect(scripts['audit:check']).toBe('node .github/scripts/check-audit.js');
        expect(scripts['lint:all']).toContain('npm run ci:lint');
        expect(scripts['lint:all']).toContain('npm run lint');
    });
});

describe('pull-request and main CI', () => {
    const ciWorkflows = ['ci-pr.yml', 'ci-main.yml'];
    const tmuxVersions = [...read('test/rig/compose.yml').matchAll(/^ {2}tmux-(\S+):$/gm)].map(match => match[1]);

    // `check` is the required merge check (.dz/maintainer/maintainer.yml). A reusable workflow
    // would report it as `<caller job> / check`, and the rule would wait for a check that
    // never comes: the jobs share actions and scripts instead.
    it.each(ciWorkflows)('runs the shared gate in a job called exactly `check` in %s', (name) => {
        const job = jobBlock(readWorkflow(name), 'check');
        expect(job, `${name} has no \`check\` job`).toBeDefined();
        expect(job, 'a `name:` would rename the check').not.toMatch(/^ {4}name:/m);

        const setup = indexOrFail(job!, 'uses: $/.github/actions/setup', name);
        const gate = indexOrFail(job!, 'run: .github/scripts/check.sh', name);
        indexOrFail(job!, 'run: .github/scripts/lint-commits.sh', name);
        expect(setup).toBeLessThan(gate);
        expect(read('.dz/maintainer/maintainer.yml')).toMatch(/^ {2}required_checks:\n {4}- "check"$/m);
    });

    // What the two workflows run is defined once. Only the events, the matrices and the
    // commit range may differ between them.
    it('keeps the jobs of both workflows free of logic of their own', () => {
        const shared = /^(?:\.github\/scripts\/[\w-]+\.sh|npm test)$/;
        for (const name of ciWorkflows) {
            const commands = [...readWorkflow(name).matchAll(/^ +run: (.+(?:\n {10,}\S.*)*)/gm)].map(match => match[1]);
            expect(commands.length, name).toBeGreaterThan(0);
            expect(commands.filter(command => !shared.test(command)), `${name} runs something only it knows`).toEqual([]);
        }
    });

    // Windows-only code (ProxyCommand splitting, the PowerShell install path, path
    // handling) otherwise never executes in CI. Pull requests run Linux only (cost); every
    // push to main runs the Windows and macOS legs.
    it('runs the unit suite on Windows and macOS on main only', () => {
        const name = 'ci-main.yml';
        expect(jobBlock(readWorkflow('ci-pr.yml'), 'unit-os')).toBeUndefined();
        const job = jobBlock(readWorkflow(name), 'unit-os');
        expect(job, `${name} has no \`unit-os\` job`).toBeDefined();

        expect(job).toContain('runs-on: ${{ matrix.os }}');
        expect(job).toMatch(/os:\s*\[windows-latest, macos-latest\]/);
        // The Windows runner converts to CRLF on checkout unless the repo says otherwise.
        expect(read('.gitattributes')).toMatch(/^\* text=auto eol=lf$/m);
        const checkout = indexOrFail(job!, 'actions/checkout@', name);
        const setup = indexOrFail(job!, '$/.github/actions/setup', name);
        const test = indexOrFail(job!, 'npm test', name);
        expect([checkout, setup, test]).toEqual([checkout, setup, test].sort((x, y) => x - y));
    });

    // CI keeps its approved selections; manual EDH dispatch offers every rig target.
    const ciTmuxVersions = tmuxVersions.filter(version => version !== '3.8a');

    it.each(ciWorkflows)('runs the approved tmux matrix in %s', (name) => {
        const job = jobBlock(readWorkflow(name), 'tmux-rig') ?? '';
        const matrix = /^ {8}tmux: \[(.+)\]$/m.exec(job)?.[1];
        const versions = matrix?.split(',').map(version => version.trim().replace(/^(["'])(.*)\1$/, '$2'));

        expect(tmuxVersions.length).toBeGreaterThan(1);
        expect(versions).toEqual(name === 'ci-main.yml' ? ciTmuxVersions : [ciTmuxVersions[0], ciTmuxVersions[ciTmuxVersions.length - 1]]);
    });

    it.each(ciWorkflows)('names the rig check after the selected version in %s', (name) => {
        const job = jobBlock(readWorkflow(name), 'tmux-rig') ?? '';
        expect(job.split('\n')).toContain(
            '    name: tmux rig (${{ matrix.tmux }})',
        );
        const action = stepsOf(job).find(step => step.includes('uses: $/.github/actions/tmux-rig')) ?? '';
        expect(action).toMatch(/^ {8}with:\n {10}tmux: \$\{\{ matrix\.tmux \}\}$/m);
    });

    it('offers the full ordered Compose tmux matrix for EDH dispatch', () => {
        const dispatch = /^ {2}workflow_dispatch:\n((?: {4}[^\n]*\n)+)/m.exec(readWorkflow('edh.yml'))?.[1] ?? '';
        const options = /^ {6}tmux:\n(?: {8}[^\n]*\n)*? {8}options:\n((?: {10}- [^\n]+\n)+)/m.exec(dispatch)?.[1] ?? '';
        const versions = [...options.matchAll(/^ {10}- (.+)$/gm)]
            .map(match => match[1].trim().replace(/^(["'])(.*)\1$/, '$2'));

        expect(versions).toEqual(tmuxVersions);
    });

    // The docs are tested too (docs.test.ts, pr-batching.test.ts, the CHANGELOG checks),
    // and `check` is the required merge check: a Markdown-only change that skipped CI
    // could merge a broken doc unchecked, or wait forever on a check that never starts.
    it.each(ciWorkflows)('runs on every change, Markdown included, in %s', (name) => {
        expect(readWorkflow(name)).not.toMatch(/^\s+paths(?:-ignore)?:/m);
    });

    // A new push to a PR makes the running checks moot; finishing them only delays the
    // ones that matter. Pushes to main are never cancelled: each commit keeps its verdict.
    it('cancels superseded pull-request runs', () => {
        expect(readWorkflow('ci-pr.yml')).toMatch(/^concurrency:\n\s+group: [^\n]*github\.event\.pull_request\.number[^\n]*\n\s+cancel-in-progress: true$/m);
    });

    // The title is the subject of the squash commit, and commitlint judges that one on main. An
    // edited title is judged by the same job, since only a newer `check` replaces a red one. That
    // `check` must still speak for the tests: it skips them only for a merge commit that passed,
    // and it must not cancel the run that is testing.
    it('lints the pull request title, again when it is edited, and never at the cost of the tests', () => {
        const contents = readWorkflow('ci-pr.yml');
        const check = stepsOf(jobBlock(contents, 'check')!);
        const step = (text: string): string => check.find(candidate => candidate.includes(text)) ?? '';

        expect(contents).toMatch(/^ {4}types: \[opened, synchronize, reopened, edited\]$/m);
        expect(contents).toMatch(/^ {2}group: [^\n]*github\.event\.action == 'edited'/m);
        expect(jobBlock(contents, 'tmux-rig')).toMatch(/^ {4}if: \$\{\{ github\.event\.action != 'edited' \}\}$/m);
        // Skipped as a whole it would count as passed.
        expect(jobBlock(contents, 'check')).not.toMatch(/^ {4}if:/m);

        expect(step('lint-commits.sh')).toMatch(/^ +PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}$/m);
        expect(step('lint-commits.sh')).toMatch(/^ +PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}$/m);
        expect(contents.match(/pull_request\.title/g), 'the title goes through an environment variable only').toHaveLength(1);

        const [look, note] = [step('actions/cache/restore@'), step('actions/cache/save@')];
        const passed = 'key: check-passed-${{ github.sha }}';
        expect(look).toContain(passed);
        expect(look).toContain(`if: \${{ github.event.action == 'edited' }}`);
        for (const other of [step('check.sh'), note]) {
            expect(other).toContain(`if: \${{ steps.passed.outputs.cache-hit != 'true' }}`);
        }
        expect(note).toContain(passed);
        expect(check.indexOf(note), 'only what passed is noted').toBe(check.indexOf(step('check.sh')) + 1);
    });

    // Any concurrency group on main is unsafe, `cancel-in-progress: false` included: a
    // group holds one running and one PENDING run, and a newer push replaces the pending
    // one, so that commit never gets a verdict.
    const declaresConcurrency = (contents: string): boolean => /^\s*concurrency:/m.test(contents);

    it('recognises a concurrency group at any level, in any form', () => {
        expect(declaresConcurrency('on: push\nconcurrency:\n  group: main\n  cancel-in-progress: false\njobs: {}\n')).toBe(true);
        expect(declaresConcurrency('on: push\nconcurrency: main\njobs: {}\n')).toBe(true);
        expect(declaresConcurrency('on: push\njobs:\n  check:\n    concurrency: main\n    runs-on: ubuntu-latest\n')).toBe(true);
        expect(declaresConcurrency('on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n')).toBe(false);
    });

    it('never queues main pushes in a concurrency group, so none is replaced while pending', () => {
        expect(declaresConcurrency(readWorkflow('ci-main.yml'))).toBe(false);
    });

    // npm audit and zizmor judge the outside world (new advisories, new rules),
    // so they would red a PR that changed nothing. They run on a schedule instead.
    it.each([...ciWorkflows.map(name => `.github/workflows/${name}`), '.github/scripts/check.sh'])('keeps registry- and rule-dependent audits out of %s', (name) => {
        const code = read(name).replace(/^\s*#.*$/gm, '');

        expect(code).not.toContain('lint:all');
        expect(code).not.toContain('audit');
        expect(code).not.toContain('zizmor');
    });

    // The weekly audit finds an unsafe workflow only after it has merged.
    it('checks the workflows a pull request changes, whatever else failed', () => {
        const step = stepsOf(jobBlock(readWorkflow('ci-pr.yml'), 'check')!).find(candidate => candidate.includes('run: .github/scripts/lint-workflows.sh'));

        expect(step).toContain('if: ${{ !cancelled() }}');
        expect(step).toContain('BASE_SHA: ${{ github.event.pull_request.base.sha }}');
        expect(step).toContain('HEAD_SHA: ${{ github.event.pull_request.head.sha }}');
    });
});

describe('shared CI actions', () => {
    const setup = read('.github/actions/setup/action.yml');
    const rig = read('.github/actions/tmux-rig/action.yml');

    /** The value of a (possibly block-scalar) input in each step that uses `action`. */
    function inputs(contents: string, action: string, input: string): string[] {
        return stepsOf(contents)
            .filter(step => step.includes(`uses: ${action}@`))
            .map(step => new RegExp(`^ {8}${input}: (?:\\|\\n)?((?:.+\\n?)(?: {10}.+\\n?)*)`, 'm').exec(step)?.[1].trim() ?? '');
    }

    // A tree installed from another lockfile, by another Node, on another OS, or without the
    // ssh2 patch is a different tree: everything that decides it is in the key, and a near
    // miss is a miss.
    it('reuses node_modules only for the exact install that made it', () => {
        const [key] = inputs(setup, 'actions/cache/restore', 'key');

        for (const input of ['runner.os', 'runner.arch', '.nvmrc', 'package.json', 'package-lock.json', 'scripts/patch-ssh2.js']) {
            expect(key).toContain(input);
        }
        expect(setup + rig).not.toMatch(/^\s+restore-keys:/m);
    });

    it('rebuilds the rig image whenever a file it is made of changes', () => {
        const [key] = inputs(rig, 'actions/cache/restore', 'key');
        const copied = [...read('test/rig/Dockerfile').matchAll(/^COPY (?!--from)(\S+) /gm)].map(match => match[1]);

        expect(copied.length).toBeGreaterThan(0);
        for (const input of ['runner.arch', 'inputs.tmux', ...['Dockerfile', 'compose.yml', ...copied].map(file => `'test/rig/${file}'`)]) {
            expect(key).toContain(input);
        }
    });

    // actions/cache hashes `path` into the identity of an entry: saved under one spelling and
    // looked up under another, it never hits, silently.
    it.each([['setup', setup], ['tmux-rig', rig]])('saves and restores the same paths in %s', (_name, contents) => {
        const [restored] = inputs(contents, 'actions/cache/restore', 'path');

        expect(restored).not.toBe('');
        expect(inputs(contents, 'actions/cache/save', 'path')).toEqual([restored]);
        expect(inputs(contents, 'actions/cache/save', 'key')[0]).toMatch(/cache-primary-key/);
    });

    it('caches every file postinstall writes outside node_modules', () => {
        const [paths] = inputs(setup, 'actions/cache/restore', 'path');
        const ignored = read('.gitignore').split('\n').filter(line => line.startsWith('/vscode.')).map(line => line.slice(1));

        expect(ignored.length).toBeGreaterThan(0);
        expect(paths.split('\n').map(line => line.trim())).toEqual(['node_modules', ...ignored]);
    });

    it('installs with npm ci on a miss, saves that tree before anything uses it, and always checks the ssh2 patch', () => {
        const install = indexOrFail(setup, 'run: npm ci', 'setup');
        const save = indexOrFail(setup, 'uses: actions/cache/save@', 'setup');
        const patch = indexOrFail(setup, 'run: node scripts/patch-ssh2.js', 'setup');

        expect([install, save, patch]).toEqual([install, save, patch].sort((x, y) => x - y));
        const patchStep = stepsOf(setup).find(step => step.includes('scripts/patch-ssh2.js') && step.includes('run:'));
        expect(patchStep).not.toMatch(/^\s+if:/m);
    });

    it('hands the rig its version through the environment, never through the script text', () => {
        expect(rig).toContain('TMUX_VERSION: ${{ inputs.tmux }}');
        expect(rig).not.toMatch(/run:[^\n]*\$\{\{/);
    });
});

describe('audit.yml', () => {
    const contents = readWorkflow('audit.yml');

    it('runs both audits on a schedule and judges both', () => {
        expect(contents).toMatch(/^on:\n(?:.*\n)*?\s+schedule:/m);
        indexOrFail(contents, 'node .github/scripts/check-audit.js', 'audit.yml');
        const zizmor = indexOrFail(contents, 'zizmor==${ZIZMOR_VERSION}', 'audit.yml');
        const report = indexOrFail(contents, 'run: .github/scripts/audit-report.sh', 'audit.yml');

        expect(zizmor).toBeLessThan(report);
        expect(contents).toContain('NPM_AUDIT_STATUS: ${{ steps.audit.outputs.npm_audit }}');
        expect(contents).toContain('ZIZMOR_STATUS: ${{ steps.audit.outputs.zizmor }}');
        expect(contents).toContain('issues: write');
    });

    // Two versions disagree about the same workflow: a pull request that passed would turn the
    // schedule red, or the other way round.
    it('runs the zizmor every other place runs', () => {
        const { scripts } = readPackageJson();
        const pins = {
            'audit.yml': /ZIZMOR_VERSION: '([^']+)'/.exec(contents)?.[1],
            'ci:lint': /zizmor==(\S+)/.exec(scripts['ci:lint'])?.[1],
            'ci:lint:fix': /zizmor==(\S+)/.exec(scripts['ci:lint:fix'])?.[1],
        };

        expect(pins['ci:lint']).toMatch(/^\d+\.\d+\.\d+$/);
        expect(pins).toEqual(Object.fromEntries(Object.keys(pins).map(place => [place, pins['ci:lint']])));
    });
});

// Dependabot looks for `uses:` in .github/workflows and in the action.yml of each directory it
// is told about, not in subdirectories: an action it is not told about keeps its pins forever.
describe('dependabot.yml', () => {
    it('updates the actions the shared actions pin', () => {
        expect(read('.github/dependabot.yml')).toMatch(/package-ecosystem: github-actions\n {4}directories:\n {6}- \/\n {6}- \/\.github\/actions\/\*\n/);
    });
});

describe.each(['publish.yml', 'preview.yml'])('release workflow %s', (name) => {
    const contents = readWorkflow(name);

    // A cache written by a PR or main run must never flow into a released vsix (zizmor's
    // cache-poisoning class): the release workflows install from the registry, cold.
    it('never restores a dependency cache', () => {
        expect(contents).not.toMatch(/^\s+cache:/m);
        expect(contents).not.toContain('actions/cache');
        expect(contents, 'the shared setup action restores one').not.toContain('uses: $/');
        expect(contents).toContain('package-manager-cache: false');
        expect(contents).toContain('npm ci');
    });

    it('passes the pull-request gate before it releases, with nothing to skip it', () => {
        const install = indexOrFail(contents, 'npm ci', name);
        const gate = indexOrFail(contents, 'run: .github/scripts/check.sh', name);
        const release = indexOrFail(contents, '.github/scripts/release.sh "', name);

        expect(install).toBeLessThan(gate);
        expect(gate).toBeLessThan(release);
        expect(contents).not.toMatch(/continue-on-error|always\(\)|cancelled\(\)|failure\(\)/);
        const gateStep = stepsOf(contents).find(step => step.includes('scripts/check.sh'));
        expect(gateStep).not.toMatch(/^\s+if:/m);
    });

    it('gives the write token to the release step and no other', () => {
        const holders = stepsOf(contents).filter(step => /github\.token|secrets\.GITHUB_TOKEN/.test(step));

        expect(holders).toHaveLength(1);
        expect(holders[0]).toContain('.github/scripts/release.sh');
        expect(contents).toMatch(/^permissions: \{\}$/m);
    });

    // Two runs for one release would race on its assets, and half an upload is what
    // release.sh then has to repair.
    it('never runs twice at once, nor stops half-way', () => {
        expect(contents).toMatch(/^concurrency:\n {2}group: \S.*\n {2}cancel-in-progress: false$/m);
    });

    // A `${{ }}` in a script is pasted into it before bash parses it.
    it('expands no expression inside a script', () => {
        const scripts = [...contents.matchAll(/^ {8}run: (?:\|\n((?: {10}.*\n|\n)+)|(.+))/gm)].map(match => match[1] ?? match[2]);

        expect(scripts.length).toBeGreaterThan(3);
        scripts.forEach(script => expect(script).not.toContain('${{'));
    });
});

describe('publish.yml', () => {
    const contents = readWorkflow('publish.yml');

    it('releases the triggering tag and fails when it is not v + package.json version', () => {
        expect(contents, 'the newest tag is not necessarily the one that triggered the run').not.toContain('git tag');
        expect(contents).toContain('GITHUB_REF_TYPE');
        expect(contents).toMatch(/jq -r \.version package\.json/);

        const check = indexOrFail(contents, 'GITHUB_REF_NAME', 'publish.yml');
        expect(check).toBeLessThan(contents.indexOf('npm ci'));
        expect(contents).toContain('release.sh "${GITHUB_REF_NAME}"');
    });

    it('hands Open VSX the file release.sh settled on', () => {
        const vsix = '${{ steps.package.outputs.vsix }}';

        expect(contents).toContain(`VSIX: ${vsix}`);
        expect(contents).toContain(`extensionFile: ${vsix}`);
        expect(contents.indexOf('release.sh "')).toBeLessThan(contents.indexOf('extensionFile:'));
    });
});

describe('preview.yml', () => {
    const contents = readWorkflow('preview.yml');

    // The unit tests hold package.json's version to its release notes, which a preview does
    // not have, and check.sh fails on an edited package.json.
    it('stamps the preview version only after the gate, and checks the vsix it then packages', () => {
        const gate = indexOrFail(contents, 'run: .github/scripts/check.sh', 'preview.yml');
        const stamp = indexOrFail(contents, '.preview = true', 'preview.yml');
        const pack = indexOrFail(contents, 'npm run package', 'preview.yml');
        const check = indexOrFail(contents, 'node .github/scripts/check-vsix-contents.js', 'preview.yml');

        expect([gate, stamp, pack, check]).toEqual([gate, stamp, pack, check].sort((x, y) => x - y));
    });

    it('is a prerelease, tagged at the commit it was built from', () => {
        expect(contents).toMatch(/release\.sh "\$\{RELEASE_TAG\}" .* --prerelease --target "\$\{GITHUB_SHA\}"/);
    });
});

describe('moderation workflows', () => {
    // Staleness (issues, PRs, branches) is .dz/maintainer/maintainer.yml's alone: a second
    // sweeper on its own windows (actions/stale at 90/30 days) contradicted its 60.
    it('leaves stale issues and pull requests to the maintainer config, not actions/stale', () => {
        expect(workflowNames).not.toContain('mod-stale-issue-pr.yml');
        workflowNames.forEach(name => expect(readWorkflow(name), name).not.toContain('actions/stale@'));
        expect(fs.readFileSync(path.join(root, '.dz', 'maintainer', 'maintainer.yml'), 'utf8')).toMatch(/^\s+stale_after_days: \d+/m);
    });

    // @daiyam/artifact-lang-js ships mod-stale-issue-pr.yml: without this, the next
    // `npm run update:artifacts` would quietly bring the deleted workflow back.
    it('stops update:artifacts from restoring the deleted stale workflow', () => {
        const artifactrc = fs.readFileSync(path.join(root, '.artifactrc.yml'), 'utf8');

        expect(artifactrc).toMatch(/^ {6}\.github\/workflows\/mod-stale-issue-pr\.yml:\n {8}if_missing: skip$/m);
    });

    // Both artifacts ship .lintstagedrc.yml; only artifact-lang-js ships .husky.
    it('stops update:artifacts from restoring the deleted git hooks', () => {
        const artifactrc = fs.readFileSync(path.join(root, '.artifactrc.yml'), 'utf8');

        expect(artifactrc.match(/^ {6}\.husky\/\*\*:\n {8}if_missing: skip$/gm)).toHaveLength(1);
        expect(artifactrc.match(/^ {6}\.lintstagedrc\.yml:\n {8}if_missing: skip$/gm)).toHaveLength(2);
    });

    it('keeps locking long-closed threads', () => {
        expect(readWorkflow('mod-lock-closed-threads.yml')).toContain('dessant/lock-threads@');
    });
});

describe('release-it', () => {
    const contents = fs.readFileSync(path.join(root, '.release-it.yml'), 'utf8');

    it('refuses to release from a dirty working tree', () => {
        expect(contents).toMatch(/requireCleanWorkingDir: true/);
    });

    // bin/check without --full: compile + lint + unit tests, no docker rig.
    it('runs bin/check (without the docker rig) before anything else', () => {
        expect(contents).toMatch(/before:init:\s*bin\/check\s*$/m);
        expect(contents).not.toContain('--full');
    });
});

describe('.tazerc.json', () => {
    const taze = JSON.parse(fs.readFileSync(path.join(root, '.tazerc.json'), 'utf8')) as {
        exclude: string[];
        packageMode: Record<string, string>;
    };

    // The runtime contracts, not the toolchain: @types/vscode is fetched to match
    // engines.vscode (update:dts), and @types/node types the Node 20 extension host.
    it('never bumps the runtime typings past the extension host', () => {
        expect(taze.exclude).toContain('@types/vscode');
        expect(taze.packageMode['@types/node']).toBe('minor');
    });

    // These were held back only while the toolchain ran on Node 20 (their current
    // majors need Node 22+); on the .nvmrc Node they update like everything else.
    it('no longer holds back tooling that only needed a newer Node', () => {
        for (const name of ['@commitlint/cli', '@commitlint/config-conventional']) {
            expect(taze.exclude).not.toContain(name);
        }
    });
});

describe('check-vsix-contents.js', () => {
    const patterns = vsixGuard.whitelistPatterns('*\n*/**\n**/.DS_Store\n!package.json\n!README.md\n!lib/extension.js\n!src/scripts/**\n');
    const metadata = ['extension.vsixmanifest', '[Content_Types].xml'];

    it('takes the whitelist from the `!` lines of .vscodeignore', () => {
        expect(patterns).toEqual(['package.json', 'README.md', 'lib/extension.js', 'src/scripts/**']);
    });

    it('accepts the real .vscodeignore', () => {
        const real = vsixGuard.whitelistPatterns(fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8'));

        expect(real).toContain('lib/extension.js');
        expect(real).toContain('src/scripts/**');
    });

    it('rejects a whitelist pattern it cannot evaluate exactly', () => {
        expect(() => vsixGuard.whitelistPatterns('!lib/*.js\n')).toThrow(/Unsupported/);
    });

    it('passes a vsix holding exactly the whitelist (vsce lowercases README)', () => {
        const entries = [...metadata, 'extension/package.json', 'extension/readme.md', 'extension/lib/extension.js', 'extension/src/scripts/server-setup.sh'];

        expect(vsixGuard.compareEntries(entries, patterns)).toEqual({ unexpected: [], missing: [] });
    });

    it('reports a file the whitelist does not admit', () => {
        const entries = [...metadata, 'extension/package.json', 'extension/readme.md', 'extension/lib/extension.js', 'extension/src/scripts/a.sh', 'extension/src/extension.ts'];

        expect(vsixGuard.compareEntries(entries, patterns)).toEqual({ unexpected: ['extension/src/extension.ts'], missing: [] });
    });

    // The release notes ship as the root CHANGELOG.md index (the Changelog tab); the
    // per-release files stay in the repository.
    it('packages CHANGELOG.md but not docs/changelog/', () => {
        const real = vsixGuard.whitelistPatterns(fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8'));
        const entries = [...metadata, 'extension/package.json', 'extension/readme.md', 'extension/changelog.md', 'extension/lib/extension.js',
            'extension/src/scripts/a.sh', 'extension/LICENSE.txt', 'extension/resources/icon.png', 'extension/docs/changelog/1.5.0.md'];

        expect(real).toContain('CHANGELOG.md');
        expect(vsixGuard.compareEntries(entries, real).unexpected).toEqual(['extension/docs/changelog/1.5.0.md']);
    });

    it('reports a whitelisted file the vsix lacks', () => {
        const entries = [...metadata, 'extension/package.json', 'extension/readme.md', 'extension/src/scripts/a.sh'];

        expect(vsixGuard.compareEntries(entries, patterns)).toEqual({ unexpected: [], missing: ['lib/extension.js'] });
    });
});

// publish.yml builds the release body from `get-changelog.js v<version>`, which reads
// docs/changelog/<version>.md: a `# <version>` title, an optional `_Released <date>_`
// line, then the notes.
describe('get-changelog.js', () => {
    const scriptPath = path.join(root, '.github', 'scripts', 'get-changelog.js');
    const runScript = (version: string) => spawnSync(process.execPath, [scriptPath, version], { cwd: root, encoding: 'utf8' });

    it('returns the notes under the title and the release date, subheadings included', () => {
        const file = '# 1.4.2\n\n_Released 2026-11-14_\n\n**Connecting**\n\n- two\n\n## Details\n\n- more\n';

        expect(changelogScript.changelogBody(file, 'v1.4.2')).toBe('**Connecting**\n\n- two\n\n## Details\n\n- more');
    });

    it('needs no release date (versions released before the fork was tagged)', () => {
        expect(changelogScript.changelogBody('# 0.0.30\n\n- one\n', '0.0.30')).toBe('- one');
    });

    it('refuses a file whose title is another version', () => {
        expect(changelogScript.changelogBody('# 1.4.20\n\n- twenty\n', 'v1.4.2')).toBeUndefined();
    });

    it('prints package.json\'s version\'s notes from the CLI, with or without the v', () => {
        const version = readPackageJson().version;
        const file = fs.readFileSync(path.join(root, 'docs', 'changelog', `${version}.md`), 'utf8');

        for (const argument of [`v${version}`, version]) {
            const result = runScript(argument);
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout.trim()).toBe(changelogScript.changelogBody(file, version));
        }
    });

    it('fails, naming the file it looked for, when the version has none', () => {
        const result = runScript('v9.9.9');

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('docs/changelog/9.9.9.md');
    });
});
