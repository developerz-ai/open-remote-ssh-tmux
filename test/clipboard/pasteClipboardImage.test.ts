import { existsSync, writeFileSync } from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The whole paste, from the key press to the path at the prompt: a fake local reader, a fake
// remote shell and a fake remote filesystem, and the real orchestration between them.

type Finish = (error: Error | null, stdout?: Buffer) => void;
const world = vi.hoisted(() => ({
    /** What the native readers do; each call finishes through `done`. */
    reader: (_argv: string[], done: (error: Error | null, stdout?: Buffer) => void): void => done(new Error('ENOENT')),
    webview: vi.fn(async (): Promise<Uint8Array | undefined> => undefined),
    text: async (): Promise<string> => '',
    terminal: undefined as { exitStatus?: unknown; sendText: ReturnType<typeof vi.fn> } | undefined,
    writeFile: vi.fn<(uri: { path: string; authority: string; scheme: string }, bytes: Uint8Array) => Promise<void>>(),
    errors: [] as string[],
    progress: [] as string[],
}));

vi.mock('child_process', () => ({
    execFile: (command: string, args: string[], _options: unknown, callback: (error: Error | null, stdout: Buffer) => void) =>
        world.reader([command, ...args], (error, stdout) => callback(error, stdout ?? Buffer.alloc(0))),
}));
vi.mock('../../src/clipboard/clipboardWebview', async importOriginal => ({
    ...await importOriginal<typeof import('../../src/clipboard/clipboardWebview')>(),
    readClipboardImageViaWebview: world.webview,
}));
vi.mock('vscode', () => ({
    ProgressLocation: { Window: 10 },
    Uri: { from: (parts: object) => parts },
    env: { clipboard: { readText: () => world.text() } },
    window: {
        get activeTerminal() { return world.terminal; },
        showErrorMessage: async (message: string) => { world.errors.push(message); },
        withProgress: (options: { title: string }, task: () => Promise<unknown>) => {
            world.progress.push(options.title);
            return task();
        },
    },
    workspace: { fs: { writeFile: world.writeFile } },
}));

import { MKDIR_OK_MARKER } from '../../src/clipboard/clipboardImage';
import { ImageTooLargeError, MAX_IMAGE_BYTES } from '../../src/clipboard/clipboardWebview';
import { pasteClipboardImage, sweepOldImages, UPLOAD_DEADLINE_MS, type PasteImageDeps } from '../../src/clipboard/pasteImage';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ESC = '\x1b';

/** A remote shell with the given home. `commands` records what it was asked to run. */
function remote(home = '/home/alice', mkdir = { stdout: `${MKDIR_OK_MARKER}\n`, stderr: '' }) {
    const commands: string[] = [];
    const log = { info: vi.fn(), trace: vi.fn() };
    const deps: PasteImageDeps = {
        platform: 'linux', authority: 'ssh-remote+dev', log,
        exec: async command => {
            commands.push(command);
            if (command.includes('$HOME')) {
                return { stdout: `Welcome!\n${home}`, stderr: '' };
            }
            return command.includes('mkdir') ? mkdir : { stdout: '', stderr: '' };
        },
    };
    const logged = (): string => log.info.mock.calls.flat().join('\n');
    return { deps, commands, logged };
}

const finds = (bytes: Buffer) => (_argv: string[], done: Finish): void => done(null, bytes);
const pastedText = (): string => world.terminal!.sendText.mock.calls[0][0] as string;

beforeEach(() => {
    world.reader = finds(PNG);
    world.text = async () => '';
    world.terminal = { sendText: vi.fn() };
    world.webview.mockReset().mockResolvedValue(undefined);
    world.writeFile.mockReset().mockResolvedValue(undefined);
    world.errors.length = 0;
    world.progress.length = 0;
});
afterEach(() => vi.useRealTimers());

