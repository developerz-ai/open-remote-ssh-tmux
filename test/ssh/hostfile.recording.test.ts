import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addHostToHostFile, knownHostsFiles, verifyHostKey, verifyKnownHost } from '../../src/ssh/hostfile';

function hostKey(payload: string): Buffer {
    const field = (value: string) => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(value.length);
        return Buffer.concat([length, Buffer.from(value)]);
    };
    return Buffer.concat([field('ssh-ed25519'), field(payload)]);
}

// Several windows share one known_hosts, and restoring them all at once makes them ask and
// record at the same time.
describe('recording a host key', () => {
    const keyA = hostKey('a'.repeat(32));
    const keyB = hostKey('b'.repeat(32));
    const posixOnly = it.skipIf(process.platform === 'win32');
    let dir: string;
    let file: string;

    beforeEach(async () => {
        dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hostfile-recording-'));
        file = path.join(dir, 'known_hosts');
    });

    afterEach(async () => {
        await fs.promises.rm(dir, { recursive: true, force: true });
    });

    const read = () => fs.promises.readFile(file, 'utf8');
    const record = (host: string, key: Buffer) => addHostToHostFile(host, key, 'ssh-ed25519', file);

    /** Verify `keyA` for `host`; `meanwhile` happens while the question is on screen. */
    const askAbout = (host: string, meanwhile: () => Promise<unknown>) => verifyKnownHost(
        { host, key: keyA, promptForUnknownHost: async () => { await meanwhile(); return true; } },
        { user: [file], global: [] },
    );

    it('keeps every record whole when many are appended at once to a file without a final newline', async () => {
        await fs.promises.writeFile(file, `old ssh-ed25519 ${keyB.toString('base64')}`);
        const hosts = Array.from({ length: 25 }, (_, i) => `host${i}`);

        await Promise.all(hosts.map((host) => record(host, keyA)));

        const content = await read();
        expect(verifyHostKey('old', keyB, content)).toBe('known');
        expect(hosts.filter((host) => verifyHostKey(host, keyA, content) !== 'known')).toEqual([]);
        expect(content.split('\n').filter((line) => line).length).toBe(hosts.length + 1);
    });

    posixOnly('appends through a symlink, leaving the link and the mode of its target alone', async () => {
        const target = path.join(dir, 'dotfiles-known_hosts');
        await fs.promises.writeFile(target, '', { mode: 0o644 });
        await fs.promises.symlink(target, file);

        await record('box', keyA);

        expect((await fs.promises.lstat(file)).isSymbolicLink()).toBe(true);
        expect((await fs.promises.stat(target)).mode & 0o777).toBe(0o644);
        expect(verifyHostKey('box', keyA, await fs.promises.readFile(target, 'utf8'))).toBe('known');
    });

    describe('when the file changes while the question is on screen', () => {
        it('does not record the key a second time when another window just did', async () => {
            expect(await askAbout('box', () => record('box', keyA))).toEqual({ verdict: 'known', verified: true });

            expect((await read()).trim().split('\n')).toHaveLength(1);
        });

        // Two windows, one of them talking to an impostor: the second answer must not add its
        // key next to the first one's, which would make both "known" from then on.
        it('refuses the key when another one has been recorded for the host', async () => {
            expect(await askAbout('box', () => record('box', keyB))).toEqual({ verdict: 'mismatch', verified: false });

            expect(verifyHostKey('box', keyA, await read())).toBe('mismatch');
        });

        it('refuses the key when it has been revoked', async () => {
            const revoke = () => fs.promises.writeFile(file, `@revoked * ssh-ed25519 ${keyA.toString('base64')}\n`);

            expect(await askAbout('box', revoke)).toEqual({ verdict: 'revoked', verified: false });
        });
    });

    // A known_hosts nobody can write (a read-only home, a file managed by a dotfiles tool):
    // the user had said yes, and could still never connect. ssh warns and goes on.
    posixOnly('connects on the user\'s yes when the key cannot be recorded, and says why', async () => {
        // Its directory cannot be created: the name is taken by a dangling link (a file, for
        // reading, would already fail the verification).
        await fs.promises.symlink(path.join(dir, 'gone', 'deeper'), path.join(dir, 'managed'));
        const unwritable = { user: [path.join(dir, 'managed', 'known_hosts')], global: [] };

        const result = await verifyKnownHost({ host: 'box', key: keyA, promptForUnknownHost: async () => true }, unwritable);

        expect(result).toMatchObject({ verdict: 'unknown', verified: true });
        expect(result.recordError).toBeInstanceOf(Error);
    });
});

// ssh for Windows reads /dev/null as NUL. Taken as a path it is C:\dev\null, a file like any
// other: Vagrant's `UserKnownHostsFile /dev/null` recorded the key there, and refused the
// connection for good once the machine was rebuilt.
describe('knownHostsFiles', () => {
    it('takes /dev/null as no file', () => {
        expect(knownHostsFiles('/dev/null', ['/dev/null', '/etc/hosts.keys'])).toEqual({ user: [], global: ['/etc/hosts.keys'] });
    });
});

describe('a protocol 1 record', () => {
    // `host bits exponent modulus`: its third field was read as a key that does not match, so a
    // host last seen in the protocol 1 days was refused as a possible attack. ssh skips it.
    it('is no key of the host', () => {
        const key = hostKey('a'.repeat(32));
        const legacy = 'box 1024 35 129384719283749817234\n';

        expect(verifyHostKey('box', key, legacy)).toBe('unknown');
        expect(verifyHostKey('box', key, `${legacy}box ssh-ed25519 ${hostKey('b'.repeat(32)).toString('base64')}\n`)).toBe('mismatch');
    });
});
