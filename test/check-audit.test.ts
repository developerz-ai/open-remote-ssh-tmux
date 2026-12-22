import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The dependency-audit gate (`npm run audit:check`, audit.yml): `npm audit`, minus the
// advisories .github/audit-exceptions.json accepts for a limited time. A gate that is red for
// a known reason hides the next real finding, and one that can be green by accident is worse.

const root = path.resolve(__dirname, '..');
const scriptPath = path.join(root, '.github', 'scripts', 'check-audit.js');
const exceptionsPath = path.join(root, '.github', 'audit-exceptions.json');

interface Finding {
    id: string;
    package: string;
    severity: string;
    title: string;
}

interface AuditException {
    ghsa: string;
    package: string;
    reason: string;
    expires: string;
}

interface CheckAuditModule {
    parseReport(stdout: string, status: number | null): Finding[];
    parseExceptions(json: string): AuditException[];
    evaluate(input: { all: Finding[]; production: Finding[]; exceptions: AuditException[]; today: string }): {
        failures: string[];
        warnings: string[];
        accepted: string[];
    };
}

const checkAudit = createRequire(__filename)(scriptPath) as CheckAuditModule;

const TAR_A = 'GHSA-25mm-r35j-6hgm';
const TAR_B = 'GHSA-mhqm-9wj8-w7r4';

function advisory(ghsa: string, name = 'tar', title = `title of ${ghsa}`) {
    return { source: 1, name, dependency: name, title, url: `https://github.com/advisories/${ghsa}`, severity: 'high', range: '<8.0.0' };
}

/** `npm audit --json` (npm 11, auditReportVersion 2), cut down to the fields it always has. */
function report(vulnerabilities: Record<string, { via: unknown[] }> = {}): string {
    const entries = Object.entries(vulnerabilities).map(([name, { via }]) => [name, { name, severity: 'high', isDirect: false, via, effects: [], nodes: [`node_modules/${name}`] }]);
    return JSON.stringify({
        auditReportVersion: 2,
        vulnerabilities: Object.fromEntries(entries) as unknown,
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: entries.length, critical: 0, total: entries.length } },
    });
}

/** Today's shape: two tar advisories, and the packages that are only affected through tar. */
const tarReport = report({
    tar: { via: [advisory(TAR_A), advisory(TAR_B)] },
    pacote: { via: ['tar'] },
    '@zokugun/artifact': { via: ['pacote'] },
});

function exception(overrides: Partial<AuditException> = {}): AuditException {
    return { ghsa: TAR_A, package: 'tar', reason: 'dev tool only', expires: '2027-03-22', ...overrides };
}

describe('check-audit.js: reading npm audit --json', () => {
    it('lists each advisory once, not the packages it reaches through', () => {
        const findings = checkAudit.parseReport(tarReport, 1);

        expect(findings.map(finding => [finding.id, finding.package])).toEqual([[TAR_A, 'tar'], [TAR_B, 'tar']]);
        expect(findings[0]).toMatchObject({ severity: 'high', title: `title of ${TAR_A}` });
    });

    it('reads a clean report as no findings', () => {
        expect(checkAudit.parseReport(report(), 0)).toEqual([]);
    });

    it('keeps an advisory that has no GHSA id, under an id no exception can name', () => {
        const [finding] = checkAudit.parseReport(report({ x: { via: [{ ...advisory('x', 'x'), source: 77, url: 'https://npmjs.com/advisories/77' }] } }), 1);

        expect(finding.id).toBe('npm:77');
    });

    // What npm prints when the registry cannot be reached: valid JSON, and no findings in it.
    it('refuses a registry error', () => {
        const output = JSON.stringify({ message: 'request to https://registry.npmjs.org/ failed', error: { summary: '', detail: '' } });

        expect(() => checkAudit.parseReport(output, 1)).toThrow(/registry\.npmjs\.org\/ failed/);
    });

    it.each([
        ['empty output', '', 1, /not JSON/],
        ['a truncated report', tarReport.slice(0, 200), 1, /not JSON/],
        ['null', 'null', 0, /unexpected shape/],
        ['another report version', JSON.stringify({ auditReportVersion: 1, advisories: {} }), 0, /unexpected shape/],
        ['a report without its totals', JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} }), 0, /unexpected shape/],
        ['totals that disagree with the list', tarReport.replace('"total":3', '"total":4'), 1, /unexpected shape/],
        ['a package affected by something it does not list', report({ pacote: { via: ['tar'] } }), 1, /unexpected shape/],
        ['a package with no cause', report({ pacote: { via: [] } }), 1, /unexpected shape/],
        ['a failure without a finding', report(), 1, /exited 1/],
        ['an exit status npm audit does not use', report(), 7, /exited 7/],
        ['a run that was killed', report(), null, /killed/],
    ])('refuses %s', (_name, stdout, status, message) => {
        expect(() => checkAudit.parseReport(stdout, status)).toThrow(message);
    });
});

