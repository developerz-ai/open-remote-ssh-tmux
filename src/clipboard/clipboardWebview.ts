import * as vscode from 'vscode';
import { randomBytes } from 'crypto';

// Last-resort local clipboard reader: a webview.
//
// The native readers in `clipboardImage.ts` are the fast, invisible path, but every one of
// them is an optional binary and each covers only part of a platform — `pngpaste` and
// `xclip`/`wl-paste` are separate installs, and Windows needs a PowerShell that can reach
// an STA clipboard. When they all miss there is still one clipboard reader guaranteed to be
// present on the user's machine: the editor itself.
//
// A webview runs in the LOCAL Electron renderer even when the workspace is remote, so
// `navigator.clipboard.read()` there sees the user's real clipboard and hands back image
// blobs directly — no external tool, no X11/Wayland split, no PowerShell edition problem.
// If the renderer refuses the read without a user gesture, the same page falls back to a
// focused paste target and the user presses Ctrl+V once.
//
// Kept in its own module because it is a different mechanism with a different failure mode
// from the pure command builders next door, and because it is the only part of the
// clipboard bridge that touches VS Code UI.

/** How long to wait for the page to answer before giving up, including the time a user
 * needs to press Ctrl+V on the fallback paste target. */
const READ_TIMEOUT_MS = 30_000;

/** Refuse anything absurd rather than streaming it over the SSH channel. A screenshot is
 * a few hundred KB; this is a guard against a clipboard holding something else entirely. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** Thrown by a reader whose image exceeds {@link MAX_IMAGE_BYTES}. Unlike every other reader
 * failure it is not "no image": the image exists, so the fallback chain stops and the user is
 * told why nothing was pasted. */
export class ImageTooLargeError extends Error {
    constructor(readonly bytes?: number) {
        super(bytes === undefined
            ? `clipboard image exceeds ${MAX_IMAGE_BYTES} bytes`
            : `clipboard image is ${bytes} bytes, over the ${MAX_IMAGE_BYTES} byte limit`);
        this.name = 'ImageTooLargeError';
    }
}

/** The panel on screen, if any. A second paste while it waits would open another one, and the
 * two would take the focus from each other, without which neither can read the clipboard. */
let openPanel: vscode.WebviewPanel | undefined;

/** The narrow logger slice this module uses. */
interface WebviewLog {
    trace(message: string): void;
}

/**
 * Read an image from the local clipboard through a webview. Resolves `undefined` when the
 * clipboard holds no image, the user dismissed the panel, or the read timed out — all of
 * which are "no image", never an error the caller has to handle. Rejects only with an
 * {@link ImageTooLargeError}.
 *
 * The panel takes focus: `navigator.clipboard.read()` rejects on an unfocused document, and
 * the manual paste fallback obviously needs the keystroke. Focus is handed back to
 * `restoreFocus` afterwards so the user is left where they started.
 */
