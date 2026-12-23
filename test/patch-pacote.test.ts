import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// scripts/patch-pacote.js adapts pacote 22.0.2 to the tar 8 API the override
// now pins. It is coupled to ONE pacote release by two byte-exact anchors in
// lib/fetcher.js. These tests run the real script against a synthesized pacote
// tree (the real node_modules/pacote must never be mutated by a test), copying
// the script into <tmp>/scripts/ because it derives its root from __dirname.
// They pin the safety properties:
//   - pristine 22.0.2 tree: both patches land, exit 0, re-run is a no-op;
//   - any altered anchor, or a version drift, exits 1 with fetcher.js untouched
//     (the write is all-or-nothing) and stderr names the anchor/version;
//   - the patched #extract uses tar 8's promise/input API and the filter uses
//     the (path, entry) signature, with pure helpers for those invariants.

const scriptPath = path.resolve(__dirname, '..', 'scripts', 'patch-pacote.js');

const TARGET = '22.0.2';

// The pristine pacote 22.0.2 bytes. These MUST match scripts/patch-pacote.js's
// anchors; the test below asserts that against the script source so a drift
// between the two cannot make the fixture tests vacuous.
const EXTRACT_ANCHOR = [
    '  #extract (dest, tarball) {',
    '    const extractor = tar.x(this.#tarxOptions({ cwd: dest }))',
    '    const p = new Promise((resolve, reject) => {',
    '      extractor.on(\'end\', () => {',
    '        resolve({',
    '          resolved: this.resolved,',
    '          integrity: this.integrity && String(this.integrity),',
    '          from: this.from,',
    '        })',
    '      })',
    '',
    '      extractor.on(\'error\', er => {',
    '        log.warn(\'tar\', er.message)',
    '        log.silly(\'tar\', er)',
    '        reject(er)',
    '      })',
    '',
    '      tarball.on(\'error\', er => reject(er))',
    '    })',
    '',
    '    tarball.pipe(extractor)',
    '    return p',
    '  }',
].join('\n');

const FILTER_ANCHOR = '      filter: (name, entry) => {';

const FETCHER_FIXTURE = [
    `'use strict';`,
    'const tar = require(\'tar\')',
    'class FetcherBase {',
    EXTRACT_ANCHOR,
    '',
    '  #tarxOptions ({ cwd }) {',
    '    return {',
    '      cwd,',
    FILTER_ANCHOR,
    '        return true',
    '      },',
    '    }',
    '  }',
    '}',
    'module.exports = FetcherBase',
    '',
].join('\n');

interface Fixture {
    root: string;
    fetcherPath: string;
    run(): { status: number | null; stdout: string; stderr: string };
}

function makeFixture(
    options: { manifestPin?: string; installedVersion?: string; fetcher?: string } = {}
): Fixture {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-pacote-'));
    const scriptsDir = path.join(root, 'scripts');
    const pacoteDir = path.join(root, 'node_modules', 'pacote');
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(path.join(pacoteDir, 'lib'), { recursive: true });

    fs.copyFileSync(scriptPath, path.join(scriptsDir, 'patch-pacote.js'));
    fs.writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ overrides: { pacote: options.manifestPin ?? TARGET } })
    );
    fs.writeFileSync(
        path.join(pacoteDir, 'package.json'),
        JSON.stringify({ name: 'pacote', version: options.installedVersion ?? TARGET })
    );
    const fetcherPath = path.join(pacoteDir, 'lib', 'fetcher.js');
    fs.writeFileSync(fetcherPath, options.fetcher ?? FETCHER_FIXTURE);

    return {
        root,
        fetcherPath,
        run() {
            // process.execPath, not /bin/sh: runs the same on Windows.
            const result = spawnSync(process.execPath, [path.join(scriptsDir, 'patch-pacote.js')], {
                encoding: 'utf8',
            });
            return { status: result.status, stdout: result.stdout, stderr: result.stderr };
        },
    };
}

interface PatchModule {
    patchFetcherSource(source: string): { patched: string; alreadyPatched: boolean };
    EXTRACT_ANCHOR: string;
    EXTRACT_REPLACEMENT: string;
    FILTER_ANCHOR: string;
    FILTER_REPLACEMENT: string;
    SENTINEL: string;
    TARGET_PACOTE_VERSION: string;
}

// The script is CommonJS and guards its CLI behind `require.main === module`,
// so importing it here loads the pure helpers without patching the real tree.
const patch = createRequire(__filename)(scriptPath) as PatchModule;

