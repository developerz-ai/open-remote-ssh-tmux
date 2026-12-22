import { spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { REACH_SERVER } from '../../src/tmux/socketRecovery';
import {
    buildAttachOrCreateArgv,
    buildClaimSessionCommand,
    buildListSessions,
    clampHistoryLimit,
    decodeFolderTag,
    escapeShellArg,
    isDuplicateSession,
    parseClaimedSession,
    tmuxFeatures,
} from '../../src/tmux/tmuxSession';

// The chain a terminal launches and the claim ahead of it: exact argv, quoting, and what it may
// change on the user's tmux server. What tmux makes of it is in test/integration/hardening.itest.ts.

// sha1-12 of `host + ' ' + workspacePath`, pinned.
const HASH_PROJ = '92fc6cc41565';   // 'example.com /home/user/proj'

describe('escapeShellArg', () => {
    it('wraps a plain word in single quotes', () => {
        expect(escapeShellArg('abc')).toBe(`'abc'`);
    });

    it('closes/escapes/reopens an embedded single quote (POSIX \'\\\'\')', () => {
        expect(escapeShellArg(`a'b`)).toBe(`'a'\\''b'`);
    });

    it('keeps spaces as one word', () => {
        expect(escapeShellArg('a b')).toBe(`'a b'`);
    });

    it('neutralises $ so the shell cannot expand it', () => {
        expect(escapeShellArg('$HOME')).toBe(`'$HOME'`);
    });

    it('neutralises backticks (command substitution)', () => {
        expect(escapeShellArg('`id`')).toBe(`'\`id\`'`);
    });

    it('keeps a newline literal inside the quotes', () => {
        expect(escapeShellArg('a\nb')).toBe(`'a\nb'`);
    });

    it('neutralises a command separator', () => {
        expect(escapeShellArg('a;b')).toBe(`'a;b'`);
    });

    it('preserves UTF-8 bytes verbatim', () => {
        expect(escapeShellArg('café ☕')).toBe(`'café ☕'`);
    });
});

describe('clampHistoryLimit', () => {
    // A value tmux rejects (`1.5`, `-1`, `1e10`) used to abort the whole `;` chain before
    // `new-session`, so no terminal could open at all — reproduced on every rig version.
    it.each([
        [1.5, 50000],
        [-1, 50000],
        [1e10, 1_000_000],
        [Number.NaN, 50000],
        [Number.POSITIVE_INFINITY, 50000],
        ['50', 50000],
        [undefined, 50000],
        [0, 0],
        [1_000_000, 1_000_000],
        [2000, 2000],
    ] as const)('%s -> %s', (input, expected) => {
        expect(clampHistoryLimit(input)).toBe(expected);
    });
});

describe('tmuxFeatures', () => {
    // tmux 3.7 ("When history-limit is changed, apply to existing panes") is the only
    // version split the chain needs: from there a session-scoped history-limit reaches
    // the pane, and touching the global would resize every pane of the user's server.
    it.each([
        ['2.6', false],
        ['3.0a', false],
        ['3.4', false],
        ['3.5a', false],
        ['3.6b', false],
        ['3.7', true],
        ['3.8', true],
        ['10.0', true],
        ['next-3.7', true],
        ['master', true],
        [undefined, true],
    ] as const)('%s -> liveHistoryLimit %s', (version, live) => {
        expect(tmuxFeatures(version).liveHistoryLimit).toBe(live);
    });

    // `-T` (client terminal features) and `new-session -e` both arrived in 3.2 (tmux.c /
    // cmd-new-session.c of 3.1c vs 3.2); the `hyperlinks` feature in 3.4. An UNKNOWN version
    // gets neither flag: an old tmux refuses an unknown flag outright — no terminal at all.
    it.each([
        ['2.6', undefined, false],
        ['3.0a', undefined, false],
        ['3.1c', undefined, false],
        ['3.2', 'RGB,sync', true],
        ['3.3a', 'RGB,sync', true],
        ['3.4', 'RGB,hyperlinks,sync', true],
        ['3.5a', 'RGB,hyperlinks,sync', true],
        ['3.8', 'RGB,hyperlinks,sync', true],
        ['10.0', 'RGB,hyperlinks,sync', true],
        ['master', undefined, false],
        [undefined, undefined, false],
    ] as const)('%s -> clientFeatures %s, sessionEnvironment %s', (version, clientFeatures, sessionEnvironment) => {
        expect(tmuxFeatures(version).clientFeatures).toBe(clientFeatures);
        expect(tmuxFeatures(version).sessionEnvironment).toBe(sessionEnvironment);
    });
});

describe('buildAttachOrCreateArgv', () => {
    // The argv form is what a VS Code terminal profile's `shellArgs` carries. The pty host
    // hands it to execve directly — NO shell — so the tmux command separator is a bare `;`
    // element. tmux itself still reads two things in it: formats (`#…`) in `-c` and in its
    // shell jobs, and a trailing `;` on any element (both verified on the rig).
    const NAME = `code-${HASH_PROJ}-0`;
    const TMUX = '/usr/local/bin/tmux';
    const Q = `'${TMUX}'`;

    // The `if-shell -F` predicate guarding the PageUp/PageDown bindings: 1 = the pane's
    // application keeps the key, 0 = it means "scroll" and is ours. Pinned as a literal so
    // a change to the builder's format string has to be made deliberately in both places.
    // The session-name test is the exact `code-<12 hex>-<slot>` shape `sessionName` mints,
    // spelled with globs (2.6 has no regex match): 12 hex digits and a digit, then no
    // non-digit anywhere after the hash, and no leading zero.
    const HEX12 = '[0-9a-f]'.repeat(12);
    const INNER = '#{?alternate_on,1,#{?#{==:#{pane_current_command},ssh},1,#{?#{m:*sh,#{pane_current_command}},0,1}}}';
    const PASS_THROUGH = `#{?#{m:code-${HEX12}-[0-9]*,#{session_name}},`
        + `#{?#{m:code-${HEX12}-*[!0-9]*,#{session_name}},1,`
        + `#{?#{m:code-${HEX12}-0?*,#{session_name}},1,${INNER}}}`
        + ',1}';
    /** The predicate of the binding releases up to 1.4.x made (no session guard). */
    const PASS_THROUGH_V1 = '#{?alternate_on,1,#{?#{m:*sh,#{pane_current_command}},0,1}}';
    /** As it must be written inside a tmux shell job, which is format-expanded first. */
    const inJob = (text: string): string => text.replace(/#/g, '##');
    /** The `if-shell` job that succeeds when the USER has `key` bound (a binding not ours). */
    /** A binding's command exactly as `list-keys` prints it back — the same bytes on 2.6,
     * 3.0a, 3.4, 3.5a and 3.8 (only the `bind-key … <key>` prefix and its padding differ). */
    const printed = (predicate: string, key: string): string =>
        `if-shell -F "${predicate}" "send-keys ${key}"${key === 'PPage' ? ' "copy-mode -eu"' : ''}`;
    const userBound = (tmux: string, key: string): string =>
        `${tmux} list-keys -T root | grep -E '^bind-key +(-r +)?-T +root +${key} ' | sed -E 's/^bind-key +-T +root +${key} +//'`
        + ` | grep -Fxqv -e '${inJob(printed(PASS_THROUGH, key))}' -e '${inJob(printed(PASS_THROUGH_V1, key))}'`;
    /** The client flags and the create's `-e` on tmux >= 3.4. */
    const CLIENT = ['-u', '-T', 'RGB,hyperlinks,sync'];
    const PANE_ENV = ['-e', 'COLORTERM=truecolor'];

    const SESSION_TAIL = [
        ';', 'set-option', '-t', `=${NAME}:`, 'destroy-unattached', 'off',
        ';', 'set-option', '-t', `=${NAME}:`, 'detach-on-destroy', 'on',
        ';', 'set-window-option', '-t', `=${NAME}`, 'remain-on-exit', 'off',
        ';', 'set-option', '-t', `=${NAME}:`, 'status', 'off',
        ';', 'set-option', '-t', `=${NAME}:`, 'history-limit', '50000',
        ';', 'set-option', '-t', `=${NAME}:`, 'mouse', 'on',
        ';', 'set-option', '-t', `=${NAME}:`, 'prefix', 'None',
        ';', 'set-option', '-t', `=${NAME}:`, 'prefix2', 'None',
        ';', 'if-shell', '-F', '#{==:#{escape-time},500}', 'set-option -s escape-time 10',
        ';', 'if-shell', '-F', '#{==:#{set-clipboard},external}', 'set-option -s set-clipboard on',
        ';', 'if-shell', userBound(Q, 'PPage'), '',
        `bind-key -n PPage if-shell -F '${PASS_THROUGH}' 'send-keys PPage' 'copy-mode -eu'`,
        ';', 'if-shell', userBound(Q, 'NPage'), '',
        `bind-key -n NPage if-shell -F '${PASS_THROUGH}' 'send-keys NPage'`,
        ';', 'set-option', '-t', `=${NAME}:`, '@orst_folder', Buffer.from('/home/user/proj').toString('base64url'),
    ];

    it('tmux >= 3.7: sets history-limit on the session only — the global is never touched', () => {
        expect(buildAttachOrCreateArgv(NAME, '/home/user/proj', undefined, { tmuxPath: TMUX, tmuxVersion: '3.8' })).toEqual([
            ...CLIENT,
            'new-session', '-A', '-s', NAME, '-c', '/home/user/proj', ...PANE_ENV,
            ...SESSION_TAIL,
        ]);
    });

    // Before 3.7 `history-limit` is read only when a pane is created, and `new-session`
    // creates the pane before any chained command runs, so the global is the only lever.
    // `set-option -gu` (the old restore) reset it to tmux's built-in 2000, not the user's
    // own value — reproduced on every rig version. So the user's exact global is saved
    // first. `show-options -gv` in a shell job, not a `#{history-limit}` format: a format
    // resolves through the most recent session, so a session-local value there would be
    // "restored" as the global (verified on the rig).
    it('tmux < 3.7: saves the user\'s global, sets ours for the new pane, restores theirs', () => {
        expect(buildAttachOrCreateArgv(NAME, '/home/user/proj', undefined, { tmuxPath: TMUX, tmuxVersion: '3.4' })).toEqual([
            ...CLIENT,
            'run-shell', `${Q} set-option -g @orst_saved_hl "$(${Q} show-options -gv history-limit)"`,
            ';', 'set-option', '-g', 'history-limit', '50000',
            ';', 'new-session', '-A', '-s', NAME, '-c', '/home/user/proj', ...PANE_ENV,
            ';', 'set-option', '-gF', 'history-limit', '#{@orst_saved_hl}',
            ...SESSION_TAIL,
        ]);
    });

    // tmux decides PER CLIENT, from LC_ALL/LC_CTYPE/LANG, whether the terminal is UTF-8. With
    // `LC_ALL=C` in the pty's environment every non-ASCII glyph came out as `_` (reproduced
    // on 3.4) in a terminal that renders UTF-8 regardless. `-u` is a flag of the tmux CLIENT,
    // so it precedes the first command — on every version.
    it.each(['2.6', '3.0a', '3.4', '3.8', undefined])('tmux %s: opens with the client flag -u', tmuxVersion => {
        expect(buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion })[0]).toBe('-u');
        expect(buildClaimSessionCommand(NAME, '/p', { tmuxVersion })).toContain(`$('tmux' '-u' `);
    });

    // xterm.js does 24-bit colour, OSC 8 hyperlinks and synchronized output, none of which
    // tmux assumes of `xterm-256color`: RGB was quantised to the 256 palette and hyperlinks
    // dropped (reproduced on 3.4). `-T` describes THIS client only — no server write.
    it('tmux >= 3.2: declares the client\'s features with -T, hyperlinks from 3.4', () => {
        expect(buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion: '3.2a' }).slice(0, 4))
            .toEqual(['-u', '-T', 'RGB,sync', 'run-shell']);
        expect(buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion: '3.8' }).slice(0, 4))
            .toEqual(['-u', '-T', 'RGB,hyperlinks,sync', 'new-session']);
        for (const tmuxVersion of ['3.2', '3.4', '3.8']) {
            expect(buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion }).join(' ')).not.toContain('terminal-overrides');
        }
    });

    // Below 3.2 (and for a version we could not read, where an unknown flag would mean no
    // terminal at all) the only lever is the `Tc` terminal override — a SERVER option. It
    // must be in place before `new-session` opens the client's terminal, and it is appended
    // only when the server does not carry it yet: once per server, never once per attach.
    it.each(['2.6', '3.0a', '3.1c', undefined])('tmux %s: appends the Tc override once, before new-session, and no -T', tmuxVersion => {
        const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxPath: TMUX, tmuxVersion });
        expect(argv.slice(0, 6)).toEqual([
            '-u',
            'if-shell', `${Q} show-options -s terminal-overrides | grep -Eq ':Tc(@|:|"|$)'`, '',
            'set-option -as terminal-overrides ",xterm*:Tc"',
            ';',
        ]);
        expect(argv).not.toContain('-T');
        expect(argv.indexOf('if-shell')).toBeLessThan(argv.indexOf('new-session'));
    });

    // The check that guards the append, run by a real `sh` over `show-options` output in the
    // shapes tmux prints (2.6 quotes each entry; 3.x does not). Exit 0 = leave it alone.
    describe.skipIf(process.platform === 'win32')('the "does the server already say something about Tc?" job, run under sh', () => {
        const dir = mkdtempSync(join(tmpdir(), 'orst-tc-'));
        const stub = join(dir, 'tmux');
        const lines = join(dir, 'lines');
        writeFileSync(stub, `#!/bin/sh\ncat ${escapeShellArg(lines)}\n`);
        chmodSync(stub, 0o755);
        afterAll(() => rmSync(dir, { recursive: true, force: true }));

        const DEFAULT_26 = 'terminal-overrides[0] "xterm*:XT:Ms=\\\\E]52;%p1%s;%p2%s\\\\007:Cs=\\\\E]12;%p1%s\\\\007:Cr=\\\\E]112\\\\007:Ss=\\\\E[%p1%d q:Se=\\\\E[2 q"';

        function alreadySaid(overrides: string[]): boolean {
            writeFileSync(lines, overrides.map(line => `${line}\n`).join(''));
            const job = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxPath: stub, tmuxVersion: '2.6' })[2];
            const result = spawnSync('sh', ['-c', job.replace(/##/g, '#')], { encoding: 'utf8' });
            expect(result.stderr).toBe('');
            return result.status === 0;
        }

        it('tmux\'s own defaults say nothing about Tc: append', () => {
            expect(alreadySaid([DEFAULT_26, 'terminal-overrides[1] "screen*:XT"'])).toBe(false);
            expect(alreadySaid(['terminal-overrides'])).toBe(false);
            expect(alreadySaid([])).toBe(false);
        });

        // A user who REMOVED truecolor (`Tc@`) had it re-enabled by our append, which the
        // old check (`xterm*:Tc` literally) did not see. Any mention of Tc is their decision.
        it.each([
            'terminal-overrides[2] "xterm-256color:Tc@"',
            'terminal-overrides[2] xterm-256color:Tc@',
            'terminal-overrides[1] xterm*:Tc',
            'terminal-overrides[1] "xterm*:Tc"',
            'terminal-overrides[1] xterm*:Tc:smcup@',
            'terminal-overrides[1] xterm-kitty:XT:Tc@:sitm=x',
            'terminal-overrides[1] *:Tc',
            'terminal-overrides ",xterm*:Tc"',
        ])('%s: the user has decided — never append', entry => {
            expect(alreadySaid([DEFAULT_26, entry])).toBe(true);
        });

        it('a capability that merely starts with or contains "Tc" is not Tc', () => {
            expect(alreadySaid(['terminal-overrides[1] xterm*:XTc=1:Tcx'])).toBe(false);
        });
    });

    // The pane's environment is the tmux SERVER's, not VS Code's terminal's, so COLORTERM
    // (which VS Code sets in its own terminals) has to be handed to the session. `-e` only
    // exists from 3.2, and an unknown flag fails the create.
    it('tmux >= 3.2: tells the pane COLORTERM=truecolor at create; never below or for an unknown version', () => {
        for (const tmuxVersion of ['3.2', '3.4', '3.8']) {
            const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion });
            expect(argv.slice(argv.indexOf('-c') + 2, argv.indexOf('-c') + 4)).toEqual(PANE_ENV);
        }
        for (const tmuxVersion of ['2.6', '3.0a', '3.1c', undefined]) {
            expect(buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion })).not.toContain('-e');
        }
    });

    // `terminalProvider` reads a terminal's slot back out of its `shellArgs` as the element
    // after the FIRST `-s`. Nothing ahead of `new-session` may be a bare `-s` (so the
    // override is appended with `-as`, in one string).
    it.each(['2.6', '3.4', '3.8', undefined])('tmux %s: the first -s is still new-session\'s, followed by the name', tmuxVersion => {
        for (const takeOver of [false, true]) {
            const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion, takeOver, owner: '1a2b3c4d-0011aabb' });
            expect(argv[argv.indexOf('-s') + 1]).toBe(NAME);
        }
    });

    // Key tables are server-global, so the PageUp/PageDown bindings exist in the user's own
    // sessions too. The predicate hands the key straight through unless the session is
    // named like ours, and `ssh` (ends in `sh`, is not a prompt) keeps its keys as well.
    it('binds PageUp/PageDown so they act only in our own sessions, and never under ssh', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion: '3.8' });
        const binding = argv.find(arg => arg.startsWith('bind-key -n PPage '));
        expect(binding).toBe(`bind-key -n PPage if-shell -F '${PASS_THROUGH}' 'send-keys PPage' 'copy-mode -eu'`);
        expect(PASS_THROUGH.endsWith(',1}')).toBe(true);
        expect(PASS_THROUGH).toContain('#{?#{==:#{pane_current_command},ssh},1,');
        // tmux 2.6 has `?`, `==:` and `m:` but no `&&` / `||`.
        expect(PASS_THROUGH).not.toMatch(/#\{(&&|\|\|):/);
    });

    // An earlier version's binding (no session guard) is still on a long-lived server. The
    // test that guards the bind is "the USER bound it": a line for the key that is not ours.
    it('replaces its own earlier binding, keeps the user\'s', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxPath: TMUX });
        expect(argv).toContain(userBound(Q, 'PPage'));
        expect(argv).toContain(userBound(Q, 'NPage'));
    });

    // A binding is OURS only if it is, whole, one we made: today's, or the one releases up to
    // 1.4.x bound — predicate AND actions. Matching the predicate alone took a user's own
    // binding that reuses our predicate with different actions for ours, and overwrote it.
    it('tells its own bindings by the complete binding, never by the predicate alone', () => {
        for (const key of ['PPage', 'NPage']) {
            const job = userBound(Q, key);
            expect(job).toContain(`grep -E '^bind-key +(-r +)?-T +root +${key} '`);
            expect(job).toContain(`sed -E 's/^bind-key +-T +root +${key} +//'`);
            expect(job).toContain(`grep -Fxqv -e '${inJob(printed(PASS_THROUGH, key))}' -e '${inJob(printed(PASS_THROUGH_V1, key))}'`);
            // tmux format-expands the job before the shell runs it: every `#` is written `##`.
            expect(job.replace(/##/g, '')).not.toContain('#');
        }
        // The patterns sit in '…' in the job.
        expect(PASS_THROUGH + PASS_THROUGH_V1).not.toContain('\'');
    });

    // The job itself, run by a real `sh` against a stand-in `tmux` that prints root-table
    // lines in each layout tmux uses (captured from the rig: 2.6, 3.4 and 3.8 pad the
    // `bind-key … <key>` prefix differently; the command after it is identical). Exit 0 means
    // "the USER has bound this key" — the chain then leaves it alone.
    describe.skipIf(process.platform === 'win32')('the "has the user bound this key?" job, run under sh', () => {
        const dir = mkdtempSync(join(tmpdir(), 'orst-keys-'));
        const stub = join(dir, 'tmux');
        const lines = join(dir, 'lines');
        writeFileSync(stub, `#!/bin/sh\ncat ${escapeShellArg(lines)}\n`);
        chmodSync(stub, 0o755);
        afterAll(() => rmSync(dir, { recursive: true, force: true }));

        const PREFIXES: Record<string, (key: string) => string> = {
            2.6: key => `bind-key -T root ${key}            `,
            3.4: key => `bind-key -T root ${key}                  `,
            3.8: key => `bind-key  -T root ${key}                     `,
        };
        const MOUSE = 'bind-key -T root MouseDown1Pane   select-pane -t = \\; send-keys -M';

        function userHasBound(key: string, rootTable: string[]): boolean {
            writeFileSync(lines, [MOUSE, ...rootTable].map(line => `${line}\n`).join(''));
            const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxPath: stub });
            const job = argv.find(arg => arg.includes('list-keys') && arg.includes(`+root +${key} `))!;
            // What tmux hands the shell: the job with its `##` escapes expanded.
            const result = spawnSync('sh', ['-c', job.replace(/##/g, '#')], { encoding: 'utf8' });
            expect(result.stderr).toBe('');
            return result.status === 0;
        }

        describe.each(Object.keys(PREFIXES))('list-keys layout of tmux %s', version => {
            const line = (key: string, command: string): string => `${PREFIXES[version](key)}${command}`;

            it.each(['PPage', 'NPage'])('%s unbound: not the user\'s', key => {
                expect(userHasBound(key, [])).toBe(false);
            });

            it.each(['PPage', 'NPage'])('%s bound by us, today\'s binding or the 1.4.x one: not the user\'s', key => {
                expect(userHasBound(key, [line(key, printed(PASS_THROUGH, key))])).toBe(false);
                expect(userHasBound(key, [line(key, printed(PASS_THROUGH_V1, key))])).toBe(false);
            });

            // The reviewer's case: our exact predicate, the user's own actions.
            it.each([
                ['PPage', `if-shell -F "${PASS_THROUGH}" "send-keys PPage" "copy-mode -u"`],
                ['PPage', `if-shell -F "${PASS_THROUGH}" "send-keys PPage" "copy-mode -eu" "display-message hi"`],
                ['PPage', `if-shell -F "${PASS_THROUGH_V1}" "send-keys PPage" "copy-mode -e"`],
                ['PPage', `if-shell -F "${PASS_THROUGH}" "send-keys PPage"`],
                ['NPage', `if-shell -F "${PASS_THROUGH}" "send-keys NPage" "copy-mode -e"`],
                ['NPage', `if-shell -F "${PASS_THROUGH_V1}" "send-keys PPage"`],
                ['PPage', `if-shell -F "#{?alternate_on,1,0}" "send-keys PPage" "copy-mode -eu"`],
                ['PPage', 'copy-mode -u'],
            ])('%s bound by the user as %s: theirs', (key, command) => {
                expect(userHasBound(key, [line(key, command)])).toBe(true);
            });

            // We never bind with -r (repeat): such a binding is the user's, whatever it runs.
            it('our command under the user\'s -r flag: theirs', () => {
                const repeat = PREFIXES[version]('PPage').replace('bind-key', 'bind-key -r');
                expect(userHasBound('PPage', [`${repeat}${printed(PASS_THROUGH, 'PPage')}`])).toBe(true);
            });

            // The key is the one in the binding's HEADER. Another key whose command merely
            // mentions this one was counted as a binding of it — and ours was never made.
            it.each(['PPage', 'NPage'])('another key whose command text mentions %s is not a binding of it', key => {
                expect(userHasBound(key, [
                    line('F5', `run-shell "tmux list-keys -T root ${key} | head"`),
                    line('F6', `display-message "bind-key -T root ${key} copy-mode"`),
                    line('C-a', `send-keys ${key} `),
                ])).toBe(false);
            });

            it('a binding of the other key never decides this one', () => {
                expect(userHasBound('PPage', [line('NPage', 'copy-mode')])).toBe(false);
                expect(userHasBound('NPage', [line('PPage', 'copy-mode -u'), line('NPage', printed(PASS_THROUGH, 'NPage'))])).toBe(false);
            });
        });
    });

    // The glob in the released predicate matched a user's own `code-a-0`. The shape test is
    // three globs: has the 12-hex hash and a digit; no non-digit after it; no leading zero.
    it('guards on the exact owned-session shape, not a loose code-* glob', () => {
        expect(PASS_THROUGH).not.toContain('code-[0-9a-f]*-');
        expect(PASS_THROUGH.split(HEX12)).toHaveLength(4);
        expect(PASS_THROUGH).toContain(`#{?#{m:code-${HEX12}-*[!0-9]*,#{session_name}},1,`);
        expect(PASS_THROUGH).toContain(`#{?#{m:code-${HEX12}-0?*,#{session_name}},1,`);
    });

    it('never resets the global history-limit to the built-in default (-gu)', () => {
        for (const tmuxVersion of ['2.6', '3.4', '3.8']) {
            expect(buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion })).not.toContain('-gu');
        }
    });

    it('restores the global immediately after new-session, before anything that can fail', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion: '2.6' });
        const create = argv.indexOf('new-session');
        expect(argv.slice(create + 6, create + 11)).toEqual([';', 'set-option', '-gF', 'history-limit', '#{@orst_saved_hl}']);
    });

    it('defaults to the modern chain and a bare tmux when version/path are unknown', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/p');
        expect(argv).not.toContain('run-shell');
        expect(argv).toContain(userBound(`'tmux'`, 'PPage'));
    });

    // tmux's prefix (C-b) is a tmux UI the user never asked for, and it eats a key Claude
    // Code uses. Session-scoped, so the user's own sessions keep theirs.
    it('disables the prefix keys for our session only', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/p');
        for (const option of ['prefix', 'prefix2']) {
            const at = argv.indexOf(option);
            expect(argv.slice(at - 3, at + 2)).toEqual(['set-option', '-t', `=${NAME}:`, option, 'None']);
        }
    });

    // `escape-time`, `set-clipboard` and the root key table are server-wide: each is
    // changed only while it still holds tmux's built-in default / is unbound, so a value
    // the user configured is left alone.
    it('touches server-wide state only where the user left tmux\'s default', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxVersion: '3.8' });
        // No unconditional server/global write anywhere in the modern chain...
        expect(argv.filter((arg, i) => arg === 'set-option' && ['-s', '-g'].includes(argv[i + 1]))).toEqual([]);
        expect(argv).not.toContain('bind-key');
        // ...only guarded ones: each runs as the then-branch of a default test.
        expect(argv.slice(argv.indexOf('set-option -s escape-time 10') - 3)[0]).toBe('if-shell');
        expect(argv[argv.indexOf('set-option -s escape-time 10') - 1]).toBe('#{==:#{escape-time},500}');
        expect(argv[argv.indexOf('set-option -s set-clipboard on') - 1]).toBe('#{==:#{set-clipboard},external}');
    });

    it('keeps the user\'s PageUp/PageDown when they bound one (if-shell then-branch is empty)', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxPath: TMUX });
        for (const key of ['PPage', 'NPage']) {
            const at = argv.indexOf(userBound(Q, key));
            expect(argv[at - 1]).toBe('if-shell');
            expect(argv[at + 1]).toBe('');
            expect(argv[at + 2]).toMatch(new RegExp(`^bind-key -n ${key} if-shell -F `));
        }
    });

    it('quotes the tmux path for the shell jobs and escapes # for tmux formats', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxPath: `/opt/it's #1/tmux`, tmuxVersion: '3.4' });
        const quoted = `'/opt/it'\\''s ##1/tmux'`;
        expect(argv[argv.indexOf('run-shell') + 1])
            .toBe(`${quoted} set-option -g @orst_saved_hl "$(${quoted} show-options -gv history-limit)"`);
        expect(argv).toContain(userBound(quoted, 'PPage'));
        const old = buildAttachOrCreateArgv(NAME, '/p', undefined, { tmuxPath: `/opt/it's #1/tmux`, tmuxVersion: '2.6' });
        expect(old[2]).toBe(`${quoted} show-options -s terminal-overrides | grep -Eq ':Tc(@|:|"|$)'`);
    });

    // SECURITY: tmux format-expands `new-session -c`, so a directory named
    // `x#(touch $HOME/pwned)` RAN that command on every rig version, and `#S` changed the
    // directory. `##` is tmux's literal `#`. A trailing `;` on any argv element is read as
    // a command separator; `\;` is its literal form (verified 2.6 … 3.8).
    it.each([
        ['/home/u/x#(touch $HOME/pwned)', '/home/u/x##(touch $HOME/pwned)'],
        ['/home/u/x#S', '/home/u/x##S'],
        // tmux 3.4 leaves any run of `#` before a `[` alone (it reads a style there), so `##[`
        // stayed `##[` and the shell started in $HOME. An unset option splits the pair.
        ['/home/u/x#[b]', '/home/u/x###{@orst_none}[b]'],
        ['/home/u/x##[b]#', '/home/u/x#####{@orst_none}[b]##'],
        ['/home/u/x;', '/home/u/x\\;'],
        ['/home/u/z;;', '/home/u/z;\\;'],
        ['/home/u/y\\;', '/home/u/y\\\\;'],
        ['/home/u/a;b', '/home/u/a;b'],
        [`/tmp/pwn'; rm -rf $HOME'`, `/tmp/pwn'; rm -rf $HOME'`],
    ])('passes cwd %j to tmux as the literal %j', (cwd, expected) => {
        const argv = buildAttachOrCreateArgv(NAME, cwd);
        expect(argv[argv.indexOf('-c') + 1]).toBe(expected);
    });

    // What "Go to Running Terminal..." shows. Last in the chain: should tmux ever refuse it,
    // everything the terminal needs has already happened.
    it('records the folder on the session, as the very last command', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/srv/проект; #(id)');
        const tag = Buffer.from('/srv/проект; #(id)', 'utf8').toString('base64url');
        expect(argv.slice(-6)).toEqual([';', 'set-option', '-t', `=${NAME}:`, '@orst_folder', tag]);
        expect(decodeFolderTag(tag)).toBe('/srv/проект; #(id)');
    });

    // tmux refuses a command line over about 16 KB, and a refused attach is no terminal.
    it('leaves a very long folder unrecorded instead of risking the terminal', () => {
        expect(buildAttachOrCreateArgv(NAME, `/${'x'.repeat(1023)}`)).toContain('@orst_folder');
        expect(buildAttachOrCreateArgv(NAME, `/${'x'.repeat(1024)}`)).not.toContain('@orst_folder');
        expect(buildAttachOrCreateArgv(NAME, `/${'é'.repeat(600)}`)).not.toContain('@orst_folder');
    });

    // `takeOver` emits `-D`, which with `-A` makes tmux behave like `attach-session -d`:
    // it evicts whatever client is already on the session before attaching. Used only to
    // reclaim a slot THIS client owns (see src/tmux/slotState.ts).
    it('emits -D right after -A when taking a slot back from a stale client', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/home/user/proj', undefined, { takeOver: true });
        const at = argv.indexOf('new-session');
        expect(argv.slice(at, at + 7)).toEqual([
            'new-session', '-A', '-D', '-s', NAME, '-c', '/home/user/proj',
        ]);
    });

    it('omits -D by default so a normal attach never evicts anyone', () => {
        expect(buildAttachOrCreateArgv(NAME, '/home/user/proj')).not.toContain('-D');
        expect(buildAttachOrCreateArgv(NAME, '/home/user/proj', undefined, { takeOver: false })).not.toContain('-D');
    });

    it('keeps the shell argument last when taking over', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/home/user/proj', '/bin/zsh', { takeOver: true });
        const at = argv.indexOf('new-session');
        expect(argv.slice(at, at + 8)).toEqual([
            'new-session', '-A', '-D', '-s', NAME, '-c', '/home/user/proj', '/bin/zsh',
        ]);
    });

    it('carries -A, and switches destroy-unattached off whatever the user\'s config says', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/home/user/proj');
        expect(argv).toContain('-A');
        expect(argv[argv.indexOf('destroy-unattached') + 1]).toBe('off');
        expect(argv.filter(arg => arg.includes('destroy-unattached'))).toHaveLength(1);
    });

    it('enables mouse mode for our session so the wheel scrolls scrollback, not shell history', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/home/user/proj');
        const mouse = argv.indexOf('mouse');
        expect(argv.slice(mouse - 4, mouse + 2)).toEqual([';', 'set-option', '-t', `=${NAME}:`, 'mouse', 'on']);
    });

    it('honours a caller-supplied history limit, clamped', () => {
        const at = (argv: string[]) => argv[argv.lastIndexOf('history-limit') + 1];
        expect(at(buildAttachOrCreateArgv(NAME, '/p', undefined, { historyLimit: 100000 }))).toBe('100000');
        expect(at(buildAttachOrCreateArgv(NAME, '/p', undefined, { historyLimit: -1 }))).toBe('50000');
        expect(at(buildAttachOrCreateArgv(NAME, '/p', undefined, { historyLimit: 1.5, tmuxVersion: '3.4' }))).toBe('50000');
        const borrowed = buildAttachOrCreateArgv(NAME, '/p', undefined, { historyLimit: 1e10, tmuxVersion: '3.4' });
        expect(borrowed.slice(borrowed.indexOf('-g'), borrowed.indexOf('-g') + 3)).toEqual(['-g', 'history-limit', '1000000']);
    });
});

