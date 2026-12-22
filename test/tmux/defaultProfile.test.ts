import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Log from '../../src/common/logger';
import { decideDefaultProfile, DEFAULT_PROFILE_WRITE_DEADLINE_MS, defaultProfileSettingKey, DefaultProfileWriter, settingsTextSets, TMUX_PROFILE_TITLE } from '../../src/tmux/defaultProfile';
import * as vscodeMock from '../mocks/vscode';
import { ConfigurationTarget, configOverrides, inspectOverrides, remoteFiles, remoteFsControl, updateCalls, updateControl } from '../mocks/vscode';

/** A no-op Log — the writer only calls `trace`, on the paths a test does not look at. */
const noopLog = { trace: (): void => { /* no-op */ } } as unknown as Log;

/** The fully-qualified setting id the terminal layer writes its Workspace-scope default to. */
const DEFAULT_PROFILE_ID = 'terminal.integrated.defaultProfile.linux';

// `terminal.integrated.defaultProfile.linux` is the one settings write the terminal layer
// makes — Workspace scope only. The old check inspected `workspaceValue` alone, so a
// User/Global (or remote-user) default was silently clobbered by the Workspace write, and a
// stale write was never removed when tmux went off/unavailable (leaving the default pointing
// at an unregistered profile). `decideDefaultProfile` is the pure rule; `reconcile…` applies it.
describe('decideDefaultProfile: workspace default-profile write vs. user scopes', () => {
    it('wiring + nothing set at any scope → set', () => {
        expect(decideDefaultProfile(undefined, true)).toBe('set');
        expect(decideDefaultProfile({}, true)).toBe('set');
    });

    it('wiring + a user default at any scope → none (never override)', () => {
        expect(decideDefaultProfile({ workspaceValue: 'zsh' }, true)).toBe('none');
        expect(decideDefaultProfile({ globalValue: 'zsh' }, true)).toBe('none');
        expect(decideDefaultProfile({ workspaceFolderValue: 'zsh' }, true)).toBe('none');
    });

    it('wiring + only our own prior workspace write present → none (idempotent, no re-write)', () => {
        expect(decideDefaultProfile({ workspaceValue: TMUX_PROFILE_TITLE }, true)).toBe('none');
    });

    it('not wiring + our own stale workspace write → clear', () => {
        expect(decideDefaultProfile({ workspaceValue: TMUX_PROFILE_TITLE }, false)).toBe('clear');
    });

    it('not wiring + a user workspace choice → none (never remove the user\'s value)', () => {
        expect(decideDefaultProfile({ workspaceValue: 'zsh' }, false)).toBe('none');
    });

    it('not wiring + nothing set → none', () => {
        expect(decideDefaultProfile(undefined, false)).toBe('none');
        expect(decideDefaultProfile({}, false)).toBe('none');
    });

    it('not wiring + a global value (not ours to clean) → none', () => {
        expect(decideDefaultProfile({ globalValue: TMUX_PROFILE_TITLE }, false)).toBe('none');
    });
});

// VS Code picks the `terminal.integrated.defaultProfile.<suffix>` suffix from the REMOTE
// operating system, not from "is this a Unix host" — its terminal profile service resolves
// the suffix via the remote agent environment (`windows` / `osx` / `linux`). The layer
// hardcoded `.linux`, so on a macOS remote — which IS wired, since the tmux probe only gates
// off an explicit `windows` platform — the write went to a key VS Code never reads. The
// profile registered fine but "New Terminal" opened a plain non-persistent shell, and the
// user had to pick "Persistent Shell" from the dropdown every single time. The mirror
// cleanup path and the "did the user already set a default?" inspection were equally inert.
describe('defaultProfileSettingKey: the suffix follows the REMOTE platform', () => {
    it('maps macOS remotes to the osx suffix, not linux', () => {
        expect(defaultProfileSettingKey('macos')).toBe('defaultProfile.osx');
        expect(defaultProfileSettingKey('darwin')).toBe('defaultProfile.osx');
    });

    it('maps Windows remotes to the windows suffix', () => {
        expect(defaultProfileSettingKey('windows')).toBe('defaultProfile.windows');
    });

    it('maps Linux and other Unix remotes to the linux suffix', () => {
        expect(defaultProfileSettingKey('linux')).toBe('defaultProfile.linux');
        expect(defaultProfileSettingKey('freebsd')).toBe('defaultProfile.linux');
    });

    // An unlabelled platform is treated as a Unix remote everywhere else in this codebase
    // (see tmuxBootstrap's gate, which only short-circuits on the literal 'windows'), so the
    // default here must agree rather than invent a third behaviour.
    it('defaults to linux when the remote platform is unknown', () => {
        expect(defaultProfileSettingKey(undefined)).toBe('defaultProfile.linux');
    });
});

