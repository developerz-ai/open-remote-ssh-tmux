import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// test/rig/edh/run.sh around the rows themselves: what it builds and how it reports. `docker` is
// a stub that notes its arguments, so nothing here needs a daemon. That it runs rows, and cleans
// up after them, is proven by running it (test/rig/edh/README.md).

const runScript = path.resolve(__dirname, 'rig', 'edh', 'run.sh');

// bash 4, setsid and /proc: where the driver runs.
describe.runIf(process.platform === 'linux')('test/rig/edh/run.sh', () => {
    let dir: string;
    let out: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edh-driver-'));
        out = path.join(dir, 'out');
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(dir, 'x.vsix'), '');
        // Everything works except creating a network, the first thing a job does.
        fs.writeFileSync(path.join(dir, 'docker'), '#!/bin/sh\necho "$*" >> "$DOCKER_CALLS"\n[ "$1 $2" != "network create" ]\n', { mode: 0o755 });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    function run(...rows: string[]): { status: number | null; results: string; docker: string } {
        const calls = path.join(dir, 'calls');
        const { status } = spawnSync('bash', [runScript, '--jobs', '1', path.join(dir, 'x.vsix'), ...rows], {
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DOCKER_CALLS: calls, EDH_OUT: out, TMPDIR: dir },
        });
        return { status, results: fs.readFileSync(path.join(out, 'results.tsv'), 'utf8'), docker: fs.readFileSync(calls, 'utf8') };
    }

    // EDH_OUT is the caller's and may be from an earlier run, which passed.
    it('fails a run whose rows never ran, whatever an older results.tsv says', () => {
        const stale = path.join(out, 'results.tsv');
        fs.writeFileSync(stale, '06-exit-closes\tPASS\t9s\t/somewhere\n', { mode: 0o444 });

        const { status, results } = run('06');
        expect(results).toMatch(/^06-exit-closes\tNOT-RUN\t/);
        expect(status).toBe(1);
    });

    it('leaves no older verdicts behind when docker is not reachable', () => {
        fs.writeFileSync(path.join(out, 'results.tsv'), '06-exit-closes\tPASS\t9s\t/somewhere\n');
        fs.writeFileSync(path.join(dir, 'docker'), '#!/bin/sh\necho "$*" >> "$DOCKER_CALLS"\nexit 1\n');

        expect(run('06')).toEqual({ status: 2, results: '', docker: 'info\n' });
    });

    it('fails when it cannot write its results', () => {
        fs.mkdirSync(path.join(out, 'results.tsv'));

        const { status } = spawnSync('bash', [runScript, path.join(dir, 'x.vsix'), '06'], {
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DOCKER_CALLS: path.join(dir, 'calls'), EDH_OUT: out, TMPDIR: dir },
        });
        expect(status).toBe(2);
    });

    it('builds only the remote variants its rows run on', () => {
        const variants = (docker: string): string[] => [...docker.matchAll(/^build .*--target (\S+)/gm)].map(match => match[1]);

        expect(variants(run('06', '50').docker)).toEqual([]);
        fs.rmSync(path.join(dir, 'calls'));
        expect(variants(run('12', '06').docker)).toEqual(['notmux']);
    });

    it('leaves no key and no state behind', () => {
        run('06');
        expect(fs.readdirSync(dir).sort()).toEqual(['calls', 'docker', 'out', 'x.vsix']);
    });
});