export function readClipboardImageViaWebview(log: WebviewLog, restoreFocus?: vscode.Terminal): Promise<Uint8Array | undefined> {
    if (openPanel) {
        log.trace('clipboard webview: already waiting for an image');
        openPanel.reveal();
        return Promise.resolve(undefined);
    }
    return new Promise<Uint8Array | undefined>((resolve, reject) => {
        const panel = vscode.window.createWebviewPanel(
            'openremotessh.clipboardImage',
            'Paste image',
            { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
            // No local resources are referenced, so nothing needs to be reachable — the
            // narrowest root list the API accepts.
            { enableScripts: true, retainContextWhenHidden: false, localResourceRoots: [] },
        );

        openPanel = panel;

        let settled = false;
        const finish = (outcome: Uint8Array | ImageTooLargeError | undefined, why: string): void => {
            if (settled) {
                return;
            }
            settled = true;
            openPanel = undefined;
            clearTimeout(timer);
            log.trace(`clipboard webview: ${why}`);
            panel.dispose();
            // Put the caret back in the terminal the paste was aimed at, so the fallback
            // path does not leave the user in a disposed editor group.
            restoreFocus?.show(false);
            if (outcome instanceof ImageTooLargeError) {
                reject(outcome);
            } else {
                resolve(outcome);
            }
        };

        const timer = setTimeout(() => finish(undefined, 'timed out waiting for the clipboard'), READ_TIMEOUT_MS);

        panel.onDidDispose(() => finish(undefined, 'dismissed'));

        panel.webview.onDidReceiveMessage((message: { type?: unknown; base64?: unknown } | undefined) => {
            if (message?.type === 'too-large') {
                finish(new ImageTooLargeError(), 'the image is too large');
                return;
            }
            if (message?.type !== 'image' || typeof message.base64 !== 'string') {
                finish(undefined, `no image (${String(message?.type)})`);
                return;
            }
            const bytes = Buffer.from(message.base64, 'base64');
            if (bytes.byteLength > MAX_IMAGE_BYTES) {
                finish(new ImageTooLargeError(bytes.byteLength), 'the image is too large');
                return;
            }
            finish(new Uint8Array(bytes), `read ${bytes.byteLength} bytes`);
        });

        panel.webview.html = buildWebviewHtml(newNonce());
    });
}

/** A fresh CSP nonce: 128 random bits, base64 (a valid CSP nonce source). One per page,
 * so nothing can predict the value a script would need to carry to be allowed to run. */
export function newNonce(): string {
    return randomBytes(16).toString('base64');
}

/**
 * The page runs locally in the editor's renderer. It reports exactly one message and then
 * waits to be disposed; the extension side owns every timeout and every decision.
 *
 * Scripts are enabled and the page holds the user's clipboard, so it carries a Content
 * Security Policy: deny everything, then allow only the one script and the one stylesheet
 * tagged with `nonce`. The page loads nothing (no images, fonts, frames or network), so no
 * other source is listed. Styles live in a `<style>` block rather than `style="…"`
 * attributes because a nonce cannot cover an attribute — that would need `'unsafe-inline'`.
 */
export function buildWebviewHtml(nonce: string): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Paste image</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'">
<style nonce="${nonce}">
  body { display:flex; align-items:center; justify-content:center; height:100vh; margin:0;
         font-family:var(--vscode-font-family); color:var(--vscode-foreground); }
  #zone { padding:32px 48px; border-radius:12px; text-align:center;
          border:2px dashed var(--vscode-focusBorder); outline:none; }
</style>
</head>
<body>
  <div id="zone" tabindex="0" role="group" aria-labelledby="msg">
    <div id="msg" role="status">Reading clipboard…</div>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const zone = document.getElementById('zone');
  const msg = document.getElementById('msg');
  let done = false;

  function send(type, base64) {
    if (done) { return; }
    done = true;
    vscode.postMessage({ type: type, base64: base64 });
  }

  // An image often comes with an SVG twin nothing on the other end reads; PNG is the safe one.
  function imageType(types) {
    const images = Array.from(types).filter(type => type.startsWith('image/') && type !== 'image/svg+xml');
    return images.includes('image/png') ? 'image/png' : images[0];
  }

  function sendBlob(blob) {
    if (blob.size > ${MAX_IMAGE_BYTES}) {
      send('too-large');
      return;
    }
    const reader = new FileReader();
    // readAsDataURL gives "data:<mime>;base64,<payload>" — take everything after the comma.
    reader.onload = () => send('image', String(reader.result).split(',')[1]);
    reader.onerror = () => send('none');
    reader.readAsDataURL(blob);
  }

  async function auto() {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = imageType(item.types);
        if (type) {
          msg.textContent = 'Got it';
          sendBlob(await item.getType(type));
          return;
        }
      }
      send('none');
    } catch (err) {
      // Read blocked without a user gesture (the usual reason) — ask for the gesture.
      manual();
    }
  }

  function manual() {
    msg.innerHTML = 'Press <b>Ctrl+V</b> (<b>Cmd+V</b> on macOS) to paste your image, or <b>Esc</b> to cancel';
    zone.focus();
    document.addEventListener('paste', e => {
      const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
      const wanted = imageType(items.map(item => item.type));
      for (const item of items) {
        if (wanted && item.type === wanted) {
          e.preventDefault();
          // getAsFile() is specified to return null when the item is not a file, and it
          // does so in practice for some synthetic clipboard payloads. Passing that null on
          // made readAsDataURL(null) throw inside this listener, so no message was ever
          // posted and the panel sat on "Got it" for the full read timeout before the
          // extension gave up — a 30-second freeze for what is simply "no image here".
          // (No backticks in this comment: it lives inside a template literal.)
          const file = item.getAsFile();
          if (!file) {
            send('none');
            return;
          }
          msg.textContent = 'Got it';
          sendBlob(file);
          return;
        }
      }
      send('none');
    });
  }

  document.addEventListener('keydown', e => { if (e.key === 'Escape') { send('none'); } });
  auto();
</script>
</body>
</html>`;
}