describe('pasteClipboardImage', () => {
    it('writes the image into the private directory, then pastes its path without submitting it', async () => {
        const { deps, commands } = remote();
        world.writeFile.mockImplementation(async () => { expect(commands.some(command => command.includes('mkdir'))).toBe(true); });

        await expect(pasteClipboardImage(deps)).resolves.toBe(true);

        const [uri, bytes] = world.writeFile.mock.calls[0];
        expect(uri).toMatchObject({ scheme: 'vscode-remote', authority: 'ssh-remote+dev' });
        expect(uri.path).toMatch(/^\/home\/alice\/\.cache\/open-remote-ssh-tmux\/images\/[0-9a-f]{16}\.png$/);
        expect(Buffer.from(bytes)).toEqual(PNG);
        expect(world.terminal!.sendText).toHaveBeenCalledWith(`${ESC}[200~${uri.path}${ESC}[201~`, false);
        expect(world.errors).toEqual([]);
    });

    it('names a JPEG from the editor panel for what it is', async () => {
        world.reader = (_argv, done) => done(new Error('ENOENT'));
        world.webview.mockResolvedValue(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));
        await pasteClipboardImage(remote().deps);
        expect(world.writeFile.mock.calls[0][0].path).toMatch(/\.jpg$/);
    });

    it('pastes a path with a space as one argument', async () => {
        await pasteClipboardImage(remote('/home/John Smith').deps);
        expect(pastedText()).toMatch(new RegExp(`^${ESC}\\[200~'/home/John Smith/[^']+\\.png'${ESC}\\[201~$`));
    });

    it('two pastes at once do not share a file', async () => {
        await Promise.all([pasteClipboardImage(remote().deps), pasteClipboardImage(remote().deps)]);
        const paths = world.writeFile.mock.calls.map(([uri]) => uri.path);
        expect(new Set(paths).size).toBe(2);
        expect(world.terminal!.sendText).toHaveBeenCalledTimes(2);
    });

    // A window can stay connected for weeks; the connect-time sweep alone kept every image
    // pasted meanwhile well past the documented 48 hours.
    it('sweeps old images after a paste', async () => {
        const { deps, commands } = remote();
        await pasteClipboardImage(deps);
        await vi.waitFor(() => expect(commands.at(-1)).toContain('-delete'));
    });

    it('leaves nothing behind locally', async () => {
        let outPath = '';
        world.reader = (argv, done) => {
            outPath = argv[1]; // pngpaste <path>
            writeFileSync(outPath, PNG);
            done(null);
        };
        await pasteClipboardImage({ ...remote().deps, platform: 'darwin' });
        expect(Buffer.from(world.writeFile.mock.calls[0][1])).toEqual(PNG);
        expect(existsSync(outPath)).toBe(false);
    });

    it('treats a reader that reports success but wrote no file as no image', async () => {
        world.reader = (_argv, done) => done(null);
        await expect(pasteClipboardImage({ ...remote().deps, platform: 'darwin' })).resolves.toBe(false);
    });
});

describe('pasteClipboardImage: falls back to a text paste only when there is no image', () => {
    it('with no terminal', async () => {
        world.terminal = undefined;
        const { deps, commands } = remote();
        await expect(pasteClipboardImage(deps)).resolves.toBe(false);
        expect(commands).toEqual([]);
    });

    it('with no image, naming the readers it tried', async () => {
        world.reader = (_argv, done) => done(new Error('ENOENT'));
        const { deps, logged } = remote();
        await expect(pasteClipboardImage(deps)).resolves.toBe(false);
        expect(logged()).toContain('tried: wl-paste, xclip, webview');
        expect(world.errors).toEqual([]);
    });

    it('never opens the panel over text, and survives a text clipboard it cannot read', async () => {
        world.reader = (_argv, done) => done(null, Buffer.alloc(0));
        world.text = async () => 'ls -la';
        await expect(pasteClipboardImage(remote().deps)).resolves.toBe(false);
        expect(world.webview).not.toHaveBeenCalled();
        world.text = async () => { throw new Error('locked'); };
        await expect(pasteClipboardImage(remote().deps)).resolves.toBe(false);
        expect(world.webview).toHaveBeenCalledTimes(1);
    });
});

