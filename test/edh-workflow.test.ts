import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

// Policy of the scripted acceptance matrix in CI: .github/workflows/edh.yml and the planning
// half of test/rig/edh/run.sh it relies on (which rows, which shard, how many at once). Reads
// the real files. workflows.test.ts holds every workflow to the shared rules (SHA pins, no
// masked failures, bounded jobs); this file holds what is particular to this one.

const root = path.resolve(__dirname, '..');
const edhDir = path.join(root, 'test', 'rig', 'edh');
const rowsDir = path.join(edhDir, 'rows');
const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'edh.yml'), 'utf8');
const rowNames = fs.readdirSync(rowsDir).filter(name => name.endsWith('.sh')).map(name => name.slice(0, -'.sh'.length));

/** The lines nested under the first line that is exactly `header`, up to the next one no deeper than it. */
function block(contents: string, header: string): string {
    const lines = contents.split('\n');
    const start = lines.indexOf(header);
    expect(start, `edh.yml has no line \`${header}\``).toBeGreaterThan(-1);
    const depth = header.search(/\S/);
    const end = lines.findIndex((line, index) => index > start && line.trim() !== '' && line.search(/\S/) <= depth);
    return lines.slice(start + 1, end === -1 ? undefined : end).join('\n');
}

/** The keys directly under `header`. */
function keys(contents: string, header: string): string[] {
    const indent = ' '.repeat(header.search(/\S/) + 2);
    return block(contents, header).split('\n')
        .map(line => new RegExp(`^${indent}([\\w-]+):`).exec(line)?.[1])
        .filter((key): key is string => key !== undefined);
}

/** The steps of a job, one string each. */
function steps(job: string): string[] {
    return block(block(workflow, `  ${job}:`), '    steps:').split(/^ {6}- /m).slice(1);
}

function step(job: string, needle: string): string {
    const found = steps(job).filter(text => text.includes(needle));
    expect(found.length, `steps of \`${job}\` containing \`${needle}\``).toBe(1);
    return found[0];
}

