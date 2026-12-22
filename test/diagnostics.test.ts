import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import type { LogEntry } from '../src/common/logger';
import { buildDiagnostics, type DiagnosticsFacts, LOG_LINES } from '../src/diagnostics';
import { describeSlot, type SlotInput } from '../src/tmux/slotState';

// The report is meant to be pasted into a public issue. It is built from an allowlist: a value
// is either one of ours or a number, or it is not in the report. So the test that matters
// plants secrets in everything that goes in and looks for them in what comes out.

const NOW = 1_800_000_000_000;

const FACTS: DiagnosticsFacts = {
    versions: { extension: '1.6.0', editorName: 'VSCodium', editor: '1.143.17232', platform: 'linux', arch: 'x64' },
    connected: true,
    remotePlatform: 'linux',
    capability: { available: true, version: '3.4', path: '/usr/bin/tmux' },
    layerWired: true,
    terminals: { mapped: 2, open: 1, onHost: 3, roundTripMs: 412.7 },
    settings: { enabled: 'auto', handOff: 'auto', historyLimit: 50000, reapOnConnect: true, orphanMaxAgeDays: 14, setDefaultProfile: true, awayNotice: true, openInWindow: 'auto' },
    defaultProfile: 'ours',
    log: [],
    now: NOW,
};

const line = (message: string, over: Partial<LogEntry> = {}): LogEntry => ({ at: NOW - 5000, level: 'Trace', message, ...over });
const report = (over: Partial<DiagnosticsFacts> = {}): string => buildDiagnostics({ ...FACTS, ...over });
const reportLog = (...log: LogEntry[]): string => report({ log });

describe('buildDiagnostics: nothing private gets out', () => {
    const SECRETS = ['prod-db.corp.example', '203.0.113.7', 'alice', '/srv/secret-project', 'id_ed25519_work', 'nc -X 5 -x proxy.corp:1080 %h %p', 'tok_9f8e7d6c5b4a', 'S3cr3tPass'];

    function expectClean(text: string): void {
        for (const secret of SECRETS) {
            expect(text).not.toContain(secret);
            for (const word of secret.split(/[\s/]+/).filter(part => part.length > 4)) {
                expect(text).not.toContain(word);
            }
        }
    }

    it('from settings and facts that hold something else than they should', () => {
        for (const secret of SECRETS) {
            const bad = secret as never;
            expectClean(report({
                versions: { extension: bad, editorName: bad, editor: bad, platform: bad, arch: bad },
                remotePlatform: bad,
                capability: { available: true, version: bad, path: bad },
                settings: { enabled: bad, handOff: bad, historyLimit: bad, reapOnConnect: bad, orphanMaxAgeDays: bad, setDefaultProfile: bad, awayNotice: bad, openInWindow: bad },
                defaultProfile: bad,
                terminals: { mapped: bad, open: bad, onHost: bad, roundTripMs: bad },
            }));
            expectClean(report({ capability: { available: false, reason: bad } }));
        }
    });

    it('from log lines, whatever they are and wherever the secret sits', () => {
        for (const secret of SECRETS) {
            expectClean(reportLog(
                line(secret),
                line(`Resolving ssh remote authority 'ssh-remote+${secret}' (attempt #1)`, { level: 'Info' }),
                line(`Trying publickey authentication: /home/alice/.ssh/${secret} ssh-ed25519 SHA256:abc`),
                line(`Spawning ProxyCommand: ${secret} (2 argument(s) redacted)`),
                line(`ProxyCommand stderr: ${secret}`),
                line(`ProxyCommand stderr: tmux housekeeping: 1 killed, 2 old sessions kept ${secret}`),
                line(`SSH connect failed (getaddrinfo ENOTFOUND ${secret}), retrying in 2s`),
                line(`Tmux wiring failed: ${secret}`),
                line(`tmux list-sessions failed (rc 1): error connecting to ${secret}`),
                line(`clipboard image uploaded via wl-paste (123 bytes) -> ${secret}`),
                line(`tmux housekeeping: 1 killed, 2 old sessions kept\n${secret}`),
                line(`${secret}\nTmux terminal layer wired successfully`),
                line('Error resolving authority', { level: 'Error', error: { name: secret, code: secret } }),
            ));
        }
    });

    it('nor the hash in a session name, which would confirm a guessed host and folder', () => {
        const text = reportLog(line('tmux terminal: new slot 1 (code-0123456789ab-1)'));

        expect(text).toContain('tmux terminal: new slot 1');
        expect(text).not.toContain('0123456789ab');
    });

    // The logger cuts a line at 500 characters, so what is left of one proves nothing.
    it('a line that was cut is withheld even where its start is known', () => {
        const cut = `Tmux wiring failed: ${'x'.repeat(600)}`.slice(0, 500);

        expect(reportLog(line(cut))).toContain('1 other line withheld');
    });
});

