import { createContext, runInContext } from 'vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The panels opened, with what the extension did to them and the page's side of the channel. */
interface FakePanel {
    disposed: boolean;
    revealed: number;
    html: string;
    post(message: unknown): void;
    /** The user closes the tab. */
    close(): void;
}
const panels = vi.hoisted(() => [] as FakePanel[]);
vi.mock('vscode', () => ({
    ViewColumn: { Active: -1 },
    window: {
        createWebviewPanel: () => {
            let onMessage: (message: unknown) => void = () => undefined;
            let onDispose: () => void = () => undefined;
            const state: FakePanel = {
                disposed: false, revealed: 0, html: '',
                post: message => onMessage(message),
                close: () => panel.dispose(),
            };
            const panel = {
                webview: {
                    set html(value: string) { state.html = value; },
                    onDidReceiveMessage: (listener: typeof onMessage) => { onMessage = listener; },
                },
                onDidDispose: (listener: typeof onDispose) => { onDispose = listener; },
                reveal: () => { state.revealed++; },
                dispose: () => {
                    if (!state.disposed) {
                        state.disposed = true;
                        onDispose();
                    }
                },
            };
            panels.push(state);
            return panel;
        },
    },
}));

import type { Terminal } from 'vscode';
import { buildWebviewHtml, ImageTooLargeError, MAX_IMAGE_BYTES, newNonce, readClipboardImageViaWebview } from '../../src/clipboard/clipboardWebview';

// The webview reads the user's clipboard with scripts enabled. Without a Content Security
// Policy the page may load or run anything that ever reaches its DOM; with one it can run
// exactly the script this extension wrote and reach nothing on the network.

/** The CSP the page declares, as written in its meta tag. */
const csp = (html: string): string => {
    const match = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html);
    if (!match) {
        throw new Error('no CSP meta tag');
    }
    return match[1];
};