describe('edh.yml', () => {
    it('runs weekly and by hand, never on a push or a pull request', () => {
        expect(keys(workflow, 'on:').sort()).toEqual(['schedule', 'workflow_dispatch']);
        expect(block(workflow, '  schedule:')).toMatch(/^\s+- cron: ['"]?\d+ \d+ \* \* [0-6]['"]?$/m);
    });

    it('holds no permission beyond reading the code, and no secret', () => {
        expect(workflow).toMatch(/^permissions: \{\}$/m);
        for (const job of keys(workflow, 'jobs:')) {
            expect(block(block(workflow, `  ${job}:`), '    permissions:').trim()).toBe('contents: read');
        }
        expect(workflow).not.toMatch(/secrets\.|github\.token/);
    });

    it('never leaves credentials behind in a checkout', () => {
        const checkouts = keys(workflow, 'jobs:').flatMap(steps).filter(text => text.includes('actions/checkout@'));
        expect(checkouts.length).toBeGreaterThan(0);
        checkouts.forEach(text => expect(text).toContain('persist-credentials: false'));
    });

    // An input spliced into a script with `${{ }}` is code to the shell; through `env` it is data.
    it('hands inputs to the shell through env only', () => {
        const scripts = keys(workflow, 'jobs:').flatMap(steps).filter(text => /^\s*run:/m.test(text))
            .map(text => /^\s*run:[^\n]*\n?((?: {10}[^\n]*\n?|\n)*)/m.exec(text)![0]);
        expect(scripts.length).toBeGreaterThan(0);
        scripts.forEach(script => expect(script).not.toContain('${{'));
        expect(step('edh', 'run.sh --shard')).toMatch(/^\s+ROWS: \$\{\{ inputs\.rows \}\}$/m);
    });

    it('offers the approved tmux versions, and runs the rig reference version by default', () => {
        const compose = fs.readFileSync(path.join(root, 'test', 'rig', 'compose.yml'), 'utf8');
        // 3.8a remains a local target while the approved dispatch menu ends at 3.8.
        const versions = [...compose.matchAll(/^ {2}tmux-(\S+):$/gm)]
            .map(match => match[1]).filter(version => version !== '3.8a');
        const reference = /^readonly REFERENCE_VERSION=(\S+)$/m.exec(
            fs.readFileSync(path.join(root, 'test', 'rig', 'run.sh'), 'utf8'))?.[1];

        const input = block(workflow, '      tmux:');
        expect([...input.matchAll(/^\s+- ['"](\S+)['"]$/gm)].map(match => match[1])).toEqual(versions);
        expect(input).toContain(`default: '${reference}'`);
        // A scheduled run has no inputs.
        expect(workflow).toContain(`EDH_TMUX: \${{ inputs.tmux || '${reference}' }}`);
    });

    it('refuses an unknown row before it installs or builds anything', () => {
        const all = steps('vsix');
        const check = all.findIndex(text => text.includes('run.sh --list'));
        expect(check).toBeGreaterThan(-1);
        expect(check).toBeLessThan(all.findIndex(text => text.includes('uses: $/.github/actions/setup')));
    });

    it('builds the vsix once and hands that one to every shard', () => {
        expect(workflow.match(/npm run package/g)).toHaveLength(1);
        expect(step('vsix', 'actions/upload-artifact@')).toContain('if-no-files-found: error');
        expect(block(workflow, '  edh:')).toMatch(/^ {4}needs: vsix$/m);
        const name = /^\s+name: (\S+)$/m;
        expect(name.exec(step('edh', 'actions/download-artifact@'))?.[1])
            .toBe(name.exec(step('vsix', 'actions/upload-artifact@').replace(/^name: .*$/m, ''))?.[1]);
    });

    it('splits by the size of the matrix, and lets every shard finish', () => {
        const job = block(workflow, '  edh:');
        const shards = /^\s+shard: \[([\d, ]+)\]$/m.exec(job)?.[1].split(',').map(Number);
        expect(shards).toEqual(shards?.map((_, index) => index + 1));
        expect(job).toContain('SHARD: ${{ matrix.shard }}/${{ strategy.job-total }}');
        expect(job).toContain('fail-fast: false');
    });

    // A job that runs into its own limit is cancelled, and `failure()` is then false: the run
    // step has to be the one that times out for its evidence to be kept.
    it('keeps the evidence of a failed or hung shard', () => {
        const limit = (text: string, indent: number): number =>
            Number(new RegExp(`^ {${indent}}timeout-minutes: (\\d+)$`, 'm').exec(text)?.[1]);
        const run = step('edh', 'run.sh --shard');
        expect(limit(run, 8)).toBeLessThan(limit(block(workflow, '  edh:'), 4));

        const upload = step('edh', 'actions/upload-artifact@');
        expect(upload).toMatch(/^\s+if: failure\(\)$/m);
        const out = /^\s+EDH_OUT: (.+)$/m.exec(run)?.[1];
        expect(out).toBeDefined();
        expect(upload).toContain(`path: ${out}`);
    });
});

describe('EDH row headers', () => {
    // A header run.sh does not understand is ignored, and the row runs on the wrong host.
    it.each(rowNames)('%s only uses settings run.sh knows', (row) => {
        const variants = [...fs.readFileSync(path.join(edhDir, 'remote-variants.Dockerfile'), 'utf8')
            .matchAll(/^FROM \S+ AS (\S+)$/gm)].map(match => match[1]);
        const headers = fs.readFileSync(path.join(rowsDir, `${row}.sh`), 'utf8').split('\n').filter(line => /^#\s*edh:/.test(line));
        const known = new RegExp(`^# edh: (machines=2|alone=yes|seconds=\\d+|remote=(${variants.join('|')}))$`);

        expect(headers.filter(line => !known.test(line))).toEqual([]);
    });
});

// bash 4 and /proc: where the driver runs. The Windows and macOS unit jobs have neither.
describe.runIf(process.platform === 'linux')('planning an EDH run', () => {
    const list = (...args: string[]): { status: number | null; rows: string[]; stderr: string } => {
        const result = spawnSync('bash', [path.join(edhDir, 'run.sh'), '--list', ...args], { encoding: 'utf8' });
        return { status: result.status, rows: result.stdout.split('\n').filter(Boolean), stderr: result.stderr };
    };
    const plan = (call: string): string =>
        spawnSync('bash', ['-c', `source "$1"; ${call}`, 'plan', path.join(edhDir, 'plan.sh')], { encoding: 'utf8' }).stdout.trim();

    it('selects every row by default', () => {
        expect(list().rows.sort()).toEqual([...rowNames].sort());
    });

    it('takes a row by its number or its name, once, in the order given', () => {
        expect(list('06', '01b', '01', '06-exit-closes').rows).toEqual(['06-exit-closes', '01b-first-terminal-race', '01-connect']);
    });

    it.each(['99', '0', '../lib', '01*', ''])('refuses the row name "%s"', (name) => {
        const { status, rows, stderr } = list(name);
        expect({ status, rows }).toEqual({ status: 2, rows: [] });
        expect(stderr).toContain('no such row');
    });

    it('puts every row in exactly one shard, evenly', () => {
        const shards = plan('for i in 1 2 3 4; do echo $(shard_rows $i 4 $(all_rows)); done').split('\n').map(line => line.split(' '));
        expect(shards).toHaveLength(4);
        expect(shards.flat().sort()).toEqual([...rowNames].sort());

        const seconds = shards.map(rows => rows
            .map(row => Number(/^# edh: seconds=(\d+)$/m.exec(fs.readFileSync(path.join(rowsDir, `${row}.sh`), 'utf8'))?.[1] ?? 30))
            .reduce((sum, value) => sum + value, 0));
        expect(Math.max(...seconds) - Math.min(...seconds)).toBeLessThan(180);
    });

    it('leaves a shard empty, not failing, when there are fewer rows than shards', () => {
        expect(list('--shard', '2/2', '06')).toMatchObject({ status: 0, rows: [] });
    });

    it.each(['0/4', '5/4', '4', 'x'])('refuses the shard "%s"', (shard) => {
        expect(list('--shard', shard).status).toBe(2);
    });

    it('plans for at most half of the free memory and idle cores, and at least one job', () => {
        // [rows, available MB, idle cores]
        const machines = [[34, 1000, 0], [34, 16000, 4], [34, 16000, 16], [34, 64000, 16], [34, 64000, 64], [2, 999999, 999]];
        const [[memory, decicores], ...planned] = plan(
            ['echo "$JOB_MB $JOB_DECICORES"', ...machines.map(machine => `default_jobs ${machine.join(' ')}`)].join('; '),
        ).split('\n').map(line => line.split(' ').map(Number));

        expect(planned).toHaveLength(machines.length);
        planned.forEach(([jobs], index) => {
            const [, freeMb, idle] = machines[index];
            expect(jobs).toBeGreaterThanOrEqual(1);
            if (jobs > 1) {
                expect(jobs * memory).toBeLessThanOrEqual(freeMb / 2);
                expect(jobs * decicores / 10).toBeLessThanOrEqual(idle / 2);
            }
        });
        expect(planned[machines.length - 1], 'never more jobs than rows').toEqual([2]);
    });
});