describe('pasteClipboardImage: an image that cannot be delivered is reported, never replaced by text', () => {
    it.each<[string, () => void]>([
        ['by the reader', () => { world.reader = (_argv, done) => done(Object.assign(new Error('overflow'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })); }],
        ['by the panel', () => {
            world.reader = (_argv, done) => done(new Error('ENOENT'));
            world.webview.mockRejectedValue(new ImageTooLargeError());
        }],
        ['by its size', () => { world.reader = finds(Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)])); }],
    ])('too large, found %s', async (_name, arrange) => {
        arrange();
        const { deps, commands } = remote();
        await expect(pasteClipboardImage(deps)).resolves.toBe(true);
        expect(world.errors[0]).toMatch(/^Clipboard image is too large to upload/);
        expect(commands).toEqual([]);
    });

    it('a directory that could not be created', async () => {
        await expect(pasteClipboardImage(remote('/home/alice', { stdout: '', stderr: 'Read-only file system' }).deps)).resolves.toBe(true);
        expect(world.errors[0]).toContain('Read-only file system');
        expect(world.writeFile).not.toHaveBeenCalled();
    });

    it('a home that is no absolute path', async () => {
        await pasteClipboardImage(remote('C:\\Users\\me').deps);
        expect(world.errors[0]).toContain('could not resolve the remote home directory');
    });

    it('a connection that drops during the upload: gives up at the deadline and pastes nothing', async () => {
        vi.useFakeTimers();
        world.writeFile.mockImplementation(() => new Promise(() => { /* link is dead */ }));
        const result = pasteClipboardImage(remote().deps);
        await vi.advanceTimersByTimeAsync(UPLOAD_DEADLINE_MS + 10_000);
        await expect(result).resolves.toBe(true);
        expect(world.progress).toEqual(['Uploading image…']);
        expect(world.errors[0]).toContain('uploading the image did not finish');
        expect(world.terminal!.sendText).not.toHaveBeenCalled();
    });

    it('a terminal closed meanwhile: pastes nowhere and does not claim it did', async () => {
        world.writeFile.mockImplementation(async () => { world.terminal!.exitStatus = { code: 0 }; });
        const { deps, logged } = remote();
        await expect(pasteClipboardImage(deps)).resolves.toBe(true);
        expect(world.terminal!.sendText).not.toHaveBeenCalled();
        expect(logged()).toContain('the terminal closed');
    });
});

describe('progress', () => {
    // It used to wait out the full 300 ms even when the upload had finished.
    it('a fast paste waits for no timer', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        await expect(pasteClipboardImage(remote().deps)).resolves.toBe(true);
        expect(world.progress).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('a reader that hangs is visible in the status bar', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        world.reader = (_argv, done) => { setTimeout(() => done(new Error('timed out')), 15_000); };
        const result = pasteClipboardImage(remote().deps);
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(result).resolves.toBe(false);
        expect(world.progress).toEqual(['Reading the clipboard…']);
    });
});

describe('sweepOldImages', () => {
    it('sweeps this user\'s own image directory', async () => {
        const { deps, commands } = remote();
        await sweepOldImages(deps);
        expect(commands.at(-1)).toContain('/home/alice/.cache/open-remote-ssh-tmux/images');
        expect(commands.at(-1)).toContain('-mmin +2880');
    });

    it('never throws: a failure is one trace line', async () => {
        const { deps } = remote();
        await expect(sweepOldImages({ ...deps, exec: async () => { throw new Error('closed'); } })).resolves.toBeUndefined();
        expect(deps.log.trace).toHaveBeenCalledWith(expect.stringContaining('closed'));
    });
});