describe('buildWebviewHtml: a CSP that allows only our own nonce-tagged script and style', () => {
    const html = buildWebviewHtml('abc123');

    it('denies everything by default', () => {
        expect(csp(html)).toContain('default-src \'none\'');
    });

    it('allows scripts only by nonce, and tags the page script with it', () => {
        expect(csp(html)).toContain('script-src \'nonce-abc123\'');
        expect(html).toContain('<script nonce="abc123">');
        expect(html.match(/<script/g)).toHaveLength(1);
    });

    it('allows styles only by nonce, so no inline style attributes are left behind', () => {
        expect(csp(html)).toContain('style-src \'nonce-abc123\'');
        expect(html).toContain('<style nonce="abc123">');
        expect(html).not.toMatch(/\sstyle="/);
    });

    it('never falls back to unsafe-inline or unsafe-eval', () => {
        expect(csp(html)).not.toContain('unsafe-');
    });

    it('declares the CSP before the script that it governs', () => {
        expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<script'));
    });
});

describe('newNonce: unguessable per page', () => {
    it('is fresh each call and safe inside a CSP source expression', () => {
        const a = newNonce();
        expect(a).not.toBe(newNonce());
        expect(a).toMatch(/^[A-Za-z0-9+/]{22,}={0,2}$/);
    });
});

describe('readClipboardImageViaWebview', () => {
    const log = { trace: vi.fn() };
    const show = vi.fn();
    const terminal = { show } as unknown as Terminal;
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

    beforeEach(() => {
        vi.useFakeTimers();
        panels.length = 0;
        show.mockClear();
    });
    afterEach(() => {
        panels.forEach(panel => panel.close()); // a waiting panel is module state
        vi.useRealTimers();
    });

    it('returns the image, closes the panel and hands the focus back to the terminal', async () => {
        const result = readClipboardImageViaWebview(log, terminal);
        panels[0].post({ type: 'image', base64: PNG.toString('base64') });
        await expect(result).resolves.toEqual(new Uint8Array(PNG));
        expect(panels[0].disposed).toBe(true);
        expect(show).toHaveBeenCalledWith(false);
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each<[string, unknown]>([
        ['no image', { type: 'none' }],
        ['a message without a payload', { type: 'image' }],
        ['a payload that is not text', { type: 'image', base64: 42 }],
        ['no message at all', undefined],
        ['null', null],
    ])('reads %s as "no image"', async (_name, message) => {
        const result = readClipboardImageViaWebview(log);
        panels[0].post(message);
        await expect(result).resolves.toBeUndefined();
        expect(panels[0].disposed).toBe(true);
    });

    it('resolves with nothing when the user closes the panel, once', async () => {
        const result = readClipboardImageViaWebview(log, terminal);
        panels[0].close();
        panels[0].post({ type: 'image', base64: PNG.toString('base64') }); // too late
        await expect(result).resolves.toBeUndefined();
        expect(show).toHaveBeenCalledTimes(1);
    });

    it('gives up after 30 s', async () => {
        const result = readClipboardImageViaWebview(log);
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(result).resolves.toBeUndefined();
        expect(panels[0].disposed).toBe(true);
    });

    // It read as "no image", so an oversized image vanished without a word here while the
    // native readers told the user why.
    it('reports an image over the limit instead of calling it no image', async () => {
        const told = readClipboardImageViaWebview(log);
        panels[0].post({ type: 'too-large' });
        await expect(told).rejects.toBeInstanceOf(ImageTooLargeError);

        const sent = readClipboardImageViaWebview(log);
        panels[1].post({ type: 'image', base64: Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64') });
        await expect(sent).rejects.toBeInstanceOf(ImageTooLargeError);
    });

    // Two panels take the focus from each other, and neither can read without it.
    it('shows the waiting panel again instead of opening a second one', async () => {
        const first = readClipboardImageViaWebview(log);
        await expect(readClipboardImageViaWebview(log)).resolves.toBeUndefined();
        expect(panels).toHaveLength(1);
        expect(panels[0].revealed).toBe(1);

        panels[0].post({ type: 'none' });
        await first;
        void readClipboardImageViaWebview(log);
        expect(panels).toHaveLength(2);
    });
});

describe('the page itself', () => {
    interface FakeBlob { readonly type: string; readonly size: number }
    type Paste = (event: unknown) => void;
    const blob = (type: string, size = 4): FakeBlob => ({ type, size });

    /** Run the page's script against a fake DOM. `read` is `navigator.clipboard.read`. */
    async function runPage(read: () => Promise<unknown[]>) {
        const posted: { type: string; base64?: string }[] = [];
        const listeners = new Map<string, Paste>();
        const message = { textContent: '', innerHTML: '' };
        const zone = { focus: vi.fn() };
        const script = /<script[^>]*>([\s\S]*)<\/script>/.exec(buildWebviewHtml('n'))![1];
        runInContext(script, createContext({
            acquireVsCodeApi: () => ({ postMessage: (sent: { type: string; base64?: string }) => posted.push(sent) }),
            document: {
                getElementById: (id: string) => (id === 'msg' ? message : zone),
                addEventListener: (type: string, listener: Paste) => listeners.set(type, listener),
            },
            navigator: { clipboard: { read } },
            FileReader: class {
                result = '';
                onload = (): void => undefined;
                readAsDataURL(from: FakeBlob): void {
                    this.result = `data:${from.type};base64,${from.type}`;
                    this.onload();
                }
            },
        }));
        await new Promise(resolve => setTimeout(resolve, 0));
        return { posted, message, zone, fire: (type: string, event: unknown) => listeners.get(type)?.(event) };
    }
    const clipboardItem = (...types: string[]) => ({ types, getType: async (type: string) => blob(type) });
    const pasted = (...items: { type: string; getAsFile(): FakeBlob | null }[]) => ({ clipboardData: { items }, preventDefault: () => undefined });

    it('sends the image, preferring PNG over what comes with it', async () => {
        const { posted } = await runPage(async () => [clipboardItem('text/html', 'image/svg+xml', 'image/jpeg', 'image/png')]);
        expect(posted).toEqual([{ type: 'image', base64: 'image/png' }]);
    });

    it('sends "none" for a clipboard without a usable image', async () => {
        expect((await runPage(async () => [clipboardItem('text/plain', 'image/svg+xml')])).posted).toMatchObject([{ type: 'none' }]);
        expect((await runPage(async () => [])).posted).toMatchObject([{ type: 'none' }]);
    });

    it('does not send an image over the limit', async () => {
        const item = { types: ['image/png'], getType: async () => blob('image/png', MAX_IMAGE_BYTES + 1) };
        expect((await runPage(async () => [item])).posted).toMatchObject([{ type: 'too-large' }]);
    });

    it('asks for a key press when the read is blocked, then takes the pasted file once', async () => {
        const { posted, message, zone, fire } = await runPage(() => Promise.reject(new Error('NotAllowedError')));
        expect(message.innerHTML).toContain('Ctrl+V');
        expect(zone.focus).toHaveBeenCalled();
        expect(posted).toEqual([]);
        const paste = pasted({ type: 'text/plain', getAsFile: () => null }, { type: 'image/jpeg', getAsFile: () => blob('image/jpeg') });
        fire('paste', paste);
        fire('paste', paste);
        expect(posted).toEqual([{ type: 'image', base64: 'image/jpeg' }]);
    });

    // Several copied files arrive as several items; the first one may be a format nothing reads.
    it('takes the first file it can use, whatever comes before it', async () => {
        const { posted, fire } = await runPage(() => Promise.reject(new Error('NotAllowedError')));
        fire('paste', pasted(
            { type: 'image/bmp', getAsFile: () => blob('image/bmp') },
            { type: 'image/jpeg', getAsFile: () => blob('image/jpeg') },
        ));
        expect(posted).toEqual([{ type: 'image', base64: 'image/jpeg' }]);
    });

    it('answers at once when the pasted item is no file, or there is nothing pasted', async () => {
        const blocked = (): Promise<never> => Promise.reject(new Error('NotAllowedError'));
        const noFile = await runPage(blocked);
        noFile.fire('paste', pasted({ type: 'image/png', getAsFile: () => null }));
        expect(noFile.posted).toMatchObject([{ type: 'none' }]);
        const empty = await runPage(blocked);
        empty.fire('paste', {});
        expect(empty.posted).toMatchObject([{ type: 'none' }]);
    });

    it('cancels on Escape', async () => {
        const { posted, fire } = await runPage(() => Promise.reject(new Error('NotAllowedError')));
        fire('keydown', { key: 'a' });
        fire('keydown', { key: 'Escape' });
        expect(posted).toMatchObject([{ type: 'none' }]);
    });

    it('tells a screen reader what it is and what it waits for', () => {
        const html = buildWebviewHtml('n');
        expect(html).toContain('<html lang="en">');
        expect(html).toMatch(/id="msg" role="status"/);
    });
});
