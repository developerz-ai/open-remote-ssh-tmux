import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addNewHost, openSSHConfigFile } from '../src/commands';
import { configOverrides, executedCommands, SnippetString, Uri, window as mockWindow } from './mocks/vscode';

// "Add New SSH Host..." and "Open SSH Configuration File..." on a machine that never used SSH:
// there is no ~/.ssh yet, and both used to fail with a bare ENOENT.

let home: string;

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'orst-config-'));
    executedCommands.length = 0;
});

afterEach(() => {
    configOverrides.clear();
    mockWindow.activeTextEditor = undefined;
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
});

describe.each([['openSSHConfigFile', openSSHConfigFile], ['addNewHost', addNewHost]])('%s', (_name, command) => {
    it('creates the missing directory and file, then opens the file', async () => {
        const config = path.join(home, '.ssh', 'config');
        configOverrides.set('remote.SSH.configFile', config);

        await command();

        expect(fs.readFileSync(config, 'utf8')).toBe('');
        expect(executedCommands[0].command).toBe('vscode.open');
    });

    // OpenSSH refuses a config that group or others can write to.
    it.skipIf(process.platform === 'win32')('creates them private, whatever the umask', async () => {
        const config = path.join(home, '.ssh', 'config');
        configOverrides.set('remote.SSH.configFile', config);
        const umask = process.umask(0o002);
        try {
            await command();
        } finally {
            process.umask(umask);
        }

        expect(fs.statSync(config).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(config)).mode & 0o777).toBe(0o700);
    });

    it('leaves an existing file as it is', async () => {
        const config = path.join(home, 'config');
        fs.writeFileSync(config, 'Host dev\n');
        configOverrides.set('remote.SSH.configFile', config);

        await command();

        expect(fs.readFileSync(config, 'utf8')).toBe('Host dev\n');
    });
});

describe('addNewHost: the host template', () => {
    function openEditorOn(fsPath: string) {
        const editor = {
            document: { uri: { fsPath }, lineCount: 1, lineAt: () => ({ isEmptyOrWhitespace: true }) },
            edit: vi.fn(async () => true),
            insertSnippet: vi.fn<(snippet: SnippetString) => Promise<boolean>>(async () => true),
        };
        mockWindow.activeTextEditor = editor;
        return editor;
    }

    // Windows: `Uri.fsPath` has a lower-case drive letter, `os.homedir()` an upper-case one.
    // Compared as text the opened config was never recognised and no template appeared.
    it('is inserted when the editor spells the same path its own way', async () => {
        const config = path.join(home, 'config');
        configOverrides.set('remote.SSH.configFile', config);
        const normalised = (fsPath: string): string => fsPath.toLowerCase();
        const file = Uri.file.bind(Uri);
        vi.spyOn(Uri, 'file').mockImplementation(fsPath => file(normalised(fsPath)));
        const editor = openEditorOn(normalised(config));

        await addNewHost();

        expect(editor.insertSnippet).toHaveBeenCalledTimes(1);
        expect(editor.insertSnippet.mock.calls[0][0].value).toContain('Host ${1:dev}');
    });

    it('goes nowhere else when another file has the focus', async () => {
        configOverrides.set('remote.SSH.configFile', path.join(home, 'config'));
        const editor = openEditorOn(path.join(home, 'notes.txt'));

        await addNewHost();

        expect(editor.insertSnippet).not.toHaveBeenCalled();
    });
});
