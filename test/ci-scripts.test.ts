import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { compare } from 'semver';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The logic the workflows call lives in .github/scripts, not in YAML, so it can run here:
// against stub tools on PATH, and real git and files. They target the Linux runners, so they are
// tested there only: macOS still ships bash 3.2.

// Run from a git command (`git rebase --exec`, a hook of your own), this suite inherits variables
// that name that command's repository or index: the git commands below would write into it.
for (const name of Object.keys(process.env).filter(variable => variable.startsWith('GIT_'))) {
    delete process.env[name];
}

const root = path.resolve(__dirname, '..');
const scripts = path.join(root, '.github', 'scripts');

describe.runIf(process.platform === 'linux')('.github/scripts', () => {
    let directory: string;
    let bin: string;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-scripts-'));
        bin = path.join(directory, 'bin');
        fs.mkdirSync(bin);
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    const inDirectory = (...names: string[]) => path.join(directory, ...names);

    /** Put an executable on the PATH the script under test sees. */
    function stub(name: string, body: string): void {
        fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
    }

    function run(script: string, args: string[] = [], env: NodeJS.ProcessEnv = {}, cwd = root) {
        const result = spawnSync(path.join(scripts, script), args, {
            cwd,
            encoding: 'utf8',
            env: { ...process.env, ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
            timeout: 20_000,
        });
        expect(result.error).toBeUndefined();
        return { status: result.status, output: result.stdout + result.stderr };
    }

    function lines(file: string): string[] {
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    }

    describe('check.sh', () => {
        // Run in a throwaway repo laid out like this one: the script works on its own
        // checkout, and the real one must not be packaged by a unit test.
        let checkout: string;
        let calls: string;

        beforeEach(() => {
            checkout = inDirectory('checkout');
            calls = inDirectory('calls');
            fs.mkdirSync(path.join(checkout, '.github'), { recursive: true });
            fs.cpSync(scripts, path.join(checkout, '.github', 'scripts'), { recursive: true });
            fs.cpSync(path.join(root, 'bin'), path.join(checkout, 'bin'), { recursive: true });
            fs.writeFileSync(path.join(checkout, 'package.json'), '{}\n');
            execFileSync('git', ['init', '--quiet'], { cwd: checkout });
            execFileSync('git', ['add', 'package.json'], { cwd: checkout });
            stub('npm', '#!/bin/sh\necho "npm $*" >> "$CALLS"\n[ "$*" = "run lint:package" ] && [ -n "$REWRITE" ] && echo "{ }" > package.json\n[ "npm $*" = "$FAILING" ] && exit 3\n[ "$*" = "run package" ] && touch x-1.0.0.vsix\nexit 0\n');
            stub('node', '#!/bin/sh\necho "node $*" >> "$CALLS"\n[ "node $*" = "$FAILING" ] && exit 3\nexit 0\n');
        });

        function check(env: NodeJS.ProcessEnv = {}) {
            const result = spawnSync(path.join(checkout, '.github', 'scripts', 'check.sh'), [], {
                cwd: directory,
                encoding: 'utf8',
                env: { ...process.env, CALLS: calls, ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
                timeout: 20_000,
            });
            expect(result.error).toBeUndefined();
            return { status: result.status, output: result.stdout + result.stderr, calls: lines(calls) };
        }

        const engineGuard = 'node .github/scripts/check-packaging-node.js';
        const vsixGuard = 'node .github/scripts/check-vsix-contents.js ./x-1.0.0.vsix';

        it('packages, tests under coverage and lints', () => {
            const { status, output, calls: called } = check();

            expect(status, output).toBe(0);
            expect([...called].sort()).toEqual([
                engineGuard, vsixGuard, 'npm run lint', 'npm run lint:package', 'npm run package', 'npm run test:coverage',
            ].sort());
        });

        it('checks the packaging Node before packaging, and the vsix after', () => {
            const { calls: called } = check();

            expect(called.indexOf(engineGuard)).toBeLessThan(called.indexOf('npm run package'));
            expect(called.indexOf('npm run package')).toBeLessThan(called.indexOf(vsixGuard));
        });

        it.each([
            'npm run lint:package', engineGuard, 'npm run package', vsixGuard, 'npm run test:coverage', 'npm run lint',
        ])('fails when `%s` fails', (failing) => {
            expect(check({ FAILING: failing }).status).not.toBe(0);
        });

        // fixpack exits 0 after rewriting the manifest, and rewrites it in place: nothing else
        // may be reading package.json meanwhile, so it runs alone and first.
        it('fails on a package.json that fixpack rewrites, before anything else runs', () => {
            const { status, calls: called } = check({ REWRITE: '1' });

            expect(status).not.toBe(0);
            expect(called).toEqual(['npm run lint:package']);
        });
    });

    describe('lint-commits.sh', () => {
        let repo: string;
        let commits: string[];

        function git(...args: string[]): string {
            return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
        }

        beforeEach(() => {
            repo = inDirectory('repo');
            fs.mkdirSync(repo);
            git('init', '--quiet', '--initial-branch=main');
            commits = ['one', 'two', 'three'].map(message => {
                git('commit', '--quiet', '--allow-empty', '-m', message);
                return git('rev-parse', 'HEAD');
            });
            // Told no range, commitlint reads the message from stdin.
            stub('npx', '#!/bin/sh\necho "$*" >> "$CALLS"\ncase "$*" in *--to*) exit "${COMMITLINT_STATUS:-0}";; esac\ncat > "$CALLS.title"\nexit "${TITLE_STATUS:-0}"\n');
        });

        function lint(base: string, head: string, env: NodeJS.ProcessEnv = {}) {
            const calls = inDirectory('commitlint');
            const { status, output } = run('lint-commits.sh', [], { BASE_SHA: base, HEAD_SHA: head, CALLS: calls, ...env }, repo);
            return { status, output, range: lines(calls)[0]?.replace('--no -- commitlint ', ''), title: lines(`${calls}.title`) };
        }

        it('lints exactly the new commits of an ordinary push or pull request', () => {
            expect(lint(commits[0], commits[2])).toMatchObject({ status: 0, range: `--from ${commits[0]} --to ${commits[2]} --verbose` });
        });

        it('fails when commitlint does', () => {
            expect(lint(commits[0], commits[2], { COMMITLINT_STATUS: '1' }).status).toBe(1);
        });

        // Each is a base `<base>..<head>` cannot use: CI must not red on history it cannot change.
        it.each([
            ['is all zeros (a new branch)', () => '0'.repeat(40)],
            ['is not in this clone (force-push)', () => 'a'.repeat(40)],
            ['is on a diverged history', () => git('commit-tree', '-m', 'elsewhere', `${commits[0]}^{tree}`)],
        ])('lints the head commit alone when the base %s', (_name, base) => {
            expect(lint(base(), commits[2])).toMatchObject({ status: 0, range: `--from ${commits[2]}^ --to ${commits[2]} --verbose` });
        });

        it('lints a root commit, which has no parent to start from', () => {
            expect(lint('0'.repeat(40), commits[0])).toMatchObject({ status: 0, range: `--to ${commits[0]} --verbose` });
        });

        it('refuses to run without a head commit', () => {
            expect(lint(commits[0], '').status).not.toBe(0);
        });

        // The title is whatever somebody typed: it reaches commitlint as text, and nothing else.
        it('lints a pull request title with its number, as the subject it becomes on main', () => {
            const PR_TITLE = 'fix: "quotes", $HOME, `touch a` $(touch b); touch c';
            expect(lint(commits[0], commits[2], { PR_TITLE, PR_NUMBER: '7' })).toMatchObject({ status: 0, title: [`${PR_TITLE} (#7)`] });
            expect(fs.readdirSync(repo)).toEqual(['.git']);
        });

        it.each([
            ['the commits', { COMMITLINT_STATUS: '1' }],
            ['the title', { TITLE_STATUS: '1' }],
        ])('lints both, and fails when only %s are refused', (_name, refused) => {
            expect(lint(commits[0], commits[2], { PR_TITLE: 'deps: x', PR_NUMBER: '7', ...refused })).toMatchObject({ status: 1, title: ['deps: x (#7)'] });
        });

        it('has no title to lint on a push', () => {
            expect(lint(commits[0], commits[2])).toMatchObject({ status: 0, title: [] });
        });
    });

    describe('lint-workflows.sh', () => {
        let repo: string;

        function commit(file: string): string {
            fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
            fs.writeFileSync(path.join(repo, file), file);
            const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
            git('add', '.');
            git('commit', '--quiet', '-m', file);
            return git('rev-parse', 'HEAD');
        }

        beforeEach(() => {
            repo = inDirectory('repo');
            fs.mkdirSync(repo);
            execFileSync('git', ['init', '--quiet'], { cwd: repo });
            stub('npm', '#!/bin/sh\necho "$*" >> "$CALLS"\nexit 14\n');
        });

        function lint(base: string, head: string) {
            const calls = inDirectory('npm-calls');
            const { status } = run('lint-workflows.sh', [], { BASE_SHA: base, HEAD_SHA: head, CALLS: calls }, repo);
            return { status, calls: lines(calls) };
        }

        it('fails with zizmor when the pull request changes a workflow', () => {
            const base = commit('README.md');
            expect(lint(base, commit('.github/workflows/ci.yml'))).toEqual({ status: 14, calls: ['run ci:lint'] });
        });

        it('leaves every other pull request alone', () => {
            const base = commit('.github/workflows/ci.yml');
            expect(lint(base, commit('README.md'))).toEqual({ status: 0, calls: [] });
        });

        it('lints when it cannot tell what changed', () => {
            expect(lint('a'.repeat(40), commit('README.md'))).toEqual({ status: 14, calls: ['run ci:lint'] });
        });
    });

    describe('audit-report.sh', () => {
        const title = 'Scheduled audit: npm audit / zizmor findings';
        let summary: string;
        let calls: string;

        beforeEach(() => {
            summary = inDirectory('summary');
            calls = inDirectory('gh-calls');
            fs.writeFileSync(inDirectory('npm-audit.txt'), 'FAIL GHSA-aaaa-bbbb-cccc tar\n');
            fs.writeFileSync(inDirectory('zizmor.txt'), 'No findings to report.\n');
            stub('gh', [
                '#!/bin/sh',
                'echo "$*" >> "$CALLS"',
                'case "$1 $2" in',
                '  "api repos/o/r") [ -n "$HAS_ISSUES" ] || exit 1; echo "$HAS_ISSUES" ;;',
                '  "issue list") echo "$OPEN_ISSUE" ;;',
                '  "issue "*) [ -z "$ISSUE_FAILS" ] || { echo "HTTP 500" >&2; exit 1; } ;;',
                '  *) echo "unexpected: gh $*" >&2; exit 99 ;;',
                'esac',
            ].join('\n'));
        });

        function report(env: NodeJS.ProcessEnv) {
            const { status, output } = run('audit-report.sh', [], {
                NPM_AUDIT_STATUS: '0', ZIZMOR_STATUS: '0', HAS_ISSUES: 'false', ISSUE_TITLE: title,
                GITHUB_REPOSITORY: 'o/r', RUN_URL: 'https://example.com/run/1', GITHUB_STEP_SUMMARY: summary, CALLS: calls, ...env,
            }, directory);
            return { status, output, summary: fs.readFileSync(summary, 'utf8'), issueCalls: lines(calls).filter(call => call.startsWith('issue')) };
        }

        it('is green on a clean run, with the report in the summary', () => {
            const result = report({});

            expect(result.status, result.output).toBe(0);
            expect(result.summary).toContain('No findings to report.');
            expect(result.output).not.toContain('::error');
            expect(result.issueCalls).toEqual([]);
        });

        // What broke: with issues disabled `gh issue` fails, and the findings went nowhere.
        it.each([
            ['npm audit', { NPM_AUDIT_STATUS: '1' }],
            ['zizmor', { ZIZMOR_STATUS: '14' }],
            // The audit step died before it could record one.
            ['npm audit', { NPM_AUDIT_STATUS: '' }],
        ])('is red on a %s finding %j, annotated and in the summary, with issues disabled', (tool, env) => {
            const result = report(env);

            expect(result.status).toBe(1);
            expect(result.output).toMatch(new RegExp(`^::error title=${tool}::`, 'm'));
            expect(result.summary).toContain('GHSA-aaaa-bbbb-cccc');
            expect(result.issueCalls).toEqual([]);
        });

        it('opens the tracking issue when the repository has issues, and is still red', () => {
            const result = report({ NPM_AUDIT_STATUS: '1', HAS_ISSUES: 'true' });

            expect(result.status).toBe(1);
            expect(result.issueCalls[1]).toContain(`issue create --title ${title}`);
        });

        it('comments on the tracking issue that is already open', () => {
            expect(report({ ZIZMOR_STATUS: '14', HAS_ISSUES: 'true', OPEN_ISSUE: '7' }).issueCalls[1]).toMatch(/^issue comment 7 /);
        });

        it('closes the tracking issue on a clean run', () => {
            const result = report({ HAS_ISSUES: 'true', OPEN_ISSUE: '7' });

            expect(result.status, result.output).toBe(0);
            expect(result.issueCalls[1]).toMatch(/^issue close 7 /);
        });

        // The verdict is the audit's. Trouble with the issue is a warning beside it, never a
        // finding of its own, and never a reason to lose one.
        it.each([
            ['the API cannot say whether issues are on', { HAS_ISSUES: '' }],
            ['writing the issue fails', { HAS_ISSUES: 'true', OPEN_ISSUE: '7', ISSUE_FAILS: '1' }],
        ])('warns and keeps the verdict when %s', (_name, env) => {
            const clean = report(env);
            expect(clean.status, clean.output).toBe(0);
            expect(clean.output).toMatch(/^::warning /m);

            const red = report({ ...env, NPM_AUDIT_STATUS: '1' });
            expect(red.status).toBe(1);
            expect(red.output).toMatch(/^::error /m);
            expect(red.output).toMatch(/^::warning /m);
        });

        it('keeps a huge report under the 1 MiB GitHub accepts for a summary, saying it was cut', () => {
            fs.writeFileSync(inDirectory('zizmor.txt'), 'x'.repeat(3 * 1024 * 1024));
            const result = report({ ZIZMOR_STATUS: '14' });

            expect(result.status).toBe(1);
            expect(result.summary.length).toBeLessThan(1024 * 1024);
            expect(result.summary).toContain('truncated');
            expect(result.summary).toContain('GHSA-aaaa-bbbb-cccc');
        });
    });

    describe('release.sh', () => {
        const tag = 'v1.0.0';
        const asset = 'ext-1.0.0.vsix';
        let remote: string;
        let vsix: string;

        interface Release {
            body: string;
            isDraft: boolean;
            title?: string;
            flags?: string[];
            assets: { name: string; state: string }[];
        }

        const sha256 = (contents: string) => createHash('sha256').update(contents).digest('hex');
        const readRelease = () => JSON.parse(fs.readFileSync(path.join(remote, 'release.json'), 'utf8')) as Release;
        const readAsset = (name: string) => fs.readFileSync(path.join(remote, name), 'utf8');

        /** A release already on GitHub, holding `assets` (name to contents). */
        function existing(assets: Record<string, string>, overrides: Partial<Release> = {}): void {
            const release: Release = { body: `Release v1.0.0\n\n## Checksum (SHA-256)\n${sha256('some older build')}\n`, isDraft: false, assets: [], ...overrides };
            for (const [name, contents] of Object.entries(assets)) {
                fs.writeFileSync(path.join(remote, name), contents);
                release.assets.push({ name, state: 'uploaded' });
            }
            fs.writeFileSync(path.join(remote, 'release.json'), JSON.stringify(release));
        }

        beforeEach(() => {
            remote = inDirectory('remote');
            fs.mkdirSync(remote);
            vsix = inDirectory(asset);
            fs.writeFileSync(vsix, 'built now');
            fs.writeFileSync(inDirectory('changes.md'), '- a `change` costing $5\n');
            // Just enough of `gh release`: one release, its assets as files beside it.
            stub('gh', `#!${process.execPath}
const fs = require('fs'), path = require('path');
const [, verb, tag, ...rest] = process.argv.slice(2);
const at = name => path.join(process.env.REMOTE, name);
const fail = message => { console.error(message); process.exit(1); };
if (process.env.GH_FAILS === verb) fail('HTTP 502: Bad Gateway');
const release = fs.existsSync(at('release.json')) ? JSON.parse(fs.readFileSync(at('release.json'), 'utf8')) : undefined;
const save = value => fs.writeFileSync(at('release.json'), JSON.stringify(value));
const value = flag => rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined;
const files = rest.filter((arg, i) => /\\.(vsix|sha256)$/.test(arg) && !/^--/.test(rest[i - 1] ?? ''));
const upload = target => files.forEach(file => {
    const name = path.basename(file);
    if (target.assets.some(entry => entry.name === name) && !rest.includes('--clobber')) fail('asset already exists: ' + name);
    if (process.env.CUT_OFF_BEFORE === name) { save(target); fail('connection reset'); }
    fs.copyFileSync(file, at(name));
    target.assets = target.assets.filter(entry => entry.name !== name).concat({ name, state: 'uploaded' });
});
if (verb !== 'create' && !release) fail('release not found');
if (verb === 'view') console.log(JSON.stringify(release));
else if (verb === 'create') {
    if (release) fail('a release with the same tag name already exists');
    const created = { isDraft: false, title: value('--title'), body: fs.readFileSync(value('--notes-file'), 'utf8'), flags: rest, assets: [] };
    upload(created);
    save(created);
}
else if (verb === 'upload') { upload(release); save(release); }
else if (verb === 'delete-asset') { save({ ...release, assets: release.assets.filter(entry => entry.name !== rest[0]) }); }
else if (verb === 'download') {
    if (!release.assets.some(entry => entry.name === value('--pattern'))) fail('no assets match the file pattern');
    fs.copyFileSync(at(value('--pattern')), value('--output'));
}
else if (verb === 'edit') {
    if (value('--notes-file')) release.body = fs.readFileSync(value('--notes-file'), 'utf8');
    if (rest.includes('--draft=false')) release.isDraft = false;
    save({ ...release, flags: rest });
}
else fail('unexpected: gh release ' + verb);
`);
        });

        function release(flags: string[] = [], env: NodeJS.ProcessEnv = {}) {
            return run('release.sh', [tag, vsix, inDirectory('changes.md'), ...flags], {
                REMOTE: remote, GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', ...env,
            }, directory);
        }

        /** What the README tells users to run on a downloaded release. */
        function verifies(): boolean {
            return spawnSync('sha256sum', ['--check', '--strict', `${asset}.sha256`], { cwd: remote }).status === 0;
        }

        it('creates the release with the vsix, its checksum file and the notes', () => {
            const { status, output } = release(['--prerelease', '--target', 'abc']);

            expect(status, output).toBe(0);
            expect(readAsset(asset)).toBe('built now');
            expect(verifies()).toBe(true);
            expect(readRelease()).toMatchObject({ title: tag, isDraft: false });
            expect(readRelease().flags).toEqual(expect.arrayContaining(['--prerelease', '--target', 'abc']));
            const { body } = readRelease();
            expect(body).toContain('- a `change` costing $5');
            expect(body).toContain(`https://github.com/o/r/releases/download/${tag}/${asset}`);
            expect(body).toContain(sha256('built now'));
        });

        // `gh release view ... || echo ""` took any failure for "no release": the run went on
        // to publish a second build over the one users had already downloaded.
        it('stops when GitHub cannot say whether the release exists', () => {
            existing({ [asset]: 'released' });
            const { status, output } = release([], { GH_FAILS: 'view' });

            expect(status).not.toBe(0);
            expect(output).toContain('HTTP 502');
            expect(readAsset(asset)).toBe('released');
        });

        it('leaves a complete release alone, and hands back the released vsix', () => {
            existing({ [asset]: 'released', [`${asset}.sha256`]: `${sha256('released')}  ${asset}\n` },
                { body: `Release v1.0.0\n\n## Checksum (SHA-256)\n${sha256('released')}\n` });
            const before = readRelease();
            const { status, output } = release();

            expect(status, output).toBe(0);
            expect(readRelease()).toEqual(before);
            expect(readAsset(asset)).toBe('released');
            expect(fs.readFileSync(vsix, 'utf8'), 'Open VSX gets the same bytes as GitHub').toBe('released');
        });

        it('adds a missing checksum file, of the released vsix and not of this build', () => {
            existing({ [asset]: 'released' });
            const { status, output } = release();

            expect(status, output).toBe(0);
            expect(readAsset(asset)).toBe('released');
            expect(readAsset(`${asset}.sha256`)).toContain(sha256('released'));
            expect(verifies()).toBe(true);
        });

        // The run before uploaded its build, then failed to edit the notes: they still state the
        // checksum of the build before it, and nothing else would ever correct them.
        it('corrects notes of ours that state another checksum than the released vsix has', () => {
            existing({ [asset]: 'released', [`${asset}.sha256`]: `${sha256('released')}  ${asset}\n` },
                { body: `Release v1.0.0\n\n## Checksum (SHA-256)\n${sha256('lost build')}\n` });
            const { status, output } = release();

            expect(status, output).toBe(0);
            expect(readAsset(asset)).toBe('released');
            expect(readRelease().body).toContain(sha256('released'));
            expect(readRelease().body).not.toContain(sha256('lost build'));
        });

        it('finishes on the retry after the notes could not be edited', () => {
            existing({});
            expect(release([], { GH_FAILS: 'edit' }).status).not.toBe(0);
            fs.writeFileSync(vsix, 'built again');
            const { status, output } = release();

            expect(status, output).toBe(0);
            expect(readAsset(asset)).toBe('built now');
            expect(verifies()).toBe(true);
            expect(readRelease().body).toContain(sha256('built now'));
        });

        it.each([
            ['', sha256('lost build')],
            ['text', sha256('lost build')],
            ['', sha256('lost build').toUpperCase()],
            ['', 'TODO'],
        ])('corrects the checksum only, keeping what was added to the notes since (fence "%s", %s)', (label, stale) => {
            const body = (checksum: string) => `Release v1.0.0\n\n## Checksum (SHA-256)\n\`\`\`${label}\n${checksum}\n\`\`\`\n\n**Upgrading:** read this first.\n`;
            existing({ [asset]: 'released', [`${asset}.sha256`]: `${sha256('released')}  ${asset}\n` }, { body: body(stale) });
            const { status, output } = release();

            expect(status, output).toBe(0);
            expect(readRelease().body.trim()).toBe(body(sha256('released')).trim());
        });

        // Cut off after the vsix, beside the checksum of the build before it: the next run took
        // the pair for a tampered release and refused it, every time.
        it('finishes on the retry after an upload was cut off beside a leftover checksum', () => {
            existing({ [`${asset}.sha256`]: `${sha256('lost build')}  ${asset}\n` });
            expect(release([], { CUT_OFF_BEFORE: `${asset}.sha256` }).status).not.toBe(0);
            expect(readAsset(asset)).toBe('built now');
            fs.writeFileSync(vsix, 'built again');
            const { status, output } = release();

            expect(status, output).toBe(0);
            expect(readAsset(asset), 'users may already have it').toBe('built now');
            expect(verifies()).toBe(true);
            expect(readRelease().body).toContain(sha256('built now'));
        });

        it.each(['See the attached checksum.', 'Pending.'])('leaves words under the checksum heading alone: %s', (words) => {
            const body = `Release v1.0.0\n\n## Checksum (SHA-256)\n${words}\n`;
            existing({ [asset]: 'released', [`${asset}.sha256`]: `${sha256('released')}  ${asset}\n` }, { body });

            expect(release().status).toBe(0);
            expect(readRelease().body).toBe(body);
        });

        it('never edits hand-written notes of a complete release', () => {
            existing({ [asset]: 'released' }, { body: 'My own words.' });

            expect(release().status).toBe(0);
            expect(readRelease().body).toBe('My own words.');
        });

        it('refuses a released vsix that does not match its published checksum', () => {
            existing({ [asset]: 'tampered', [`${asset}.sha256`]: `${sha256('released')}  ${asset}\n` });
            const { status, output } = release();

            expect(status).not.toBe(0);
            expect(output).toContain('::error::');
            expect(readAsset(`${asset}.sha256`)).toContain(sha256('released'));
        });

        it.each([
            ['is missing', {}, []],
            ['never finished uploading', {}, [{ name: asset, state: 'starter' }]],
            ['is missing beside a leftover checksum', { [`${asset}.sha256`]: `${sha256('lost build')}  ${asset}\n` }, []],
        ])('completes a release whose vsix %s', (_name, assets, unfinished) => {
            existing(assets as Record<string, string>, { assets: unfinished });
            const { status, output } = release();

            expect(status, output).toBe(0);
            expect(readAsset(asset)).toBe('built now');
            expect(verifies()).toBe(true);
            expect(readRelease().body, 'the notes state the checksum of the vsix that is there').toContain(sha256('built now'));
        });

        it('keeps notes someone wrote by hand when it adds the files', () => {
            existing({}, { body: 'My own words.' });

            expect(release().status).toBe(0);
            expect(readAsset(asset)).toBe('built now');
            expect(readRelease().body).toBe('My own words.');
        });

        // A run that died between create and publish: nobody can have downloaded a draft, and
        // its build may be of another commit.
        it('finishes a leftover draft with this build, and publishes it', () => {
            existing({ [asset]: 'never published', [`${asset}.sha256`]: 'stale' }, { isDraft: true });
            const { status, output } = release(['--target', 'abc']);

            expect(status, output).toBe(0);
            expect(readRelease().isDraft).toBe(false);
            expect(readRelease().flags).toEqual(expect.arrayContaining(['--target', 'abc']));
            expect(readAsset(asset)).toBe('built now');
            expect(verifies()).toBe(true);
        });

        it.each(['create', 'upload', 'download', 'edit'])('fails when `gh release %s` does', (verb) => {
            if (verb === 'download') {
                existing({ [asset]: 'released' });
            }
            else if (verb !== 'create') {
                existing({}, { isDraft: true });
            }

            expect(release([], { GH_FAILS: verb }).status).not.toBe(0);
        });

        it('fails without a vsix', () => {
            fs.rmSync(vsix);

            expect(release().status).not.toBe(0);
            expect(fs.existsSync(path.join(remote, 'release.json'))).toBe(false);
        });
    });
});

// The `rows` input reaches edh.yml's scripts as one string, which the API lets hold newlines:
// `read` stops at the first, and the rows below it were silently not run.
describe.runIf(process.platform === 'linux')('edh.yml row input', () => {
    const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'edh.yml'), 'utf8');
    const rowScripts = [...workflow.matchAll(/^ {8}run: \|\n((?: {10}.*\n)+)/gm)].map(match => match[1]).filter(script => script.includes('ROWS'));

    it('has the two scripts this is about', () => {
        expect(rowScripts).toHaveLength(2);
    });

    it.each(rowScripts)('reaches the driver whole: %s', (script) => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'edh-rows-'));
        try {
            fs.mkdirSync(path.join(directory, 'test/rig/edh'), { recursive: true });
            fs.writeFileSync(path.join(directory, 'test/rig/edh/run.sh'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
            const rows = (input: string) => {
                const result = spawnSync('bash', ['-e', '-c', script], { cwd: directory, encoding: 'utf8', env: { ...process.env, ROWS: input, SHARD: '1/4' } });
                expect(result.status, result.stderr).toBe(0);
                return result.stdout.split('\n').filter(line => /^(\d|\*)/.test(line) && line !== '1/4');
            };

            expect(rows('06 07-churn')).toEqual(['06', '07-churn']);
            expect(rows('06 07-churn\n08\r\n\n 09\n')).toEqual(['06', '07-churn', '08', '09']);
            expect(rows('* 06'), 'a row name is never a glob').toEqual(['*', '06']);
            expect(rows('')).toEqual([]);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});

describe.runIf(process.platform === 'linux')('test/rig/run.sh', () => {
    let directory: string;
    let calls: string;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-run-'));
        calls = path.join(directory, 'calls');
        const stub = (name: string, body: string) => fs.writeFileSync(path.join(directory, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        // `docker compose --project-name <p> --file <f> <verb> ...` is logged from <verb> on.
        stub('docker', [
            '[ "$1" = info ] && exit "${DOCKER_INFO:-0}"',
            '[ "$1 $2" = "compose version" ] && exit 0',
            '[ "$1" = compose ] && shift 5',
            'echo "docker $*" >> "$CALLS"',
            'case "$1" in',
            '  config) printf "tmux-3.4\\ntmux-2.6\\n" ;;',
            '  port) echo "127.0.0.1:4242" ;;',
            '  save) echo image > "$3" ;;',
            'esac',
        ].join('\n'));
        stub('npx', 'echo "npx $* targets=$RIG_TARGETS" >> "$CALLS"\nexit "${VITEST_STATUS:-0}"');
        stub('ssh-keygen', 'for last; do :; done\necho key > "$last"\necho key.pub > "$last.pub"');
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    function rig(args: string[], env: NodeJS.ProcessEnv = {}) {
        const result = spawnSync(path.join(root, 'test', 'rig', 'run.sh'), args, {
            encoding: 'utf8',
            env: { ...process.env, CI: '', ...env, CALLS: calls, PATH: `${directory}${path.delimiter}${process.env.PATH}` },
            timeout: 20_000,
        });
        expect(result.error).toBeUndefined();
        const called = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [];
        const verbs = called.map(call => call.split(' ')[1]);
        return { status: result.status, output: result.stdout + result.stderr, called, verbs };
    }

    it('builds, starts and tests every version of the matrix, and tears it down', () => {
        const { status, output, called } = rig([]);

        expect(status, output).toBe(0);
        expect(called).toContain('docker build tmux-2.6 tmux-3.4');
        expect(called).toContain('docker up --detach --no-build --wait tmux-2.6 tmux-3.4');
        expect(called.find(call => call.startsWith('npx'))).toContain('targets=2.6=127.0.0.1:4242,3.4=127.0.0.1:4242');
        expect(called[called.length - 1]).toMatch(/^docker down /);
    });

    it('gives every test file a worker of its own', () => {
        const files = fs.readdirSync(path.join(root, 'test', 'integration')).filter(name => name.endsWith('.itest.ts'));

        expect(rig(['3.4']).called.find(call => call.startsWith('npx'))).toContain(`--project integration --maxWorkers=${files.length} `);
    });

    it('saves the image it had to build, and next time loads it instead', () => {
        const images = path.join(directory, 'images');
        const first = rig(['--image-dir', images, '3.4']);
        expect(first.status, first.output).toBe(0);
        expect(first.verbs).toEqual(['build', 'save', 'up', 'port', '--no', 'down']);
        expect(fs.readdirSync(images)).toEqual(['tmux-3.4.tar']);

        fs.rmSync(calls);
        const second = rig(['--image-dir', images, '3.4']);
        expect(second.status, second.output).toBe(0);
        expect(second.verbs).toEqual(['load', 'up', 'port', '--no', 'down']);
    });

    it('builds only the versions the image directory lacks', () => {
        const images = path.join(directory, 'images');
        rig(['--image-dir', images, '3.4']);
        fs.rmSync(calls);

        expect(rig(['--image-dir', images, '2.6', '3.4']).called).toContain('docker build tmux-2.6');
    });

    it('fails when the tests do, and still tears the rig down', () => {
        const { status, verbs } = rig(['3.4'], { VITEST_STATUS: '1' });

        expect(status).toBe(1);
        expect(verbs[verbs.length - 1]).toBe('down');
    });

    it.each([
        ['', ['3.4'], 0],
        ['true', ['3.4'], 1],
        // bin/check --full asked for the rig by name: skipping it is not a pass.
        ['', ['--require-docker', '3.4'], 1],
        ['', ['3.4', '--require-docker'], 1],
    ])('without docker and CI=%j, `%j` exits %i', (ci, args, expected) => {
        const { status, verbs } = rig(args, { CI: ci, DOCKER_INFO: '1' });

        expect(status).toBe(expected);
        expect(verbs).toEqual([]);
    });
});

describe('next-preview.js', () => {
    const { nextPreview } = createRequire(__filename)(path.join(scripts, 'next-preview.js')) as { nextPreview(tags: string[], tagsHere?: string[]): string };

    it('is the first beta of the next patch after a stable release', () => {
        expect(nextPreview(['v1.4.2', 'v1.5.1', 'v1.5.0'])).toBe('1.5.2-beta.0');
    });

    it('counts up from the newest preview', () => {
        expect(nextPreview(['v1.5.1', 'v1.5.2-beta.0', 'v1.5.2-beta.1'])).toBe('1.5.2-beta.2');
        expect(nextPreview(['v1.5.2-beta.9', 'v1.5.2-beta.10'])).toBe('1.5.2-beta.11');
    });

    // `git tag --sort=-v:refname` puts v1.5.2-beta.0 above v1.5.2, so the preview after
    // releasing 1.5.2 would have been 1.5.2-beta.1: older than what users already run.
    it('moves past a release that had previews', () => {
        expect(nextPreview(['v1.5.2-beta.0', 'v1.5.2'])).toBe('1.5.3-beta.0');
    });

    // `beta` sorts before `rc`: counting on from the rc gave 1.2.1-beta.0, which is older than it,
    // and here an existing release, whose old vsix release.sh would then have kept.
    it.each([
        [['v1.2.1-rc.0', 'v1.2.1-beta.0'], '1.2.2-beta.0'],
        [['v1.2.1-rc.0'], '1.2.2-beta.0'],
        [['v1.2.1-alpha.3'], '1.2.1-beta.0'],
        [['v1.2.1-beta'], '1.2.1-beta.0'],
        [['v2.0.0-rc.1', 'v1.9.0', 'v2.0.0-beta.7'], '2.0.1-beta.0'],
    ])('is newer than every one of %j', (tags, expected) => {
        const next = nextPreview(tags);

        expect(next).toBe(expected);
        expect(tags.filter(tag => compare(next, tag) <= 0)).toEqual([]);
    });

    // A run that died after publishing the tag: running it again finishes that preview.
    it('is the same preview again on a commit that has one', () => {
        expect(nextPreview(['v1.5.1', 'v1.5.2-beta.0'], ['v1.5.2-beta.0'])).toBe('1.5.2-beta.0');
        expect(nextPreview(['v1.5.2-beta.0+linux', 'v1.5.2-beta.0'], ['v1.5.2-beta.0+linux']), 'that tag, not its twin').toBe('1.5.2-beta.0+linux');
    });

    // Its old commit under a new number would have become the newest preview.
    it('stays the old preview when a failed run is repeated after a newer one', () => {
        expect(nextPreview(['v1.5.2-beta.0', 'v1.5.2-beta.1'], ['v1.5.2-beta.0'])).toBe('1.5.2-beta.0');
    });

    it('is a new version when the newest tag on this commit is no preview', () => {
        expect(nextPreview(['v1.5.2-beta.0', 'v1.5.2'], ['v1.5.2-beta.0', 'v1.5.2'])).toBe('1.5.3-beta.0');
        expect(nextPreview(['v1.5.2-rc.0'], ['v1.5.2-rc.0'])).toBe('1.5.3-beta.0');
    });

    it('reads the tags of the repository it runs in, and which of them are on this commit', () => {
        const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'next-preview-'));
        try {
            const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: repo });
            const print = () => execFileSync(process.execPath, [path.join(scripts, 'next-preview.js')], { cwd: repo, encoding: 'utf8' }).trim();
            git('init', '--quiet');
            git('commit', '--quiet', '--allow-empty', '-m', 'one');
            git('tag', '-m', 'x', 'v1.0.0');
            expect(print()).toBe('1.0.1-beta.0');
            git('tag', '-m', 'x', 'v1.0.1-beta.0');
            expect(print()).toBe('1.0.1-beta.0');
            git('commit', '--quiet', '--allow-empty', '-m', 'two');
            expect(print()).toBe('1.0.1-beta.1');
        } finally {
            fs.rmSync(repo, { recursive: true, force: true });
        }
    });

    it('ignores tags that are not versions', () => {
        expect(nextPreview(['v1.5.1', 'archive/fix/2026-11-26', 'v2-notes', '9.9.9'])).toBe('1.5.2-beta.0');
    });

    it('refuses to guess without a version tag', () => {
        expect(() => nextPreview(['archive/x'])).toThrow(/version tag/);
    });
});
