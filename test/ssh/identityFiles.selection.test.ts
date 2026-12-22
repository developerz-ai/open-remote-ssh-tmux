import * as cp from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as ssh2 from 'ssh2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Log from '../../src/common/logger';
import { gatherIdentityFiles } from '../../src/ssh/identityFiles';

const execFile = promisify(cp.execFile);

// Which identities are offered, and in what order: real keys, and a real agent protocol
// exchange over a socket (ssh2's own server side of it).
describe('gatherIdentityFiles: which keys, in which order', () => {
    let dir: string;
    let log: Log;
    let agent: net.Server | undefined;

    beforeEach(async () => {
        dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'identity-selection-'));
        log = new Log('test');
    });

    afterEach(async () => {
        agent?.close();
        agent = undefined;
        await fs.promises.rm(dir, { recursive: true, force: true });
    });

    async function key(name: string, passphrase = ''): Promise<string> {
        const file = path.join(dir, name);
        await execFile('ssh-keygen', ['-t', 'ed25519', '-f', file, '-N', passphrase, '-C', name, '-q']);
        return file;
    }

    /** An agent holding the keys of these `.pub` files. */
    async function agentWith(...files: string[]): Promise<string> {
        const keys = await Promise.all(files.map(async (file) => ssh2.utils.parseKey(await fs.promises.readFile(`${file}.pub`)) as ssh2.ParsedKey));
        const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}` : path.join(dir, 'agent.sock');
        agent = net.createServer((socket) => {
            const protocol = new ssh2.AgentProtocol(false);
            protocol.on('identities', (request) => protocol.getIdentitiesReply(request, keys));
            socket.pipe(protocol).pipe(socket);
        });
        await new Promise<void>((resolve) => agent!.listen(socketPath, resolve));
        return socketPath;
    }

    const lines = () => (log as unknown as { output: { lines: string[] } }).output.lines;

    // The key itself was fine, but its `.pub` was empty, or a PGP key of the same name: the
    // identity was dropped, and the user asked for a password (upstream #268).
    it.each([['empty', ''], ['something else', '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nxjMEZ\n']])('reads the private key when the .pub is %s, keeping the configured order', async (_what, content) => {
        const files = [await key('first'), await key('second'), await key('third')];
        await fs.promises.writeFile(`${files[1]}.pub`, content);

        const keys = await gatherIdentityFiles(files, undefined, false, log);

        expect(keys.map((k) => k.filename)).toEqual(files);
        expect(keys[1].parsedKey?.type).toBe('ssh-ed25519');
    });

    it('still asks for the passphrase of an encrypted key whose .pub is unusable', async () => {
        const file = await key('locked', 'secret');
        await fs.promises.writeFile(`${file}.pub`, '');

        expect(await gatherIdentityFiles([file], undefined, false, log)).toEqual([{ filename: file, isPrivate: true }]);
    });

    // The final pass, or a `Host *` repeating the block's key, names a file twice. Every offer
    // counts against the server's MaxAuthTries (6 by default).
    it('offers a file named twice only once', async () => {
        const file = await key('only');

        expect(await gatherIdentityFiles([file, `${file}.pub`, file], undefined, false, log)).toHaveLength(1);
    });

    it('takes `none` as no key file, not as a file of that name and not as the defaults', async () => {
        const file = await key('only');

        expect(await gatherIdentityFiles(['none'], undefined, false, log)).toEqual([]);
        expect((await gatherIdentityFiles(['none', file], undefined, false, log)).map((k) => k.filename)).toEqual([file]);
        expect(lines().some((line) => line.includes('none'))).toBe(false);
    });

    it('says which configured file it could not read, and goes on with the others', async () => {
        const file = await key('only');
        const missing = path.join(dir, 'missing');

        expect((await gatherIdentityFiles([missing, file], undefined, false, log)).map((k) => k.filename)).toEqual([file]);
        expect(lines().some((line) => line.startsWith('[Info') && line.includes(missing) && line.includes('ENOENT'))).toBe(true);
    });

    // With IdentitiesOnly the agent's key was dropped, for want of a file to match it with, and
    // the passphrase asked for although the agent was there to make it unnecessary.
    it('matches an encrypted key without a .pub to the agent, which then needs no passphrase', async () => {
        const locked = await key('locked', 'secret');
        const other = await key('other');
        const socket = await agentWith(other, locked);
        await fs.promises.rm(`${locked}.pub`);

        const keys = await gatherIdentityFiles([locked], socket, true, log);

        expect(keys).toHaveLength(1);
        expect(keys[0]).toMatchObject({ filename: locked, agentSupport: true });
        expect(keys[0].isPrivate).toBeUndefined();
        expect(keys[0].parsedKey?.type).toBe('ssh-ed25519');
    });

    it('offers configured keys the agent holds first, then the rest of the agent, then files', async () => {
        const [onlyFile, both, onlyAgent] = [await key('file'), await key('both'), await key('agent')];
        const socket = await agentWith(onlyAgent, both);

        const keys = await gatherIdentityFiles([onlyFile, both], socket, false, log);

        expect(keys.map((k) => path.basename(k.filename))).toEqual(['both', 'agent', 'file']);
        expect(keys.map((k) => !!k.agentSupport)).toEqual([true, true, false]);
    });
});
