import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { satisfies } from 'semver';
import { afterEach, describe, expect, it } from 'vitest';

// `npm run update:artifacts` (@zokugun/artifact) fetches its templates through pacote, which
// extracts with node-tar. The audit override pins tar on 8.x (the only line free of the
// reported advisories); pacote 22 still ships tar 7's stream-based extraction, so its
// postinstall patch (scripts/patch-pacote.js) adapts it to tar 8's promise/input API. This
// extracts a local tarball, offline, through the same patched pacote the tool resolves: without
// the patch it fails with "this.dest.on is not a function".
describe('update:artifacts tooling', () => {
    const dirs: string[] = [];
    const tempDir = () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orst-artifact-'));
        dirs.push(dir);
        return dir;
    };

    afterEach(() => {
        for (const dir of dirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('pacote extracts a package tarball with the pinned tar', async () => {
        // Resolved from the artifact tool's own location: a lockfile drift back
        // to tar 7 (and its advisory ranges) fails this guard at the source.
        const fromArtifact = (name: string) => require.resolve(name, { paths: [path.dirname(require.resolve('@zokugun/artifact/package.json'))] });
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const tarVersion = (require(fromArtifact('tar/package.json')) as { version: string }).version;
        expect(satisfies(tarVersion, '>=8.0.2'), `the artifact tree must resolve tar >= 8.0.2, got ${tarVersion}`).toBe(true);

        const source = tempDir();
        fs.mkdirSync(path.join(source, 'package'));
        fs.writeFileSync(path.join(source, 'package', 'package.json'), JSON.stringify({ name: 'orst-fixture', version: '1.0.0' }));
        fs.writeFileSync(path.join(source, 'package', 'index.js'), 'module.exports = 42;\n');
        const tarball = path.join(source, 'orst-fixture-1.0.0.tgz');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const tar = require(fromArtifact('tar')) as { create(options: object, files: string[]): Promise<void> };
        await tar.create({ gzip: true, file: tarball, cwd: source }, ['package']);

        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const pacote = require(fromArtifact('pacote')) as { extract(spec: string, dest: string): Promise<unknown> };
        const dest = tempDir();
        await pacote.extract(`file:${tarball}`, dest);

        expect(JSON.parse(fs.readFileSync(path.join(dest, 'package.json'), 'utf8')).name).toBe('orst-fixture');
        expect(fs.readFileSync(path.join(dest, 'index.js'), 'utf8')).toBe('module.exports = 42;\n');
    }, 30_000);
});
