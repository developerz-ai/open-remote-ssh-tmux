import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

// `npm run update:artifacts` (@zokugun/artifact) fetches its templates through pacote, which
// extracts with node-tar. The audit overrides pin both (package.json `overrides`), and a tar
// major bump looks harmless there: the override guard and `artifact --help` stay green, yet
// pacote 22 cannot extract with tar 8's API ("this.dest.on is not a function"). Extract a
// local tarball, offline, through the same pacote the tool resolves.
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
        const source = tempDir();
        fs.mkdirSync(path.join(source, 'package'));
        fs.writeFileSync(path.join(source, 'package', 'package.json'), JSON.stringify({ name: 'orst-fixture', version: '1.0.0' }));
        fs.writeFileSync(path.join(source, 'package', 'index.js'), 'module.exports = 42;\n');
        const tarball = path.join(source, 'orst-fixture-1.0.0.tgz');
        // Resolved from the artifact tool's own location, so the test exercises its tree.
        const fromArtifact = (name: string) => require.resolve(name, { paths: [path.dirname(require.resolve('@zokugun/artifact/package.json'))] });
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
