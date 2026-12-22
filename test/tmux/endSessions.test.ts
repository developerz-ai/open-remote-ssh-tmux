import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildEndSessionsCommand, parseEndSessions } from '../../src/tmux/endSessions';
import { ME } from './providerHarness';
import { run } from '../support/run';

const A = 'code-0123456789ab-0';
const B = 'code-0123456789ab-1';

describe('buildEndSessionsCommand', () => {
    it('has tmux check, at each try, that nobody is attached that the owner is the same, and the session', () => {
        const command = buildEndSessionsCommand([{ name: A, created: 1700000000, owner: ME }], '/opt/my tmux');

        expect(command).toContain('\'/opt/my tmux\' if-shell');
        expect(command).toContain('session_attached');
        expect(command).toContain(`#{@orst_owner},${ME}`);
        expect(command).toContain(`${A}/1700000000`);
    });

    it('refuses a session that is not ours', () => {
        expect(() => buildEndSessionsCommand([{ name: 'main', created: 1700000000, owner: ME }])).toThrow();
    });
});

describe('parseEndSessions', () => {
    it('reads one verdict per session, whatever the order and whatever else was printed', () => {
        const stdout = `motd\n__end 1 __has 0 0 __spared\n__end 0 __has 0 1 can't find session: ${A}\n__end 7 __has 0 0 \n`;

        expect(parseEndSessions(stdout, 3)).toEqual(['gone', 'spared', 'unconfirmed']);
    });
});

// The command itself, run by a real `sh` over a `tmux` that has each session attached for a given
// number of tries, and a `sleep` that takes no time.
describe.skipIf(process.platform === 'win32')('the command, run by sh', () => {
    const root = mkdtempSync(join(tmpdir(), 'orst-end-'));
    let runs = 0;
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    const script = (path: string, lines: string[]): void => {
        writeFileSync(path, `#!/bin/sh\n${lines.join('\n')}\n`);
        chmodSync(path, 0o755);
    };

    /** `attachedFor`: session → how many tries find it attached before its client is gone. */
    async function end(attachedFor: Record<string, number>, sleep = ['exit 0']) {
        const dir = join(root, String(++runs));
        mkdirSync(dir);
        const tmux = join(dir, 'tmux');
        script(tmux, [
            `cd '${dir}' || exit 9`,
            'name=${4#=}; name=${name%:}',
            'echo x >> "$name.tries"',
            '[ -f "$name" ] || { echo "can\'t find session: $name" >&2; exit 1; }',
            'read -r left < "$name"',
            '[ "$left" -eq 0 ] && { rm "$name"; exit 0; }',
            'echo $((left - 1)) > "$name"; echo __spared',
        ]);
        script(join(dir, 'sleep'), sleep);
        for (const [session, tries] of Object.entries(attachedFor)) {
            writeFileSync(join(dir, session), `${tries}\n`);
        }
        const names = Object.keys(attachedFor);
        const command = buildEndSessionsCommand(names.map(name => ({ name, created: 1700000000, owner: ME })), tmux);
        const result = await run('sh', ['-c', command], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
        expect(result.stderr).toBe('');
        return {
            verdicts: parseEndSessions(result.stdout, names.length),
            exists: (session: string): boolean => existsSync(join(dir, session)),
            tries: (session: string): number => readFileSync(join(dir, `${session}.tries`), 'utf8').split('x').length - 1,
        };
    }

    it('ends a session nobody is attached to with the first try', async () => {
        const { verdicts, exists, tries } = await end({ [A]: 0 });

        expect(verdicts).toEqual(['gone']);
        expect(exists(A)).toBe(false);
        expect(tries(A)).toBe(1);
    });

    it('waits for the closed tab\'s client to leave, and answers that the session is gone', async () => {
        const { verdicts, tries } = await end({ [A]: 3 });

        expect(verdicts).toEqual(['gone']);
        expect(tries(A)).toBe(4);
    });

    it('goes on trying after it has answered, for a client that takes longer', async () => {
        const { verdicts, exists } = await end({ [A]: 20 });

        expect(verdicts).toEqual(['spared']);
        await vi.waitFor(() => expect(exists(A)).toBe(false), 10_000);
    });

    it('gives up on a session that stays attached, and leaves it alone', async () => {
        const { verdicts, exists, tries } = await end({ [A]: 1000 });

        expect(verdicts).toEqual(['spared']);
        await vi.waitFor(() => expect(tries(A)).toBe(32), 10_000);
        expect(exists(A)).toBe(true);
    });

    it('tries each session by itself: one that is gone is never tried again', async () => {
        // Its name is free then, and another machine may create a new session under it.
        const { verdicts, tries } = await end({ [A]: 0, [B]: 5 });

        expect(verdicts).toEqual(['gone', 'gone']);
        expect([tries(A), tries(B)]).toEqual([1, 6]);
    });

    it('waits just as long where sleep takes whole seconds only', async () => {
        const { verdicts, tries } = await end({ [A]: 1000 }, ['case "$1" in *.*) echo "sleep: invalid number" >&2; exit 1;; esac']);

        expect(verdicts).toEqual(['spared']);
        // At 0, 1 and 2 s, then at 0 to 6 s.
        await vi.waitFor(() => expect(tries(A)).toBe(3 + 7), 10_000);
    });
});
