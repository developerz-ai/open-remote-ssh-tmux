import { describe, expect, it, vi } from 'vitest';
import { canonicalHostKey, isOurSession, sessionName } from '../../src/tmux/tmuxSession';
import {
    buildListRunningTerminals,
    isShellName,
    listRunningTerminals,
    parseRunningTerminals,
    readRunningTerminals,
    recoverFolder,
    windowClosedAt,
    type RunningTerminal,
} from '../../src/tmux/runningTerminals';
import { REACH_SERVER } from '../../src/tmux/socketRecovery';

// The read side of "Go to Running Terminal..." and of the away notice. What must hold: the
// user's own tmux sessions never appear, a folder is only reported when the session name proves
// it, and nothing but a cleaned program name reaches the UI.

const HOST = canonicalHostKey({ hostName: 'example.com', user: 'dev', port: 22 });
const ALIAS = 'myvps';
const CONTEXT = { hostKeys: [HOST, ALIAS] };
const OWNER = '0123abcd-89ef4567';
const LEFT = '99999999-88888888';
const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');

/** One `__pane` line as tmux prints it. */
function pane(session: string, fields: Partial<Record<'created' | 'output' | 'active' | 'attached' | 'input' | 'owner' | 'closed' | 'folder' | 'running' | 'program', string>> = {}): string {
    const { created = '1700000000', output = '1700000500', active = '11', attached = '0', input = '1700000300', owner = '', closed = '', folder = '', running = '', program = 'claude' } = fields;
    return `__pane ${session} ${created} ${output} ${active} ${attached} i:${input} o:${owner} c:${closed} f:${folder} r:${running} ${program}`;
}

const parse = (...lines: string[]) => parseRunningTerminals(lines.join('\n'), CONTEXT);

describe('buildListRunningTerminals', () => {
    it('asks one tmux, in UTF-8, and never for a title, a command line or arguments', () => {
        const whole = buildListRunningTerminals('/opt/my tmux');
        expect(whole.startsWith(`${REACH_SERVER}; `)).toBe(true);
        const command = whole.slice(REACH_SERVER.length);
        expect(command.match(/tmux/g)).toHaveLength(1);
        expect(command).toContain(`'/opt/my tmux' -u list-panes -a`);
        expect(command).not.toMatch(/title|start_command|args/);
        expect(command).not.toContain('\n');
    });
});

describe('parseRunningTerminals', () => {
    it('reads the clocks and one terminal in full', () => {
        const session = sessionName(HOST, '/srv/api', 3);
        expect(parse(
            '__now 1700001000',
            '__boot 1690000000',
            pane(session, { attached: '1', owner: OWNER, closed: `${LEFT}:1700000400`, folder: b64('/srv/api'), running: 'npm' }),
        )).toEqual({
            now: 1700001000,
            bootedAt: 1690000000,
            terminals: [{
                session, slot: 3, program: 'claude', folder: '/srv/api', createdAt: 1700000000, lastOutputAt: 1700000500,
                lastInputAt: 1700000300, attached: true, owner: OWNER, closedBy: { client: LEFT, at: 1700000400 }, programAtClose: 'npm',
            }],
        });
    });

    it('leaves out what was not reported instead of guessing', () => {
        const session = sessionName(HOST, '/srv/api', 0);
        for (const input of ['', '#{session_activity}', '-1', 'soon']) {
            expect(parse(pane(session, { closed: 'none', input })), input).toEqual({
                now: undefined,
                bootedAt: undefined,
                terminals: [{ session, slot: 0, program: 'claude', createdAt: 1700000000, lastOutputAt: 1700000500, attached: false }],
            });
        }
    });

    it('never lists the user\'s own sessions, near misses of our naming included', () => {
        for (const name of ['main', 'my notes', 'code-a-0', 'code-0123456789ab-007', 'code-0123456789ab-x']) {
            expect(isOurSession(name)).toBe(false);
            expect(parse(pane(name)).terminals).toEqual([]);
        }
    });

    it('takes the program of the active pane and the newest output of any window', () => {
        const session = sessionName(HOST, '/w', 0);
        const { terminals } = parse(
            pane(session, { active: '01', output: '1700000900', program: 'npm' }),
            pane(session, { active: '11', output: '1700000100', program: 'claude' }),
            pane(session, { active: '10', output: '1700000100', program: 'htop' }),
        );
        expect(terminals).toHaveLength(1);
        expect(terminals[0]).toMatchObject({ program: 'claude', lastOutputAt: 1700000900 });
    });

    it('skips malformed lines', () => {
        const session = sessionName(HOST, '/w', 0);
        const good = pane(session);
        for (const line of ['', '__pane', `__pane ${session}`, good.replace(' o:', ' x:'), good.replace('1700000000', 'soon'), good.replace(' 11 ', ' 01 ')]) {
            expect(parse(line).terminals, line).toEqual([]);
        }
    });

    it('cleans program names: no control or direction characters, no icon syntax, at most 40 long', () => {
        const program = (raw: string) => parse(pane(sessionName(HOST, '/w', 0), { program: raw })).terminals[0].program;
        expect(program('a\u001b[31m\u202eb')).toBe('a[31mb');
        expect(program('$(trash)x')).toBe('trash)x');
        expect(program('x'.repeat(100))).toBe('x'.repeat(40));
        expect(program('')).toBe('');
        // tmux already cuts at the first space; an argument must not come through regardless.
        expect(program('mysql --password=hunter2')).toBe('mysql');
    });
});

