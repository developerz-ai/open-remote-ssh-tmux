// Pure builders for the clipboard→remote image bridge.
//
// The workflow this exists for: you are developing against a remote server, you see a
// visual bug in a webapp on your LOCAL screen, and you want to hand that screenshot to a
// tool running on the REMOTE (Claude Code, in one of this fork's tmux terminals). The
// clipboard lives on your machine; the tool lives on the server; nothing bridges them.
// So: read the image locally, write it to the remote filesystem, and paste the path.
//
// Why this can't use the VS Code clipboard API: `vscode.env.clipboard` is text-only
// (`Clipboard.readText`/`writeText`) — there is no image read. Binary clipboard
// data exists only via `DataTransfer` for *editor* drop/paste providers, not terminals.
// The extension is `extensionKind: ["ui"]` though, so it runs as a Node process on the
// user's machine and can shell out to the platform's native clipboard tool. That is the
// only reason this is possible at all, and it is why these commands MUST run locally:
// run them on the remote and they read the server's (empty) clipboard.
//
// Deliberately independent of `src/tmux/*` — no imports either way. This is a clipboard
// concern, not a terminal-lifetime one, and keeping it separable means it can be lifted
// into its own extension without untangling anything.
//
// This module is the ONLY place the clipboard bridge's own command lines are built, so
// quoting and path construction are auditable in one file (tmux's are built separately
// in `src/tmux/*`).

import { escapePowerShellArg, escapeShellArg, loginShellCommand } from '../common/shellQuote';

/** Directory, relative to the remote user's `$HOME`, under which every uploaded image
 * lives. `.cache` is the XDG-conventional home for regenerable data, so nothing here is
 * worth backing up or syncing — see {@link remoteImageDir} for why this is no longer
 * anywhere near `/tmp`. */
const REMOTE_DIR_NAME = '.cache/open-remote-ssh-tmux';

/** Accepted shape for an image id: no separators, no whitespace, no dots. Anything outside
 * this cannot traverse a path or break out of a quoted shell word. */
const SAFE_TOKEN = /^[A-Za-z0-9_-]+$/;

/** One way to get the clipboard's image off this machine. `output` says where the bytes
 * land: `file` means the tool wrote `outPath`, `stdout` means the caller reads them from
 * the process's standard output (xclip and wl-paste cannot write a file). */
export interface CaptureCandidate {
    readonly argv: string[];
    readonly output: 'file' | 'stdout';
    /** Name for the "tried: …" log line. Defaults to `argv[0]`, which is enough until two
     * candidates share a binary — the two Windows readers are both `powershell.exe`, and
     * "powershell.exe, powershell.exe" cannot tell you which clipboard API declined. */
    readonly label?: string;
}

/**
 * Ordered ways to read the LOCAL clipboard's image, best first — empty when the platform
 * has no known reader. The caller tries each in turn and, if they all miss, falls through
 * to the webview bridge (`clipboardWebview.ts`), which needs no external binary at all.
 *
 * A list rather than a single command because no one tool covers a platform: Linux splits
 * X11 and Wayland, and every binary here is optional (`pngpaste`, `xclip` and `wl-paste`
 * are all separate installs). A non-zero exit therefore means "no image OR no such tool",
 * and both simply advance to the next candidate.
 *
 * @param platform `process.platform` of the machine the extension runs on.
 * @param outPath local file a `file`-output tool should write the PNG to.
 */