describe('settingsTextSets: is a key set in a settings file (JSON with comments)', () => {
    it.each([
        ['{"a.b": 1}', true],
        ['{ "a.b" : null }', true],
        ['{ /* "a.b": 1 */ }', false],
        ['{ // "a.b": 1\n }', false],
        ['{ "url": "http://x", "a.b": 1 }', true],
        ['{ "x": "\\"a.b\\": 1" }', false],
        ['{ "x": "a.b" }', false],
        ['{ "a.bc": 1 }', false],
        ['', false],
    ])('%s -> %s', (text, expected) => {
        expect(settingsTextSets(text, 'a.b')).toBe(expected);
    });
});

describe('DefaultProfileWriter: applies the decision to Workspace scope only', () => {
    const writer = (log = noopLog): DefaultProfileWriter => new DefaultProfileWriter(log, () => 'linux');

    beforeEach(() => {
        configOverrides.clear();
        inspectOverrides.clear();
        updateCalls.length = 0;
        remoteFiles.clear();
        remoteFsControl.before = undefined;
        vscodeMock.workspace.workspaceFolders = [{ uri: { scheme: 'vscode-remote', authority: 'ssh-remote+box', path: '/w' } }];
    });

    afterEach(() => {
        updateControl.result = undefined;
        remoteFsControl.before = undefined;
        vscodeMock.workspace.workspaceFolders = undefined;
        vscodeMock.workspace.workspaceFile = undefined;
    });

    it('wiring + nothing set → one Workspace-scope write of the tmux profile', async () => {
        await writer().reconcile(true);
        expect(updateCalls).toEqual([
            { id: DEFAULT_PROFILE_ID, value: TMUX_PROFILE_TITLE, target: ConfigurationTarget.Workspace },
        ]);
    });

    it('wiring + explicit setDefaultProfile=true + nothing set → one Workspace-scope write', async () => {
        configOverrides.set('remote.SSH.tmux.setDefaultProfile', true);
        await writer().reconcile(true);
        expect(updateCalls).toEqual([
            { id: DEFAULT_PROFILE_ID, value: TMUX_PROFILE_TITLE, target: ConfigurationTarget.Workspace },
        ]);
    });

    it('wiring + setDefaultProfile=false + nothing set → no write', async () => {
        configOverrides.set('remote.SSH.tmux.setDefaultProfile', false);
        await writer().reconcile(true);
        expect(updateCalls).toHaveLength(0);
    });

    it('wiring + a Workspace default already set → no write', async () => {
        inspectOverrides.set(DEFAULT_PROFILE_ID, { workspaceValue: 'zsh' });
        await writer().reconcile(true);
        expect(updateCalls).toHaveLength(0);
    });

    it('wiring + a User/Global default set → no write (a Workspace write would clobber it)', async () => {
        inspectOverrides.set(DEFAULT_PROFILE_ID, { globalValue: 'zsh' });
        await writer().reconcile(true);
        expect(updateCalls).toHaveLength(0);
    });

    it('not wiring + a stale write of ours → one Workspace-scope removal (undefined)', async () => {
        inspectOverrides.set(DEFAULT_PROFILE_ID, { workspaceValue: TMUX_PROFILE_TITLE });
        await writer().reconcile(false);
        expect(updateCalls).toEqual([
            { id: DEFAULT_PROFILE_ID, value: undefined, target: ConfigurationTarget.Workspace },
        ]);
    });

    it('not wiring + setDefaultProfile=false + our stale Workspace default → still clear', async () => {
        configOverrides.set('remote.SSH.tmux.setDefaultProfile', false);
        inspectOverrides.set(DEFAULT_PROFILE_ID, { workspaceValue: TMUX_PROFILE_TITLE });
        await writer().reconcile(false);
        expect(updateCalls).toEqual([
            { id: DEFAULT_PROFILE_ID, value: undefined, target: ConfigurationTarget.Workspace },
        ]);
    });

    it.each([
        { workspaceValue: 'zsh' },
        { globalValue: 'zsh' },
        { workspaceFolderValue: 'zsh' },
        { globalValue: TMUX_PROFILE_TITLE },
    ])('not wiring + setDefaultProfile=false preserves user scopes %j', async (scopes) => {
        configOverrides.set('remote.SSH.tmux.setDefaultProfile', false);
        inspectOverrides.set(DEFAULT_PROFILE_ID, scopes);
        await writer().reconcile(false);
        expect(updateCalls).toHaveLength(0);
    });

    it('not wiring + nothing of ours to clean → no write', async () => {
        inspectOverrides.set(DEFAULT_PROFILE_ID, { workspaceValue: 'zsh' });
        await writer().reconcile(false);
        expect(updateCalls).toHaveLength(0);
    });

    // Right after the connection comes up VS Code has not read the remote's settings yet:
    // until it has, `inspect()` answers from this machine's cache, which on the first open of
    // a folder is empty. A choice sitting in the repository's own settings.json read as "not
    // set", and the write replaced it.
    describe('never replaces a choice VS Code has not loaded yet', () => {
        const SETTINGS = '/w/.vscode/settings.json';

        it.each([
            ['another profile', '{ "terminal.integrated.defaultProfile.linux": "zsh" }'],
            ['our own earlier write', `{ "terminal.integrated.defaultProfile.linux": "${TMUX_PROFILE_TITLE}" }`],
            ['with comments around it', '{\n  // shell\n  "terminal.integrated.defaultProfile.linux" /* mine */ : "zsh",\n}'],
        ])('leaves the folder\'s settings file alone: %s', async (_label, text) => {
            remoteFiles.set(SETTINGS, text);

            await writer().reconcile(true);

            expect(updateCalls).toHaveLength(0);
        });

        it.each([
            ['no settings file', undefined],
            ['other settings only', '{ "editor.tabSize": 2, "terminal.integrated.defaultProfile.osx": "zsh" }'],
            ['the key only inside another setting', '{ "files.associations": { "terminal.integrated.defaultProfile.linux": "json" }, "x": [{ "terminal.integrated.defaultProfile.linux": 1 }] }'],
            ['the key beside the settings of a folder', '{ "settings": { "terminal.integrated.defaultProfile.linux": "zsh" } }'],
            ['the key only in a comment', '{\n  // "terminal.integrated.defaultProfile.linux": "zsh"\n}'],
        ])('writes when the file does not set it: %s', async (_label, text) => {
            if (text !== undefined) {
                remoteFiles.set(SETTINGS, text);
            }

            await writer().reconcile(true);

            expect(updateCalls).toHaveLength(1);
        });

        it('reads the .code-workspace file when that is where a Workspace write goes', async () => {
            vscodeMock.workspace.workspaceFile = { scheme: 'vscode-remote', authority: 'ssh-remote+box', path: '/w/all.code-workspace' };
            remoteFiles.set('/w/all.code-workspace', '{ "folders": [], "settings": { "terminal.integrated.defaultProfile.linux": "zsh" } }');

            await writer().reconcile(true);

            expect(updateCalls).toHaveLength(0);
        });

        it('sees a choice in the remote\'s own user settings that loaded while it was reading', async () => {
            remoteFsControl.before = async () => {
                inspectOverrides.set(DEFAULT_PROFILE_ID, { globalValue: 'fish' });
            };

            await writer().reconcile(true);

            expect(updateCalls).toHaveLength(0);
        });

        it('writes nothing when it could not look, and says so', async () => {
            remoteFsControl.before = () => Promise.reject(new Error('connection lost'));
            const log = { trace: vi.fn() };

            await writer(log as unknown as Log).reconcile(true);

            expect(updateCalls).toHaveLength(0);
            expect(log.trace.mock.calls.flat().join()).toContain('connection lost');
        });

        it('gives up looking after the deadline (a hung remote must not hold the wiring)', async () => {
            vi.useFakeTimers();
            try {
                remoteFsControl.before = () => new Promise(() => { /* half-dead link */ });
                let settled = false;
                void writer().reconcile(true).then(() => { settled = true; });

                await vi.advanceTimersByTimeAsync(DEFAULT_PROFILE_WRITE_DEADLINE_MS);

                expect(settled).toBe(true);
                expect(updateCalls).toHaveLength(0);
            } finally {
                vi.useRealTimers();
            }
        });

        it('writes nothing for a layer that was dropped while it was looking', async () => {
            await writer().reconcile(true, () => false);

            expect(updateCalls).toHaveLength(0);
        });
    });

    // Off and on again within the seconds a remote write takes: decided side by side, the
    // second one still saw the old value, found nothing to do, and then the removal landed —
    // persistent terminals on, "New Terminal" a plain shell.
    it('decides only once the previous write has landed', async () => {
        inspectOverrides.set(DEFAULT_PROFILE_ID, { workspaceValue: TMUX_PROFILE_TITLE });
        let land!: () => void;
        updateControl.result = () => new Promise<void>(resolve => {
            land = () => {
                inspectOverrides.delete(DEFAULT_PROFILE_ID); // the removal is on disk now
                resolve();
            };
        });
        const profile = writer();
        const off = profile.reconcile(false);
        await vi.waitFor(() => expect(updateCalls).toHaveLength(1));
        const on = profile.reconcile(true);

        updateControl.result = undefined;
        land();
        await Promise.all([off, on]);

        expect(updateCalls.map(({ value }) => value)).toEqual([undefined, TMUX_PROFILE_TITLE]);
    });

    it('off and on before anything was written: writes nothing', async () => {
        inspectOverrides.set(DEFAULT_PROFILE_ID, { workspaceValue: TMUX_PROFILE_TITLE });
        const profile = writer();

        await Promise.all([profile.reconcile(false), profile.reconcile(true)]);

        expect(updateCalls).toEqual([]);
    });

    it('also when the previous write took longer than anybody waits for it', async () => {
        vi.useFakeTimers();
        try {
            inspectOverrides.set(DEFAULT_PROFILE_ID, { workspaceValue: TMUX_PROFILE_TITLE });
            updateControl.result = () => new Promise<void>(resolve => {
                setTimeout(() => {
                    inspectOverrides.delete(DEFAULT_PROFILE_ID);
                    resolve();
                }, 20_000);
            });
            const profile = writer();
            const off = vi.fn();
            void profile.reconcile(false).then(off);
            await vi.advanceTimersByTimeAsync(DEFAULT_PROFILE_WRITE_DEADLINE_MS);
            expect(off).toHaveBeenCalledTimes(1);

            updateControl.result = undefined;
            void profile.reconcile(true);
            await vi.advanceTimersByTimeAsync(20_000);

            expect(updateCalls.map(({ value }) => value)).toEqual([undefined, TMUX_PROFILE_TITLE]);
        } finally {
            vi.useRealTimers();
        }
    });

    // Without it every New Terminal of a first connect stayed a plain shell until a reconnect.
    describe('a remote file system slower than the wait', () => {
        /** Every file operation takes `seconds`; the write itself is immediate. */
        const slow = (seconds: number): void => {
            vi.useFakeTimers();
            remoteFsControl.before = () => new Promise(resolve => { setTimeout(resolve, seconds * 1000); });
        };
        afterEach(() => {
            vi.useRealTimers();
            remoteFsControl.before = undefined;
        });

        it('sets the default when the answer is in, without holding anything up for it', async () => {
            slow(16);
            const settled = vi.fn();
            void new DefaultProfileWriter(noopLog, () => 'linux').reconcile(true).then(settled);

            await vi.advanceTimersByTimeAsync(DEFAULT_PROFILE_WRITE_DEADLINE_MS);
            expect(settled).toHaveBeenCalledTimes(1);
            expect(updateCalls).toEqual([]);

            await vi.advanceTimersByTimeAsync(60_000);
            expect(updateCalls).toEqual([{ id: DEFAULT_PROFILE_ID, value: TMUX_PROFILE_TITLE, target: ConfigurationTarget.Workspace }]);
        });

        it.each<[string, () => boolean, (writer: DefaultProfileWriter) => void]>([
            ['the layer is gone', () => false, () => undefined],
            ['it was switched off meanwhile', () => true, writer => void writer.reconcile(false)],
            ['the user has chosen one meanwhile', () => true, () => { inspectOverrides.set(DEFAULT_PROFILE_ID, { globalValue: 'zsh' }); }],
            ['the folder has one', () => true, () => { remoteFiles.set('/w/.vscode/settings.json', `{ "${DEFAULT_PROFILE_ID}": "zsh" }`); }],
        ])('writes nothing when %s', async (_why, stillWanted, meanwhile) => {
            slow(16);
            const writer = new DefaultProfileWriter(noopLog, () => 'linux');
            void writer.reconcile(true, stillWanted);
            await vi.advanceTimersByTimeAsync(DEFAULT_PROFILE_WRITE_DEADLINE_MS);

            meanwhile(writer);
            await vi.advanceTimersByTimeAsync(120_000);

            expect(updateCalls).toEqual([]);
        });

        it('writes once when a reconnect tries again meanwhile', async () => {
            slow(16);
            const writer = new DefaultProfileWriter(noopLog, () => 'linux');
            void writer.reconcile(true);
            await vi.advanceTimersByTimeAsync(DEFAULT_PROFILE_WRITE_DEADLINE_MS);
            remoteFsControl.before = undefined;

            void writer.retryMissed();
            await vi.advanceTimersByTimeAsync(120_000);

            expect(updateCalls).toHaveLength(1);
        });

        it('an answer that never comes does not keep a reconnect from setting the default', async () => {
            vi.useFakeTimers();
            remoteFsControl.before = () => new Promise(() => { /* half-dead link */ });
            const writer = new DefaultProfileWriter(noopLog, () => 'linux');
            void writer.reconcile(true);
            await vi.advanceTimersByTimeAsync(DEFAULT_PROFILE_WRITE_DEADLINE_MS);
            remoteFsControl.before = undefined;

            void writer.retryMissed();
            await vi.advanceTimersByTimeAsync(120_000);

            expect(updateCalls).toEqual([{ id: DEFAULT_PROFILE_ID, value: TMUX_PROFILE_TITLE, target: ConfigurationTarget.Workspace }]);
        });

        it('a late answer does not call off the retry of a newer attempt that failed', async () => {
            vi.useFakeTimers();
            const answers = [
                () => new Promise<void>(resolve => { setTimeout(resolve, 20_000); }), // the folder,
                () => Promise.resolve(), // its settings; then the newer attempt
                () => Promise.reject(new Error('gone')),
            ];
            remoteFsControl.before = () => answers.shift()?.() ?? Promise.resolve();
            const writer = new DefaultProfileWriter(noopLog, () => 'linux');
            void writer.reconcile(true);
            await vi.advanceTimersByTimeAsync(DEFAULT_PROFILE_WRITE_DEADLINE_MS);
            void writer.reconcile(true);
            await vi.advanceTimersByTimeAsync(10_000); // the first answer is in: outdated
            expect(updateCalls).toEqual([]);

            await writer.retryMissed();

            expect(updateCalls).toHaveLength(1);
        });

        it('an answer that never comes, or fails late, is only a default not set', async () => {
            vi.useFakeTimers();
            remoteFsControl.before = () => new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('gone')), 16_000); });
            void new DefaultProfileWriter(noopLog, () => 'linux').reconcile(true);

            await vi.advanceTimersByTimeAsync(120_000); // no unhandled rejection either

            expect(updateCalls).toEqual([]);
        });
    });

    it('a reconnect sets the default the dropped link prevented, and only then', async () => {
        remoteFsControl.before = () => Promise.reject(new Error('connection lost'));
        const profile = writer();
        await profile.reconcile(true);
        remoteFsControl.before = undefined;

        await profile.retryMissed();
        expect(updateCalls).toHaveLength(1);

        await profile.retryMissed();
        expect(updateCalls).toHaveLength(1);
    });

    it('a failed write does not stop the next one', async () => {
        updateControl.result = () => Promise.reject(new Error('read-only'));
        const profile = writer();
        await profile.reconcile(true);
        updateControl.result = undefined;

        await profile.reconcile(true);

        expect(updateCalls).toHaveLength(2);
    });

    // Bug B: "wired" was logged ~2 s before this write reached the remote settings file, and a
    // terminal opened in between was a plain shell. The wiring now waits for it, so the write
    // must say when it has landed.
    describe('settles when the write has landed (bug B)', () => {
        afterEach(() => {
            updateControl.result = undefined;
            vi.useRealTimers();
        });

        it('resolves only once the Workspace write has landed', async () => {
            let land!: () => void;
            updateControl.result = () => new Promise<void>(resolve => {
                land = resolve;
            });
            let settled = false;
            const done = writer().reconcile(true).then(() => { settled = true; });
            await new Promise(res => setTimeout(res, 0));
            expect(settled).toBe(false);

            land();
            await done;
            expect(settled).toBe(true);
        });

        it('resolves at once when there is nothing to write', async () => {
            inspectOverrides.set(DEFAULT_PROFILE_ID, { workspaceValue: 'zsh' });
            await expect(writer().reconcile(true)).resolves.toBeUndefined();
        });

        it('never rejects when the write fails, and says why in the log', async () => {
            updateControl.result = () => Promise.reject(new Error('no workspace'));
            const log = { trace: vi.fn() } as unknown as Log;
            await expect(writer(log).reconcile(true)).resolves.toBeUndefined();
            expect((log.trace as ReturnType<typeof vi.fn>).mock.calls[0][0]).toContain('no workspace');
        });

        it('stops waiting for a write that never lands (a hung remote must not hold the wiring)', async () => {
            vi.useFakeTimers();
            updateControl.result = () => new Promise<void>(() => { /* never lands */ });
            let settled = false;
            void writer().reconcile(true).then(() => { settled = true; });

            await vi.advanceTimersByTimeAsync(DEFAULT_PROFILE_WRITE_DEADLINE_MS);

            expect(settled).toBe(true);
        });

        // Field replay (plan 101, step 6): over a real-latency link the remote settings write took
        // ~6 s on a folder's first connect; a 5 s cap declared the layer wired before tmux was the
        // default, so the first New Terminal was a plain shell. The cap must cover that with margin.
        it('waits long enough for a real-latency remote write (~6 s measured) to land before wiring', async () => {
            vi.useFakeTimers();
            updateControl.result = () => new Promise<void>((resolve) => setTimeout(resolve, 6000));
            let settled = false;
            void writer().reconcile(true).then(() => { settled = true; });

            await vi.advanceTimersByTimeAsync(5999);
            expect(settled).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            expect(settled).toBe(true);
            expect(DEFAULT_PROFILE_WRITE_DEADLINE_MS).toBeGreaterThanOrEqual(15000);
        });
    });
});