describe('folder recovery', () => {
    const session = sessionName(HOST, '/srv/my api', 0);

    it('verifies the recorded folder, then the session\'s, then the pane\'s and its parents', () => {
        expect(parse(pane(session, { folder: b64('/srv/my api') })).terminals[0].folder).toBe('/srv/my api');
        expect(parse(pane(session), `__path ${session} /srv/my api`).terminals[0].folder).toBe('/srv/my api');
        expect(parse(pane(session), `__cwd ${session} /srv/my api/src/deep`).terminals[0].folder).toBe('/srv/my api');
        expect(parse(pane(session), `__cwd ${session} /elsewhere`).terminals[0].folder).toBeUndefined();
    });

    it('falls back to the folders this machine remembers', () => {
        const stdout = pane(session);
        expect(parseRunningTerminals(stdout, { ...CONTEXT, knownFolders: ['/x', '/srv/my api'] }).terminals[0].folder).toBe('/srv/my api');
    });

    it('a forged or stale recorded folder is ignored, and the next source still counts', () => {
        const forged = pane(session, { folder: b64('/etc') });
        expect(parse(forged).terminals[0].folder).toBeUndefined();
        expect(parse(forged, `__cwd ${session} /srv/my api`).terminals[0].folder).toBe('/srv/my api');
        expect(parse(pane(session, { folder: '%%%' })).terminals[0].folder).toBeUndefined();
    });

    it('another terminal\'s directories are never used', () => {
        const other = sessionName(HOST, '/srv/other', 0);
        const { terminals } = parse(pane(session), pane(other), `__cwd ${other} /srv/my api`);
        expect(terminals.map(terminal => terminal.folder)).toEqual([undefined, undefined]);
    });

    it('proves folder AND host: the same folder through another address does not verify', () => {
        const elsewhere = sessionName('dev@10.0.0.1:22', '/srv/api', 0);
        expect(recoverFolder(elsewhere, ['/srv/api'], CONTEXT)).toBeUndefined();
    });

    it('recognises sessions named by older versions: the alias, and the folder as it was typed', () => {
        expect(recoverFolder(sessionName(ALIAS, '/srv/api', 1), ['/srv/api'], CONTEXT)).toBe('/srv/api');
        // Opened again under that spelling, the old identity matches and the terminal is adopted.
        expect(recoverFolder(sessionName(ALIAS, '/srv/api/', 1), ['/srv/api'], CONTEXT)).toBe('/srv/api/');
    });

    it('works for the root folder and for non-ASCII names, and skips relative paths', () => {
        expect(recoverFolder(sessionName(HOST, '/', 0), ['/srv/api'], CONTEXT)).toBe('/');
        expect(parse(pane(sessionName(HOST, '/srv/проект', 0), { folder: b64('/srv/проект') })).terminals[0].folder).toBe('/srv/проект');
        expect(recoverFolder(sessionName(HOST, 'srv', 0), ['srv'], CONTEXT)).toBeUndefined();
    });
});