export function buildLocalCaptureCandidates(platform: string, outPath: string): CaptureCandidate[] {
    switch (platform) {
        case 'win32':
            // Two readers, because Windows has no single dependable one.
            //
            // Not `Get-Clipboard -Format Image` (what shipped first, and did not work): it
            // exists only in Windows PowerShell 5.x — dropped from PowerShell 7 — and returns
            // $null for clipboard contents delivered as a DIB, which is exactly what
            // Win+Shift+S and most screenshot tools put there.
            //
            // WPF's `[Windows.Clipboard]::GetImage()` leads: it is the combination the
            // long-standing implementations settled on (vscode-paste-image's `pc.ps1`, itself
            // derived from img-clipboard-dump). WinForms follows as a second opinion — the two
            // negotiate clipboard formats differently, and a DIB one declines the other has
            // been observed to accept. Both need `-STA`: the clipboard is an STA-only OLE API
            // and silently yields nothing from an MTA host.
            //
            // Both go through `-EncodedCommand` rather than inline `-Command` text, which is
            // the fix for the reported "nothing happens" on Windows. The scripts contain
            // `$variables`, single quotes, semicolons and a Windows path, and every one of
            // those has to survive argument processing plus a CreateProcess command-line
            // round trip. `$` in particular does not reliably survive — a spawning runtime
            // stripping it outright is a documented failure (opencode #17616), and it turns
            // `$img` into the bare word `img` for reasons no log can explain. Base64 of
            // UTF-16LE is one opaque token with nothing left to interpret.
            return [
                {
                    output: 'file',
                    label: 'powershell (WPF clipboard)',
                    argv: [...POWERSHELL_FLAGS, encodePowerShellCommand(
                        // `Stop` makes a failed method call terminating: by default it is not, the
                        // script runs on to `exit 0`, and a truncated PNG reads as a good image.
                        // The catch turns it into the non-zero exit the caller reads as "no
                        // image"; the finally releases the file handle either way.
                        PS_STOP_ON_ERROR
                        + 'Add-Type -Assembly PresentationCore; '
                        + '$img = [Windows.Clipboard]::GetImage(); '
                        + 'if ($img -eq $null) { exit 1 }; '
                        + '$stream = $null; '
                        + 'try { '
                        + `$stream = [IO.File]::Open(${escapePowerShellArg(outPath)}, 'Create'); `
                        // Print Screen and many capture tools leave the alpha bytes of a 32-bit
                        // bitmap at zero, and WPF then saves a fully transparent PNG. Real
                        // transparency goes too: only a look at every pixel tells the two apart.
                        + '$opaque = New-Object Windows.Media.Imaging.FormatConvertedBitmap($img, [Windows.Media.PixelFormats]::Rgb24, $null, 0); '
                        + '$encoder = New-Object Windows.Media.Imaging.PngBitmapEncoder; '
                        + '$encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($opaque)) | Out-Null; '
                        + '$encoder.Save($stream) | Out-Null '
                        + '} catch { exit 1 } finally { if ($stream) { $stream.Dispose() } }; '
                        + 'exit 0'
                    )],
                },
                {
                    output: 'file',
                    label: 'powershell (WinForms clipboard)',
                    argv: [...POWERSHELL_FLAGS, encodePowerShellCommand(
                        PS_STOP_ON_ERROR
                        + 'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; '
                        + '$img = [System.Windows.Forms.Clipboard]::GetImage(); '
                        + 'if ($img -eq $null) { exit 1 }; '
                        // The PNG encoder is named explicitly — the default `Save(path)`
                        // overload picks a format from nothing and can emit a non-PNG payload
                        // under a .png name, which anything sniffing by extension mis-reads.
                        + 'try { '
                        + `$img.Save(${escapePowerShellArg(outPath)}, [System.Drawing.Imaging.ImageFormat]::Png) `
                        + '} catch { exit 1 } finally { $img.Dispose() }; exit 0'
                    )],
                },
            ];
        case 'darwin':
            // pngpaste is not shipped with macOS (`brew install pngpaste`); a missing binary
            // exits non-zero exactly like an imageless clipboard, so it just falls through —
            // to AppleScript, which ships with the OS and is what Claude Code's own paste
            // relies on. Without that fallback a stock Mac has no native reader at all and
            // gets pushed to the visible webview panel for something the OS can do itself.
            return [
                { output: 'file', argv: ['pngpaste', outPath] },
                { output: 'file', argv: ['osascript', '-e', appleScriptClipboardToPng(outPath)] },
            ];
        case 'linux':
            // Wayland first. It is the default session on current GNOME and KDE, xclip cannot
            // speak to it at all, and a Wayland desktop running XWayland still answers an
            // xclip query — with an empty X11 clipboard. Asking wl-paste first avoids that
            // false negative; on X11 wl-paste is absent or errors and xclip takes over.
            // `--no-newline` matters because the bytes are binary: wl-paste otherwise appends
            // a newline that corrupts the PNG.
            return [
                { output: 'stdout', argv: ['wl-paste', '--no-newline', '--type', 'image/png'] },
                { output: 'stdout', argv: ['xclip', '-selection', 'clipboard', '-t', 'image/png', '-o'] },
            ];
        default:
            return [];
    }
}

/** Flags shared by both Windows readers. `-STA` is load-bearing (the clipboard is an STA-only
 * OLE API); `-NoProfile` keeps a user's profile from printing into our output or slowing the
 * spawn; `-NonInteractive` guarantees it can never sit waiting on a prompt. */
const POWERSHELL_FLAGS = ['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand'];

/** Prefix of every Windows reader script; see the WPF candidate for why. */
const PS_STOP_ON_ERROR = '$ErrorActionPreference = \'Stop\'; ';

/** Encode a script for `powershell.exe -EncodedCommand`: base64 of UTF-16LE, which is the
 * one form PowerShell accepts. See the win32 branch above for why the scripts are passed
 * this way instead of as inline `-Command` text. */