describe('scripts/patch-pacote.js', () => {
    let fixture: Fixture | undefined;

    beforeEach(() => {
        fixture = undefined;
    });

    afterEach(() => {
        if (fixture) {
            fs.rmSync(fixture.root, { recursive: true, force: true });
        }
    });

    it('patches a pristine 22.0.2 tree (both anchors) and exits 0', () => {
        fixture = makeFixture();
        const result = fixture.run();
        expect(result.status, result.stderr).toBe(0);

        const patched = fs.readFileSync(fixture.fetcherPath, 'utf8');
        expect(patched).toContain(patch.SENTINEL);
        // tar 8 extraction: bytes via `input`, awaited as a promise, no pipe.
        expect(patched).toContain('return tarball.concat().then(data => tar.x({');
        expect(patched).toContain('input: data,');
        expect(patched).toContain('})).then(() => ({');
        expect(patched).not.toContain('tarball.pipe(extractor)');
        expect(patched).not.toContain('const extractor = tar.x(');
        // tar 8's filter takes (path, entry).
        expect(patched).toContain('filter: (path, entry) => {');
        expect(patched).not.toContain('filter: (name, entry) => {');
        // The result object keeps pacote's fields.
        for (const field of ['resolved: this.resolved', 'integrity: this.integrity', 'from: this.from']) {
            expect(patched).toContain(field);
        }
        // No temp file left behind by the atomic write.
        expect(fs.existsSync(`${fixture.fetcherPath}.patching`)).toBe(false);
    });

    it('is idempotent: a second run exits 0 and leaves the file byte-identical', () => {
        fixture = makeFixture();
        const first = fixture.run();
        expect(first.status, first.stderr).toBe(0);
        const once = fs.readFileSync(fixture.fetcherPath);

        const second = fixture.run();
        expect(second.status, second.stderr).toBe(0);
        expect(second.stdout).toContain('already patched');
        expect(fs.readFileSync(fixture.fetcherPath).equals(once)).toBe(true);
    });

    it.each([
        [1, 'const extractor = tar.x(this.#tarxOptions({ cwd: dest }))',
            'const extractor = tar.x(this.#tarxOptions({ cwd: other }))', 'anchor 1/2'],
        [2, FILTER_ANCHOR, '      filter: (n, entry) => {', 'anchor 2/2'],
    ])('fails closed when anchor %i/2 is altered: exit 1, fetcher.js untouched, stderr names it',
        (_n, from, to, named) => {
            const altered = FETCHER_FIXTURE.replace(from, to);
            expect(altered, 'test bug: alteration did not change the fixture').not.toBe(FETCHER_FIXTURE);
            fixture = makeFixture({ fetcher: altered });
            const before = fs.readFileSync(fixture.fetcherPath);

            const result = fixture.run();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(named);
            expect(result.stderr).toContain(`pacote ${TARGET}`);
            expect(fs.readFileSync(fixture.fetcherPath).equals(before)).toBe(true);
            expect(fs.existsSync(`${fixture.fetcherPath}.patching`)).toBe(false);
        });

    it('fails when the manifest pin differs from the script target, even if installed matches the pin', () => {
        fixture = makeFixture({ manifestPin: '22.0.3', installedVersion: '22.0.3' });
        const before = fs.readFileSync(fixture.fetcherPath);

        const result = fixture.run();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('22.0.3');
        expect(result.stderr).toContain(TARGET);
        expect(fs.readFileSync(fixture.fetcherPath).equals(before)).toBe(true);
    });

    it('fails when the installed version differs from the manifest pin', () => {
        fixture = makeFixture({ installedVersion: '21.0.0', manifestPin: '21.0.0' });
        const before = fs.readFileSync(fixture.fetcherPath);
        const result = fixture.run();
        // 21.0.0 != the script's TARGET (22.0.2): the target guard fires first.
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('21.0.0');
        expect(fs.readFileSync(fixture.fetcherPath).equals(before)).toBe(true);
    });

    describe('pure patchFetcherSource', () => {
        it('is a no-op on an already patched source', () => {
            const once = patch.patchFetcherSource(FETCHER_FIXTURE);
            expect(once.alreadyPatched).toBe(false);

            const twice = patch.patchFetcherSource(once.patched);
            expect(twice.alreadyPatched).toBe(true);
            expect(twice.patched).toBe(once.patched);
        });

        it('throws when the sentinel is present but the patch is incomplete', () => {
            const partial = `${patch.SENTINEL}\n${FETCHER_FIXTURE}`;
            expect(() => patch.patchFetcherSource(partial)).toThrow(/incomplete/);
        });

        it('throws on a missing extract anchor and writes nothing', () => {
            const altered = FETCHER_FIXTURE.replace('tarball.pipe(extractor)', 'tarball.pipe(other)');
            expect(() => patch.patchFetcherSource(altered)).toThrow(/anchor 1\/2/);
        });

        it('leaves the rest of #tarxOptions untouched (only the filter arg changes)', () => {
            const patched = patch.patchFetcherSource(FETCHER_FIXTURE).patched;
            // The fixture's options object is preserved byte-for-byte apart
            // from the single filter signature line.
            expect(patched).toContain([
                '  #tarxOptions ({ cwd }) {',
                '    return {',
                '      cwd,',
                '      filter: (path, entry) => {',
                '        return true',
                '      },',
                '    }',
                '  }',
            ].join('\n'));
            expect(patched).not.toContain('filter: (name, entry) => {');
        });
    });

    it('declares the same target version as the repo manifest pin and documents the bump refresh', () => {
        const source = fs.readFileSync(scriptPath, 'utf8');
        const declared = /const TARGET_PACOTE_VERSION = '([^']+)';/.exec(source)?.[1];
        expect(declared, 'TARGET_PACOTE_VERSION literal not found').toBeDefined();
        const manifest = JSON.parse(
            fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')
        ) as { overrides: Record<string, string> };
        expect(manifest.overrides.pacote).toBe(declared);
        expect(source).toContain('Refreshing for a pacote bump');
        expect(source).toContain('lib/fetcher.js');
        expect(source, 'the patcher must have no force/skip flag').not.toMatch(/--force|--skip|process\.argv/);
    });

    it('keeps the script anchors byte-identical to the fixtures', () => {
        // If upstream pacote changes #extract but these fixtures do not, the
        // fixture tests above would pass against a stale shape. Pin both ways.
        expect(patch.EXTRACT_ANCHOR).toBe(EXTRACT_ANCHOR);
        expect(patch.FILTER_ANCHOR).toBe(FILTER_ANCHOR);
        expect(patch.TARGET_PACOTE_VERSION).toBe(TARGET);
    });
});