describe('check-audit.js: exceptions', () => {
    const all = checkAudit.parseReport(tarReport, 1);
    const today = '2026-12-22';

    it('fails on every advisory nothing accepts', () => {
        const { failures } = checkAudit.evaluate({ all, production: [], exceptions: [], today });

        expect(failures).toHaveLength(2);
        expect(failures[0]).toContain(TAR_A);
        expect(failures[0]).toContain('tar');
    });

    it('accepts a listed advisory and still fails on the one beside it', () => {
        const { failures, accepted, warnings } = checkAudit.evaluate({ all, production: [], exceptions: [exception()], today });

        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain(TAR_B);
        expect(accepted).toHaveLength(1);
        expect(accepted[0]).toContain(TAR_A);
        expect(accepted[0]).toContain('2027-03-22');
        expect(warnings).toEqual([]);
    });

    it('does not accept the same advisory in another package', () => {
        const { failures } = checkAudit.evaluate({ all, production: [], exceptions: [exception({ package: 'pacote' })], today });

        expect(failures).toHaveLength(2);
    });

    it('holds an exception through its last day, and fails the day after, saying so', () => {
        const onlyA = all.slice(0, 1);
        const on = (day: string) => checkAudit.evaluate({ all: onlyA, production: [], exceptions: [exception()], today: day });

        expect(on('2027-03-22').failures).toEqual([]);
        expect(on('2027-03-23').failures).toHaveLength(1);
        expect(on('2027-03-23').failures[0]).toMatch(/exception expired on 2027-03-22/);
    });

    it('reports an exception that matches nothing as stale, without failing', () => {
        const { failures, warnings } = checkAudit.evaluate({ all: [], production: [], exceptions: [exception()], today });

        expect(failures).toEqual([]);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/stale/);
        expect(warnings[0]).toContain(TAR_A);
    });

    it('never accepts an advisory that production dependencies reach', () => {
        const { failures, accepted } = checkAudit.evaluate({ all, production: all.slice(0, 1), exceptions: [exception(), exception({ ghsa: TAR_B })], today });

        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain(TAR_A);
        expect(failures[0]).toMatch(/production/);
        expect(accepted).toHaveLength(1);
        expect(accepted[0]).toContain(TAR_B);
    });

    it('fails on a production finding the full report somehow lacks', () => {
        expect(checkAudit.evaluate({ all: [], production: all, exceptions: [], today }).failures).toHaveLength(2);
    });

    it.each([
        ['not JSON', '[', /not JSON/],
        ['not a list', '{}', /list/],
        ['no reason', JSON.stringify([{ ...exception(), reason: ' ' }]), /reason/],
        ['no package', JSON.stringify([{ ...exception(), package: undefined }]), /package/],
        ['a malformed GHSA id', JSON.stringify([exception({ ghsa: 'GHSA-1' })]), /ghsa/],
        ['no expiry', JSON.stringify([{ ...exception(), expires: undefined }]), /expires/],
        ['another date format', JSON.stringify([exception({ expires: '22-03-2027' })]), /expires/],
        ['a date that does not exist', JSON.stringify([exception({ expires: '2027-02-30' })]), /expires/],
        ['the same advisory twice', JSON.stringify([exception(), exception({ expires: '2099-01-01' })]), /twice/],
    ])('refuses an exceptions file with %s', (_name, json, message) => {
        expect(() => checkAudit.parseExceptions(json)).toThrow(message);
    });

    it('can read the real exceptions file', () => {
        expect(() => checkAudit.parseExceptions(fs.readFileSync(exceptionsPath, 'utf8'))).not.toThrow();
    });
});