function encodePowerShellCommand(script: string): string {
    return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * AppleScript that writes the clipboard's PNG to `outPath`, or fails if there isn't one.
 *
 * `set eof` truncates before writing: the candidate that ran before this one may have left a
 * partial file behind, and AppleScript's `write` appends from the current mark rather than
 * replacing the contents — which would produce a corrupt PNG with a valid-looking size.
 *
 * The `on error` arm closes the handle and re-raises. `the clipboard as «class PNGf»` throws
 * when the clipboard holds no image, which is an ordinary outcome here, but the file is
 * already open by then and leaving it open would leak the handle for the life of the process.
 * Re-raising keeps the non-zero exit the caller reads as "this reader found nothing".
 */
function appleScriptClipboardToPng(outPath: string): string {
    const target = asQuote(outPath);
    return [
        `set outFile to open for access (POSIX file "${target}") with write permission`,
        'try',
        '    set eof outFile to 0',
        '    write (the clipboard as «class PNGf») to outFile',
        '    close access outFile',
        'on error errMsg',
        '    close access outFile',
        '    error errMsg',
        'end try',
    ].join('\n');
}

/** Escape a value for an AppleScript double-quoted string: backslash first, then quote. */
function asQuote(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Directory holding this remote user's uploaded images, under their own `$HOME`.
 *
 * This lived in `/tmp/open-remote-ssh-tmux-<uid>/images` for two releases, with the uid
 * documented as the thing that stopped another account on the box pre-creating the
 * directory or planting a symlink. It did not, and the comment asserting it was the bug:
 * a uid is public (`/etc/passwd`, `ps`), so the full path is guessable *before* the victim
 * ever pastes, and `/tmp`'s sticky bit prevents deletion, not creation. Two attacks worked:
 *
 *   * pre-create it world-readable. `mkdir -p -m 700` applies its mode ONLY to directories
 *     it actually creates — against an existing one it is a silent no-op, no error and no
 *     chmod — so every screenshot then landed in an attacker-readable directory. Screenshots
 *     are exactly the payload that carries session cookies, tokens and customer data;
 *   * plant `/tmp/open-remote-ssh-tmux-<uid>` as a symlink to a directory of the victim's.
 *     `mkdir -p` follows symlinks for intermediate components, so the images were written
 *     inside the victim's own tree and the 48h `find … -delete` sweep then ran there too —
 *     attacker-directed deletion of the victim's `*.png` files.
 *
 * `$HOME` is not world-writable, which removes the ground both attacks stood on, and with
 * it the reason to put a uid in the path at all. `.cache` is the conventional home for
 * regenerable data (XDG), so nothing here is worth backing up or syncing.
 *
 * @param remoteHome the remote user's `$HOME`, resolved on the remote (see `pasteImage.ts`).
 * @throws if `remoteHome` is not a plain absolute POSIX path. A relative path would resolve
 *   against an unknown cwd, and `..` or a NUL/newline has no business in a path that becomes
 *   both a shell word and a `vscode-remote` URI.
 */
export function remoteImageDir(remoteHome: string): string {
    if (!isAbsolutePosixPath(remoteHome)) {
        throw new Error(`unsafe remote home for image directory: ${JSON.stringify(remoteHome)}`);
    }
    // Root's home is `/`, and a trailing slash is legal in `$HOME` generally — strip it so
    // the join never produces a `//` that would read oddly in logs and URIs alike.
    const home = remoteHome.replace(/\/+$/, '');
    return `${home}/${REMOTE_DIR_NAME}/images`;
}

/** The formats an image is uploaded in, by file extension. */
export type ImageExtension = 'png' | 'jpg' | 'gif' | 'webp';
const IMAGE_EXTENSIONS: readonly ImageExtension[] = ['png', 'jpg', 'gif', 'webp'];

/**
 * The extension that names what `bytes` hold, or `undefined` for anything that is not an image
 * the tools on the other end can read. The native readers ask for PNG, but the webview hands
 * over a copied file as it is, and a JPEG named `.png` is refused by whatever trusts the name.
 */
export function imageExtension(bytes: Uint8Array): ImageExtension | undefined {
    const head = Buffer.from(bytes.subarray(0, 12)).toString('latin1');
    if (head.startsWith('\x89PNG')) {
        return 'png';
    }
    if (head.startsWith('\xff\xd8\xff')) {
        return 'jpg';
    }
    if (head.startsWith('GIF8')) {
        return 'gif';
    }
    return head.startsWith('RIFF') && head.endsWith('WEBP') ? 'webp' : undefined;
}

/**
 * Full remote path for one image. `imageId` is injected (not generated here) so naming stays
 * deterministic under test; it is validated so no traversal or shell metacharacter can reach
 * a command line or a URI.
 */
export function remoteImagePath(remoteHome: string, imageId: string, extension: ImageExtension): string {
    if (!SAFE_TOKEN.test(imageId)) {
        throw new Error(`unsafe image id: ${JSON.stringify(imageId)}`);
    }
    return `${remoteImageDir(remoteHome)}/${imageId}.${extension}`;
}

/** Printed by {@link buildRemoteMkdirCommand} on success, and required by the caller. See
 * there for why an explicit marker is the only reliable signal available. */
export const MKDIR_OK_MARKER = 'orst-mkdir-ok';

/**
 * Create the image directory private *before* the first byte lands, and prove it.
 *
 * `vscode.workspace.fs.writeFile` cannot set a mode, so if the directory were created
 * world-readable the image would be exposed for the window between write and any later
 * `chmod`. `mkdir -p -m 700` closes that window — but only for a directory it actually
 * creates; an existing one silently keeps whatever mode it had, so the mode is asserted
 * with an explicit `chmod` rather than assumed.
 *
 * The marker exists because `SSHConnection#exec` surfaces no exit code — it resolves on
 * channel close whatever the command did. Without it, a `mkdir` that failed (read-only
 * home, a plain file already at that path, no `mkdir` at all on a Windows remote) was
 * indistinguishable from success, and the upload walked straight into `writeFile` leaving
 * the user a generic "could not paste" with nothing in the log to explain it. `&&` chaining
 * means the marker cannot appear unless every step succeeded.
 */
export function buildRemoteMkdirCommand(dir: string): string {
    const path = escapeShellArg(dir);
    return loginShellCommand(`mkdir -p -m 700 ${path} && chmod 700 ${path} && echo ${MKDIR_OK_MARKER}`);
}

/**
 * Print the remote user's `$HOME`. `printf` rather than `echo` because `echo` mangles a home
 * path containing a backslash on some shells; expanded by sh ({@link loginShellCommand}), so a
 * login shell with its own variable syntax (nushell's `$env.HOME`) cannot misread it.
 */
export function buildRemoteHomeCommand(): string {
    return loginShellCommand('printf %s "$HOME"');
}

function hasControlChar(value: string): boolean {
    return [...value].some(ch => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
}

/** A plain absolute POSIX path: rooted, no `..` segment, and free of the characters that
 * have no meaning in a path but plenty in a shell command or a URI. */
function isAbsolutePosixPath(value: string): boolean {
    // Any control character (NUL, newline, ESC, DEL, tab…): the path becomes a shell word, a
    // URI and bracketed-paste payload, where ESC `[201~` would end the paste early. Spaces
    // stay legal — they are an ordinary part of a home directory name.
    if (!value.startsWith('/') || hasControlChar(value)) {
        return false;
    }
    return !value.split('/').includes('..');
}

/**
 * The age-based sweep, same shape as the tmux session reaper: a connect-time housekeeping
 * pass, conservative by construction. `-maxdepth 1` keeps it inside our own directory,
 * `-type f` plus the image names keeps it to files we created, and stderr is discarded because
 * "no such directory" is the normal state on a remote nothing has been pasted to yet. That
 * redirect is one reason for {@link loginShellCommand}: csh reads it as the argument `2` plus a
 * redirect of stdout.
 *
 * @param maxAgeHours delete regular images last modified longer ago than this.
 */
export function buildCleanupCommand(dir: string, maxAgeHours: number): string {
    const minutes = Math.round(maxAgeHours * 60);
    const names = IMAGE_EXTENSIONS.map(extension => `-name '*.${extension}'`).join(' -o ');
    return loginShellCommand(`find ${escapeShellArg(dir)} -maxdepth 1 -type f \\( ${names} \\) -mmin +${minutes} -delete 2>/dev/null`);
}

/** `path` as one argument at a prompt: quoted when a shell would split or expand it, as for a
 * home directory with a space. Tools that take a pasted path strip the quotes. */
export function quotePathForPaste(path: string): string {
    return /[^\p{L}\p{N}_./@%+=:,-]/u.test(path) ? escapeShellArg(path) : path;
}

/**
 * Wrap `payload` in bracketed-paste markers.
 *
 * Full-screen TUIs treat typed input very differently from pasted input. Claude Code in
 * particular will act on a bare path as keystrokes — triggering completion, or submitting
 * early. `ESC[200~ … ESC[201~` tells the application "this arrived as a paste", which is
 * what makes the path land in the prompt intact. No trailing newline: the user decides when
 * to submit.
 *
 * Sent unconditionally because no VS Code API exposes whether the application enabled
 * bracketed-paste mode (DECSET 2004). In a tmux terminal that does not matter: tmux parses
 * the markers as paste keys and forwards them only to a pane that enabled the mode, so a
 * plain `cat` receives just the path (checked against tmux 3.4). Only a non-tmux terminal
 * running a program without the mode (dash, csh) shows the raw markers; dropping them
 * instead would break Claude Code, bash and zsh, which all enable it.
 */
export function bracketedPaste(payload: string): string {
    return `[200~${payload}[201~`;
}