describe('buildClaimSessionCommand (05 l: a new slot is claimed on the remote before it is handed out)', () => {
    const NAME = `code-${HASH_PROJ}-0`;
    const OWNER = '1a2b3c4d-0011aabb';

    it('is the attach chain with a detached create (-d, no -A), every word shell-quoted', () => {
        const argv = buildAttachOrCreateArgv(NAME, '/srv/p', undefined, { tmuxVersion: '3.8', owner: OWNER, detached: true });
        const create = argv.indexOf('new-session');
        expect(argv.slice(create, create + 6)).toEqual(['new-session', '-d', '-s', NAME, '-c', '/srv/p']);
        expect(argv).not.toContain('-A');
        expect(buildClaimSessionCommand(NAME, '/srv/p', { tmuxVersion: '3.8', owner: OWNER }))
            .toContain(`$('tmux' ${argv.map(escapeShellArg).join(' ')}) && `);
    });

    // tmux hung, and the claim is carried out when nobody waits for it any more. What it takes back
    // is checked by tmux (`buildKillSessions`), so that a session in use can never be meant.
    describe.skipIf(process.platform === 'win32')('run by sh, on a tmux that takes its time', () => {
        const dir = mkdtempSync(join(tmpdir(), 'orst-claim-'));
        afterAll(() => rmSync(dir, { recursive: true, force: true }));

        /** `seconds`: how far the clock goes while the session is created. */
        function claim(seconds: number, createFails = false) {
            const script = (file: string, lines: string): void => {
                writeFileSync(join(dir, file), `#!/bin/sh\n${lines}\n`);
                chmodSync(join(dir, file), 0o755);
            };
            writeFileSync(join(dir, 'now'), '1000');
            writeFileSync(join(dir, 'killed'), '');
            script('date', `cat '${dir}/now'`);
            script('tmux', `case " $* " in
                *' new-session '*) echo ${1000 + seconds} > '${dir}/now'; ${createFails ? 'echo "duplicate session: x" >&2; exit 1' : 'echo 1700000000'};;
                *kill-session*) echo "$*" >> '${dir}/killed';;
            esac`);
            const command = buildClaimSessionCommand(NAME, '/srv/p', { tmuxVersion: '3.8', owner: OWNER, tmuxPath: join(dir, 'tmux') }).slice(`${REACH_SERVER}; `.length);
            const { stdout, stderr, status } = spawnSync('sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
            return { stdout, stderr, status, killed: readFileSync(join(dir, 'killed'), 'utf8') };
        }

        it('answers with what it created when that was in time', () => {
            expect(claim(5)).toEqual({ stdout: '1700000000\n', stderr: '', status: 0, killed: '' });
        });

        it('takes it back and fails when it was not', () => {
            const { stdout, stderr, status, killed } = claim(6);

            expect({ stdout, stderr, status }).toEqual({ stdout: '', stderr: '', status: 1 });
            expect(killed).toContain(NAME);
            expect(killed).toContain('#{session_attached}');
            expect(killed).toContain(`#{@orst_owner},${OWNER}`);
            expect(killed).toContain('#{session_last_attached}');
        });

        it('touches nothing when the name was taken, however late', () => {
            expect(claim(60, true)).toEqual({ stdout: '', stderr: 'duplicate session: x\n', status: 1, killed: '' });
        });
    });

    it('reports when the session was created, which only the claim does', () => {
        expect(buildClaimSessionCommand(NAME, '/srv/p', { tmuxVersion: '2.6' })).toContain(`'-P' '-F' '#{session_created}'`);
        for (const takeOver of [false, true]) {
            expect(buildAttachOrCreateArgv(NAME, '/srv/p', undefined, { tmuxVersion: '3.8', owner: OWNER, takeOver })).not.toContain('-P');
        }
    });

    it.each([
        ['1700000000\n', 1_700_000_000],
        ['', undefined],
        ['duplicate session: x\n', undefined],
        ['1700000000 x\n', undefined],
        ['1700000000\n1700000001\n', undefined],
    ])('reads %j as %s', (stdout, expected) => {
        expect(parseClaimedSession(stdout)).toBe(expected);
    });

    it('below 3.7 puts the borrowed global history-limit back when the create fails (a duplicate)', () => {
        const command = buildClaimSessionCommand(NAME, '/srv/p', { tmuxVersion: '3.4', owner: OWNER, tmuxPath: '/opt/tmux' });
        expect(command).toContain(`'new-session' '-d' '-s' '${NAME}'`);
        expect(command).toMatch(/ \|\| \{ rc=\$\?; '\/opt\/tmux' set-option -gF history-limit '#\{@orst_saved_hl\}'; \(exit \$rc\); \}\) && /);
    });

    it('has no restore fallback where nothing global is borrowed', () => {
        expect(buildClaimSessionCommand(NAME, '/srv/p', { tmuxVersion: '3.8' })).not.toContain('|| { rc=');
    });

    it('keeps a hostile path inert (single argv word, format chars escaped)', () => {
        const command = buildClaimSessionCommand(NAME, '/srv/x\'; rm -rf ~; \'#(id)', { tmuxVersion: '3.8' });
        expect(command).toContain(escapeShellArg('/srv/x\'; rm -rf ~; \'##(id)'));
    });
});

describe('isDuplicateSession', () => {
    it('recognises tmux\'s duplicate-session refusal and nothing else', () => {
        expect(isDuplicateSession('duplicate session: code-abc-0')).toBe(true);
        expect(isDuplicateSession('can\'t find session: x')).toBe(false);
        expect(isDuplicateSession('')).toBe(false);
    });
});

// A server whose socket file vanished is alive and out of reach: a list finds nothing, and a
// claim starts a SECOND server, after which the first one's terminals are lost for good. What
// the script does is proven on real servers (test/integration/probe.itest.ts).
describe('restoring a lost server socket', () => {
    it('comes first in every command that can start a server or that says what is running', () => {
        expect(buildListSessions().startsWith(`${REACH_SERVER}; `)).toBe(true);
        for (const tmuxVersion of ['2.6', '3.8']) {
            expect(buildClaimSessionCommand(`code-${HASH_PROJ}-0`, '/p', { tmuxVersion }).startsWith(`${REACH_SERVER}; `)).toBe(true);
        }
    });
});