describe('buildDiagnostics: what it does say', () => {
    it('is the whole picture for a wired window', () => {
        expect(reportLog(line('tmux housekeeping: 1 killed, 2 old sessions kept', { level: 'Info', at: NOW - 12_340 }), line('something else'))).toBe([
            'Remote-SSH diagnostics',
            '',
            'Extension: 1.6.0',
            'Editor: VSCodium 1.143.17232 on linux x64',
            'Remote: linux, connected',
            'Persistent terminals: on; tmux 3.4',
            'Terminals: 2 remembered, 1 open, 3 on the host; round trip 413 ms',
            'Default terminal profile: ours',
            '',
            'remote.SSH.tmux.enabled: auto',
            'remote.SSH.tmux.handOff: auto',
            'remote.SSH.tmux.historyLimit: 50000',
            'remote.SSH.tmux.reapOnConnect: true',
            'remote.SSH.tmux.orphanMaxAgeDays: 14',
            'remote.SSH.tmux.setDefaultProfile: true',
            'remote.SSH.tmux.awayNotice: true',
            'remote.SSH.openInWindow: auto',
            '',
            'Log, in seconds before this report:',
            '-12.3 Info  tmux housekeeping: 1 killed, 2 old sessions kept',
            '1 other line withheld',
            '',
        ].join('\n'));
    });

    it('in a window that is not connected', () => {
        const text = report({ connected: false, remotePlatform: undefined, capability: undefined, layerWired: false, terminals: undefined });

        expect(text).toContain('Remote: not connected');
        expect(text).toContain('Persistent terminals: off; the remote has not been checked');
        expect(text).not.toContain('Terminals:');
    });

    it.each([
        ['windows', 'off; not available (windows)'],
        ['not-installed', 'off; not available (not-installed)'],
        ['unreachable', 'off; not available (unreachable)'],
    ] as const)('on a remote without them (%s)', (reason, expected) => {
        expect(report({ capability: { available: false, reason }, layerWired: false })).toContain(`Persistent terminals: ${expected}`);
    });

    it('when the host did not answer', () => {
        expect(report({ terminals: { mapped: 2, open: 1, onHost: undefined, roundTripMs: undefined } }))
            .toContain('Terminals: 2 remembered, 1 open; the host did not answer');
    });

    it('a slot decision, without its prose', () => {
        expect(reportLog(line('tmux slot 0: mapped=yes open=no attached=yes windows=1 owner=me stale=no handOff=auto -> restore-takeover (held by our own stale client — reclaiming with -D)')))
            .toContain('tmux slot 0: mapped=yes open=no attached=yes windows=1 owner=me stale=no handOff=auto -> restore-takeover');
    });

    it('the error code inside a known line, and nothing around it', () => {
        const text = reportLog(
            line('SSH connect failed (connect ETIMEDOUT 203.0.113.7:22), retrying in 2.5s', { level: 'Info' }),
            line('Tmux wiring failed: tmux command did not finish within 8000ms', { level: 'Info' }),
            line('tmux reconcile: retry failed: SSH connection is closed'),
            line('Tmux wiring failed: who knows'),
        );

        expect(text).toContain('SSH connect failed (ETIMEDOUT), retrying in 2.5s');
        expect(text).toContain('Tmux wiring failed: tmux command did not finish within 8000ms');
        expect(text).toContain('tmux reconcile: retry failed: SSH connection is closed');
        expect(text).toContain('Tmux wiring failed: (details withheld)');
    });

    it('the kinds of error among the withheld lines, counted', () => {
        const text = reportLog(
            line('a', { error: { name: 'Error', code: 'ECONNRESET' } }),
            line('b', { error: { name: 'Error', code: 'ECONNRESET' } }),
            line('c', { error: { name: 'DeadlineError' } }),
            line('d', { error: { name: 'alice', code: 'alice' } }),
        );

        expect(text).toContain('4 other lines withheld; errors among them: ECONNRESET (2), DeadlineError, other');
    });

    it('the newest 40 lines at most', () => {
        const log = Array.from({ length: 60 }, (_, i) => line(`tmux housekeeping: ${i} killed, 0 old sessions kept`));
        const text = report({ log });

        expect(text.match(/housekeeping/g)).toHaveLength(40);
        expect(text).toContain('housekeeping: 59 killed');
        expect(text).not.toContain('housekeeping: 19 killed');
        expect(text).toContain('20 other lines withheld');
    });
});

// A pattern whose line was reworded would silently stop matching.
describe('the allowed log lines are lines src/ really writes', () => {
    const srcDir = path.resolve(__dirname, '../src');
    const source = fs.readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
        .filter(file => file.endsWith('.ts') && path.basename(file) !== 'diagnostics.ts')
        .map(file => fs.readFileSync(path.join(srcDir, file), 'utf8'))
        .join('\n');

    // The two slot lines are put together from pieces, so the function that does it is asked.
    it.each(LOG_LINES.filter(template => !template.startsWith('tmux slot')))('%s', (template) => {
        const literals = template.split(/\{[^}]*\}/).map(part => part.replace(/^[\s()]+|[\s()]+$/g, '')).filter(part => part.length >= 6);
        expect(literals.length).toBeGreaterThan(0);
        expect(literals.filter(part => !source.includes(part))).toEqual([]);
    });

    it.each<SlotInput>([
        { slot: 0, mapped: true, openHere: false, remote: { attached: true, windows: 1, owner: 'me', stale: false }, handOff: 'auto' },
        { slot: 1, mapped: false, openHere: false, remote: { attached: true, windows: 1, owner: 'other', stale: true }, handOff: 'auto' },
        { slot: 2, mapped: false, openHere: false, remote: { attached: true, windows: 1, owner: 'unknown', stale: false }, handOff: 'ask' },
        { slot: 3, mapped: true, openHere: true, remote: undefined, handOff: 'never' },
        { slot: 4, mapped: false, openHere: false, remote: { attached: false, windows: 1, owner: 'other', stale: false }, handOff: 'auto' },
    ])('a decision on slot $slot', (input) => {
        const text = reportLog(line(`tmux ${describeSlot(input)}`));

        expect(text).toContain(`tmux slot ${input.slot}: mapped=`);
        expect(text).not.toContain('withheld');
    });
});