describe('readRunningTerminals', () => {
    it('keeps "could not ask" apart from "nothing is running"', () => {
        const none = { stdout: '__now 5\n', stderr: 'error connecting to /tmp/tmux-1/default (No such file or directory)', code: 1 };
        expect(readRunningTerminals(none, CONTEXT)).toEqual({ now: 5, bootedAt: undefined, terminals: [] });
        expect(readRunningTerminals({ ...none, stderr: 'error connecting to /tmp/x (Permission denied)' }, CONTEXT)).toBeUndefined();
        expect(readRunningTerminals({ ...none, code: undefined }, CONTEXT)).toBeUndefined();
        expect(readRunningTerminals({ stdout: pane(sessionName(HOST, '/w', 0)), stderr: '', code: 0 }, CONTEXT)?.terminals).toHaveLength(1);
    });
});

// The marker is set when a connection ends on the host, which can be long after the window moved
// to a new one (a Wi-Fi change leaves the old one half-open): it can name a window that is there.
describe('windowClosedAt', () => {
    const AT = 1700000400;
    const terminal = (changes: Partial<RunningTerminal>): RunningTerminal => ({
        session: sessionName(HOST, '/w', 0), slot: 0, program: 'claude', createdAt: 1700000000, lastOutputAt: 1700000500, lastInputAt: AT - 100,
        attached: true, owner: OWNER, closedBy: { client: OWNER, at: AT }, ...changes,
    });

    it.each<[string, Partial<RunningTerminal>, number | 'unknown' | undefined]>([
        ['its window closed and nobody has been back', {}, AT],
        ['input in the very second of the close came before it', { lastInputAt: AT }, AT],
        ['somebody typed or attached after it', { lastInputAt: AT + 1 }, undefined],
        ['when the last input was is unknown', { lastInputAt: undefined }, 'unknown'],
        ['another window has it now', { owner: LEFT }, undefined],
        ['it has no owner', { owner: undefined }, undefined],
        ['no window closed', { closedBy: undefined }, undefined],
        ['no window closed, last input unknown', { closedBy: undefined, lastInputAt: undefined }, undefined],
    ])('%s', (_case, changes, expected) => {
        expect(windowClosedAt(terminal(changes))).toBe(expected);
    });
});

describe('listRunningTerminals', () => {
    it('is one command, read as a whole', async () => {
        const session = sessionName(HOST, '/w', 0);
        const exec = vi.fn(async () => ({ stdout: pane(session, { folder: b64('/w') }), stderr: '', code: 0 as number | undefined }));

        expect((await listRunningTerminals(exec, '/opt/tmux', CONTEXT))?.terminals).toEqual([expect.objectContaining({ session, folder: '/w' })]);
        expect(exec.mock.calls).toEqual([[buildListRunningTerminals('/opt/tmux')]]);

        exec.mockResolvedValue({ stdout: '', stderr: '', code: undefined });
        expect(await listRunningTerminals(exec, undefined)).toBeUndefined();
        exec.mockRejectedValue(new Error('SSH connection is closed'));
        await expect(listRunningTerminals(exec, undefined)).rejects.toThrow('closed');
    });
});

describe('isShellName', () => {
    it('knows the shells a terminal idles in, login form included', () => {
        for (const name of ['bash', '-bash', 'zsh', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh', 'ash', 'nu', 'pwsh']) {
            expect(isShellName(name), name).toBe(true);
        }
        for (const name of ['claude', 'node', 'ssh', 'mosh', 'vim', '']) {
            expect(isShellName(name), name).toBe(false);
        }
    });
});
