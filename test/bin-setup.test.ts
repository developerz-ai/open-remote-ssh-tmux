import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');

// bin/setup used to install husky, which pointed git at .husky/_. The real script, in a scratch
// repository, with a stub npm.
describe.runIf(process.platform !== 'win32')('bin/setup', { timeout: 20_000 }, () => {
    let directory: string;
    let checkout: string;

    function sh(command: string): string {
        const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}` };
        // A git hook or `git rebase --exec` sets these, and they outrank the working directory.
        delete env.GIT_DIR;
        delete env.GIT_WORK_TREE;
        delete env.GIT_INDEX_FILE;
        return execFileSync('sh', ['-c', command], { cwd: checkout, env, encoding: 'utf8' }).trim();
    }

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bin-setup-'));
        fs.writeFileSync(path.join(directory, 'npm'), '#!/bin/sh\n', { mode: 0o755 });
        checkout = path.join(directory, 'checkout');
        fs.cpSync(path.join(root, 'bin'), path.join(checkout, 'bin'), { recursive: true });
        fs.copyFileSync(path.join(root, '.nvmrc'), path.join(checkout, '.nvmrc'));
        sh('git init -q .');
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('takes husky\'s hooks out of an older checkout, and runs again without them', () => {
        sh('mkdir -p .husky/_ && touch .husky/_/pre-commit && git config core.hooksPath .husky/_');

        sh('bin/setup');

        expect(sh('git config --local core.hooksPath || true')).toBe('');
        expect(fs.existsSync(path.join(checkout, '.husky'))).toBe(false);
        sh('bin/setup');
    });

    it('leaves any other hooks path, and a hook of the developer\'s own, alone', () => {
        sh('git config core.hooksPath my-hooks');
        sh('bin/setup');
        expect(sh('git config --local core.hooksPath')).toBe('my-hooks');

        sh('mkdir -p .husky/_ && touch .husky/mine && git config core.hooksPath .husky/_');
        sh('bin/setup');
        expect(fs.readdirSync(path.join(checkout, '.husky'))).toEqual(['mine']);
    });
});
