import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import SSHConfig from 'ssh-config';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import SSHConfiguration from '../../src/ssh/sshConfig';

// Listing hosts (SSH Targets, "Connect to Host...") computes the configuration of every one of
// them. Two directives run a command, synchronously and without a timeout: a `Match exec`
// criterion, and `CanonicalizeHostname` (`nslookup` per CanonicalDomains entry). So a list of N
// hosts ran the user's command N times and froze the extension host meanwhile. The commands
// here leave a file behind, so a test sees whether they ran rather than how.
describe('SSHConfiguration#getDisplayConfiguration', () => {
    let dir: string;
    const posixOnly = it.skipIf(process.platform === 'win32');

    beforeEach(async () => {
        dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ssh-config-display-'));
    });

    afterEach(async () => {
        await fs.promises.rm(dir, { recursive: true, force: true });
    });

    const parse = (text: string) => new SSHConfiguration(SSHConfig.parse(text));
    const trace = () => path.join(dir, 'ran');

    it('reads a host like getHostConfiguration does', () => {
        const config = parse('Host foo\n    HostName foo.example.com\n    User bob\n\nMatch host foo.example.com\n    Port 2222\n');

        expect(config.getDisplayConfiguration('foo')).toEqual(config.getHostConfiguration('foo'));
        expect(config.getDisplayConfiguration('foo')).toMatchObject({ HostName: 'foo.example.com', User: 'bob', Port: '2222' });
    });

    it('never runs a Match exec command, and counts the criterion as not matching', () => {
        const config = parse(`Match exec "touch ${trace()}"\n    User fromexec\n\nMatch !exec "touch ${trace()}"\n    User fromnegated\n\nHost foo\n    Port 2222\n`);

        const hostConfig = config.getDisplayConfiguration('foo');

        expect(fs.existsSync(trace())).toBe(false);
        expect(hostConfig['User']).toBeUndefined();
        expect(hostConfig['Port']).toBe('2222');
    });

    // The other half: on connect the command decides which jump host or key applies, as in ssh.
    posixOnly('leaves getHostConfiguration running it', () => {
        const config = parse(`Match exec "touch ${trace()}"\n    User fromexec\n`);

        expect(config.getHostConfiguration('foo')['User']).toBe('fromexec');
        expect(fs.existsSync(trace())).toBe(true);
    });

    describe('with CanonicalizeHostName', () => {
        const canonicalizing = 'Host foo\n    canonicalizehostname yes\n    CanonicalDomains one.example two.example\n    User bob\n';
        let originalPath: string | undefined;

        beforeEach(async () => {
            // An `nslookup` first on PATH that records the call and finds nothing.
            await fs.promises.writeFile(path.join(dir, 'nslookup'), `#!/bin/sh\necho "$1" >> '${trace()}'\nexit 1\n`, { mode: 0o755 });
            originalPath = process.env.PATH;
            process.env.PATH = `${dir}${path.delimiter}${originalPath ?? ''}`;
        });

        afterEach(() => {
            process.env.PATH = originalPath;
        });

        posixOnly('never looks a host up in DNS', () => {
            const config = parse(canonicalizing);

            expect(config.getDisplayConfiguration('foo')['User']).toBe('bob');
            expect(fs.existsSync(trace())).toBe(false);
        });

        posixOnly('leaves the parsed configuration alone: connecting still canonicalizes', () => {
            const config = parse(canonicalizing);
            config.getDisplayConfiguration('foo');

            config.getHostConfiguration('foo');

            expect(fs.readFileSync(trace(), 'utf8')).toBe('foo.one.example\nfoo.two.example\n');
        });
    });
});