// The stub npm is a `#!/bin/sh` script on PATH, which Windows cannot execute.
describe.runIf(process.platform !== 'win32')('check-audit.js: the command', () => {
    let directory: string;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'check-audit-'));
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    /** Run the script with an npm that prints `all`, or `production` for `--omit=dev`. The full
     * audit has to ask for the dev dependencies: under NODE_ENV=production npm leaves them out,
     * and a scan of half the tree would pass as a clean one. */
    function run(all: { stdout: string; status: number }, production: { stdout: string; status: number }, exceptions: unknown, env: NodeJS.ProcessEnv = {}) {
        const write = (name: string, contents: string) => fs.writeFileSync(path.join(directory, name), contents);
        write('all.json', all.stdout);
        write('production.json', production.stdout);
        write('exceptions.json', JSON.stringify(exceptions));
        fs.writeFileSync(path.join(directory, 'npm'), [
            '#!/bin/sh',
            `case "$*" in`,
            `  "audit --json --include=dev") cat "${directory}/all.json"; exit ${all.status} ;;`,
            `  "audit --json --omit=dev --include=prod") cat "${directory}/production.json"; exit ${production.status} ;;`,
            `  *) echo "unexpected: $*" >&2; exit 99 ;;`,
            'esac',
        ].join('\n'), { mode: 0o755 });
        return spawnSync(process.execPath, [scriptPath, '--exceptions', path.join(directory, 'exceptions.json')], {
            cwd: root,
            encoding: 'utf8',
            env: { ...process.env, GITHUB_ACTIONS: '', ...env, PATH: `${directory}${path.delimiter}${process.env.PATH}` },
            timeout: 15_000,
        });
    }

    const clean = { stdout: report(), status: 0 };
    const tar = { stdout: tarReport, status: 1 };
    const farAway = [exception({ expires: '2099-01-01' }), exception({ ghsa: TAR_B, expires: '2099-01-01' })];

    it('exits 0 when nothing is found', () => {
        const result = run(clean, clean, []);
        expect(result.status, result.stderr).toBe(0);
    });

    it('exits 0 when everything found is accepted, and lists what was', () => {
        const result = run(tar, clean, farAway);

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain(TAR_A);
        expect(result.stdout).toContain(TAR_B);
    });

    it('exits 1 on a finding nothing accepts', () => {
        const result = run(tar, clean, farAway.slice(0, 1));

        expect(result.status).toBe(1);
        expect(result.stdout).toMatch(new RegExp(`^FAIL .*${TAR_B}`, 'm'));
    });

    it('exits 1 on a production finding, accepted or not', () => {
        expect(run(tar, tar, farAway).status).toBe(1);
    });

    it.each([
        ['the full audit', { stdout: '{"message":"ECONNREFUSED","error":{}}', status: 1 }, clean],
        ['the production audit', clean, { stdout: '{"message":"ECONNREFUSED","error":{}}', status: 1 }],
    ])('exits 1 when the registry fails %s', (_name, all, production) => {
        const result = run(all, production, []);

        expect(result.status).toBe(1);
        expect(result.stdout).toMatch(/^FAIL .*ECONNREFUSED/m);
    });

    // Advisory titles are other people's text; a line of one must not reach the runner as a
    // workflow command. The annotations go to stderr, so a captured report stays readable.
    it('annotates on GitHub Actions, with advisory text escaped', () => {
        const hostile = { stdout: report({ tar: { via: [advisory(TAR_A, 'tar', '100%\n::stop-commands::x')] } }), status: 1 };
        const result = run(hostile, clean, farAway.slice(1), { GITHUB_ACTIONS: 'true' });

        expect(result.status).toBe(1);
        const commands = result.stderr.split('\n').filter(line => line.startsWith('::'));
        expect(commands.map(line => line.split('::')[1].split(' ')[0])).toEqual(['warning', 'error']);
        expect(commands[1]).toContain('100%25 ::stop-commands::x');
        expect(result.stdout).not.toMatch(/^::/m);
    });
});
