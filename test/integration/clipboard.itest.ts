import { expect, it } from 'vitest';
import { buildCleanupCommand, buildRemoteHomeCommand, buildRemoteMkdirCommand, MKDIR_OK_MARKER } from '../../src/clipboard/clipboardImage';
import { escapeShellArg } from '../../src/common/shellQuote';
import { describeRig, RigSession, SHELL_USERS } from './rig';

// The image folder is under the remote user's home, whatever that is called, and the login
// shell parses the command first. fish reads `\'` and `\\` inside single quotes as escapes and
// tcsh expands `!` even there: the folder could not be made, or another one was, with success
// reported all the same.

const HOMES = ['plain', 'with space', `it's`, 'back\\slash', 'two\\\\slashes', 'end\\', 'bang!x', `a\\'b!c`, 'дом !$ `x`'];

describeRig('clipboard image folder, for every login shell', target => {
    it.each(SHELL_USERS)('%s makes, and later sweeps, exactly the folder asked for', async user => {
        const rig = await RigSession.open(target, user);
        try {
            expect((await rig.rawExec(buildRemoteHomeCommand())).stdout).toBe(`/home/${user}`);
            const base = `/home/${user}/clip`;
            await rig.ok(`rm -rf ${base} && mkdir ${base}`);
            await Promise.all(HOMES.map(async home => {
                const dir = `${base}/${home}`;
                const inDir = (script: string) => rig.ok(`cd ${escapeShellArg(dir)} && ${script}`);

                expect((await rig.rawExec(buildRemoteMkdirCommand(dir))).stdout.trim(), home).toBe(MKDIR_OK_MARKER);
                expect(await inDir('stat -c %a .'), home).toBe('700');
                await inDir('touch new.png old.txt && touch -d "3 days ago" old.png old.txt');
                await rig.rawExec(buildCleanupCommand(dir, 48));
                expect(await inDir('ls'), home).toBe('new.png\nold.txt');
            }));
            expect(await rig.ok(`ls -1 ${base} | wc -l`), 'nothing else was made').toBe(String(HOMES.length));
            await rig.ok(`rm -rf ${base}`);
        } finally {
            await rig.close();
        }
    });
});
