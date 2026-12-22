import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    buildCleanupCommand,
    buildLocalCaptureCandidates,
    buildRemoteHomeCommand,
    buildRemoteMkdirCommand,
    MKDIR_OK_MARKER,
    bracketedPaste,
    imageExtension,
    quotePathForPaste,
    remoteImageDir,
    remoteImagePath,
} from '../../src/clipboard/clipboardImage';

// Pure builders for the clipboard->remote image bridge. Everything that touches a real
// clipboard, a real filesystem, or a real SSH channel is injected elsewhere; these are the
// decisions worth pinning, and — as with the tmux command builders — the ONLY place local
// capture commands and remote shell commands are constructed.

describe('buildLocalCaptureCandidates: read the LOCAL clipboard (extension runs on the user machine)', () => {
    // The extension is `extensionKind: ["ui"]`, so it runs on the user's machine and these
    // commands read THEIR clipboard — which is the whole point. Running any of these on the
    // remote would read the server's (empty) clipboard instead.
    //
    // A *list* rather than one command because no single tool covers a platform: Linux
    // splits X11/Wayland, and every one of these binaries is optional. The caller tries
    // them in order and falls through to the webview bridge when they all miss.

    /** The script a `-EncodedCommand` candidate actually runs, decoded back for assertions.
     *  PowerShell expects base64 of UTF-16LE, so this is the inverse of that. */
    const decodePowerShell = (candidate: { argv: string[] }): string => {
        const encoded = candidate.argv[candidate.argv.indexOf('-EncodedCommand') + 1];
        return Buffer.from(encoded, 'base64').toString('utf16le');
    };

    // A failed method call in a PowerShell script is a non-terminating error: the script
    // carries on and reaches `exit 0`, leaving a truncated PNG that reads as a good image
    // (and an undisposed stream that keeps the file locked).
    it('makes PowerShell errors terminating and always disposes the stream', () => {
        const [wpf, winforms] = buildLocalCaptureCandidates('win32', 'C:\\tmp\\shot.png');
        for (const candidate of [wpf, winforms]) {
            const script = decodePowerShell(candidate);
            expect(script).toContain('$ErrorActionPreference = \'Stop\'');
            expect(script).toContain('try {');
        }
        expect(decodePowerShell(wpf)).toMatch(/finally \{[^}]*\$stream\.Dispose\(\)/);
    });

    // A temp path under a profile like `C:\\Users\\O\u2019Brien` carries a typographic apostrophe.
    // PowerShell treats U+2018-U+201B as single quotes, so an undoubled one closes the string
    // early and the rest of the path is parsed as code.
    it('doubles typographic apostrophes in the output path of both Windows readers', () => {
        for (const candidate of buildLocalCaptureCandidates('win32', 'C:\\Users\\O\u2019Brien\\a\'b.png')) {
            expect(decodePowerShell(candidate)).toContain('\'C:\\Users\\O\u2019\u2019Brien\\a\'\'b.png\'');
        }
    });

    // Needs a real PowerShell, so only the Windows CI job runs it. The runner has no clipboard
    // image, so the scripts exit 1 at the "no image" check before reaching Save: a failing Save
    // cannot be provoked from here. What this does pin is the strongest reachable contract on
    // the real interpreter: both scripts parse (a bad quote would be a ParserError on stderr),
    // exit non-zero, and leave nothing behind, even for a path the scripts could not write.
    it.runIf(process.platform === 'win32')('runs both Windows readers under real PowerShell: parse cleanly, exit non-zero, write nothing', () => {
        const dir = mkdtempSync(join(tmpdir(), 'orst-ps-'));
        try {
            const outPath = join(dir, 'missing\u2019dir', 'shot.png');
            for (const candidate of buildLocalCaptureCandidates('win32', outPath)) {
                const [command, ...args] = candidate.argv;
                const run = spawnSync(command, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true });
                expect(run.error, candidate.label).toBeUndefined();
                expect(run.status, candidate.label).not.toBe(0);
                expect(run.stderr, candidate.label).not.toMatch(/ParserError|ParseException|Unexpected token|missing the terminator/i);
                expect(() => statSync(outPath), candidate.label).toThrow();
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 120_000);

    it('offers a PowerShell reader on win32 that writes a PNG to the given path', () => {
        const [first] = buildLocalCaptureCandidates('win32', 'C:\\tmp\\shot.png');
        expect(first.argv[0]).toBe('powershell.exe');
        expect(first.output).toBe('file');
        const script = decodePowerShell(first);
        expect(script).toContain('C:\\tmp\\shot.png');
        // Must encode as PNG explicitly — an encoder chosen by default can write a non-PNG
        // payload under a .png name, which anything sniffing by extension then mis-reads.
        expect(script).toContain('Png');
    });

    // THE FIELD BUG, and the reason the script is no longer passed as inline `-Command` text.
    //
    // The script needs `$variables`, and `$` does not survive every layer between here and
    // PowerShell's parser: argument processing in the spawning runtime can strip it outright
    // (documented in the wild — opencode #17616, "Bun spawn strips $ in PowerShell"), leaving
    // `$img` as the bare word `img` and a script that fails for reasons no log can explain.
    // Quoting is the same story: the command carries single quotes, semicolons and a Windows
    // path, all of which have to cross a CreateProcess command-line round trip intact.
    //
    // `-EncodedCommand` sidesteps the entire class: base64 of UTF-16LE is one opaque token
    // with no character any layer wants to interpret. It is also what the established
    // implementations reach for after hitting exactly this.
    it('passes the script as -EncodedCommand so quoting and $ cannot be mangled', () => {
        const [first] = buildLocalCaptureCandidates('win32', 'C:\\tmp\\shot.png');
        expect(first.argv).toContain('-EncodedCommand');
        expect(first.argv).not.toContain('-Command');
        // Base64 only: nothing for a shell, cmd.exe or CreateProcess quoting to touch.
        const encoded = first.argv[first.argv.indexOf('-EncodedCommand') + 1];
        expect(encoded).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
        // And it must round-trip to a script that still has its variables.
        expect(decodePowerShell(first)).toContain('$img');
    });

    // `Get-Clipboard -Format Image` (the first shipped attempt) is the wrong API here: it
    // exists only in Windows PowerShell 5.x — removed from PowerShell 7 — and returns null
    // for clipboard contents that arrive as a DIB, which is what Win+Shift+S produces.
    // Both replacements need an STA apartment: the clipboard is an STA-only OLE API and
    // silently yields nothing from an MTA host.
    it('requests STA and skips the profile on every Windows candidate', () => {
        for (const candidate of buildLocalCaptureCandidates('win32', 'C:\\tmp\\shot.png')) {
            expect(candidate.argv).toContain('-STA');
            expect(candidate.argv).toContain('-NoProfile');
        }
    });

    // WPF's `[Windows.Clipboard]::GetImage()` + PngBitmapEncoder is the combination the
    // long-standing implementations use (vscode-paste-image's pc.ps1, itself from
    // img-clipboard-dump), so it leads. WinForms' `Clipboard::GetImage()` follows as a
    // second opinion: the two go through different clipboard-format negotiation, and a DIB
    // one declines the other has been observed to accept.
    it('tries the WPF clipboard reader first, then WinForms as a second opinion', () => {
        const candidates = buildLocalCaptureCandidates('win32', 'C:\\tmp\\shot.png');
        expect(candidates).toHaveLength(2);

        const wpf = decodePowerShell(candidates[0]);
        expect(wpf).toContain('PresentationCore');
        expect(wpf).toContain('[Windows.Clipboard]::GetImage()');
        expect(wpf).toContain('PngBitmapEncoder');

        const forms = decodePowerShell(candidates[1]);
        expect(forms).toContain('System.Windows.Forms');
        expect(forms).toContain('Clipboard]::GetImage()');
    });

    // Print Screen and many capture tools put a 32-bit bitmap on the clipboard whose alpha bytes
    // are all zero. WPF honours them, so the PNG came out fully transparent: a blank image.
    // Converting to Rgb24 drops the channel, as vscode-paste-image's pc.ps1 does.
    it('drops the alpha channel in the WPF reader, so a zero-alpha bitmap is not saved blank', () => {
        const [wpf] = buildLocalCaptureCandidates('win32', 'C:\\tmp\\shot.png');
        const script = decodePowerShell(wpf);
        expect(script).toMatch(/FormatConvertedBitmap\(\$img, \[Windows\.Media\.PixelFormats\]::Rgb24, \$null, 0\)/);
        expect(script).toContain('BitmapFrame]::Create($opaque)');
    });

    // Two candidates on one binary: without distinct labels the "tried: ..." log line reads
    // "powershell.exe, powershell.exe" and cannot say which API declined the clipboard.
    it('labels the two Windows candidates distinctly for the log', () => {
        const [wpf, forms] = buildLocalCaptureCandidates('win32', 'C:\\tmp\\shot.png');
        expect(wpf.label).toBeDefined();
        expect(forms.label).toBeDefined();
        expect(wpf.label).not.toBe(forms.label);
    });

    // PowerShell single-quoted strings escape a quote by doubling it. A username with an
    // apostrophe ("C:\Users\O'Brien\...") would otherwise terminate the string early and
    // turn the rest of the path into code.
    it('escapes single quotes in the output path', () => {
        for (const candidate of buildLocalCaptureCandidates('win32', 'C:\\Users\\O\'Brien\\shot.png')) {
            expect(decodePowerShell(candidate)).toContain('O\'\'Brien');
        }
    });

    it('exits non-zero when the Windows clipboard holds no image', () => {
        for (const candidate of buildLocalCaptureCandidates('win32', 'C:\\tmp\\shot.png')) {
            expect(decodePowerShell(candidate)).toContain('exit 1');
        }
    });

    it('uses pngpaste on darwin', () => {
        const [first] = buildLocalCaptureCandidates('darwin', '/tmp/shot.png');
        expect(first.argv[0]).toBe('pngpaste');
        expect(first.argv).toContain('/tmp/shot.png');
        expect(first.output).toBe('file');
    });

    // pngpaste is a `brew install`, so on a stock Mac the only native reader is absent and
    // the user is pushed to the visible webview panel for something the OS can do itself.
    // AppleScript's `the clipboard as «class PNGf»` ships with macOS — it is what Claude
    // Code's own paste relies on — so it belongs in the chain as the no-install fallback.
    it('falls back to osascript on darwin, so pngpaste is not required', () => {
        const candidates = buildLocalCaptureCandidates('darwin', '/tmp/shot.png');
        expect(candidates.map(c => c.argv[0])).toEqual(['pngpaste', 'osascript']);

        const script = candidates[1].argv.join('\n');
        expect(script).toContain('«class PNGf»');
        expect(script).toContain('/tmp/shot.png');
        // Truncate first: the failed candidate before it may have left a partial file, and
        // AppleScript's `write` appends from the current mark rather than replacing.
        expect(script).toContain('set eof');
        // The handle must be closed even when the clipboard holds no PNG, or a miss leaks a
        // file handle for the life of the process.
        expect(script).toContain('close access');
    });

    it('escapes double quotes and backslashes in the osascript path', () => {
        const candidates = buildLocalCaptureCandidates('darwin', '/tmp/we"ird\\shot.png');
        const script = candidates[1].argv.join('\n');
        expect(script).toContain('we\\"ird');
        expect(script).toContain('\\\\shot.png');
    });

    // Wayland is the default on current GNOME/KDE and xclip cannot talk to it at all, so a
    // Wayland desktop had no working reader whatsoever. wl-paste goes first because a
    // Wayland session running XWayland would otherwise answer through xclip with nothing.
    it('tries wl-paste before xclip on linux, both reading image/png from stdout', () => {
        const candidates = buildLocalCaptureCandidates('linux', '/tmp/shot.png');
        expect(candidates.map(c => c.argv[0])).toEqual(['wl-paste', 'xclip']);
        for (const candidate of candidates) {
            expect(candidate.argv.join(' ')).toContain('image/png');
            // Neither tool can write to a file; both stream the bytes to stdout.
            expect(candidate.output).toBe('stdout');
            expect(candidate.argv).not.toContain('/tmp/shot.png');
        }
    });

    it('returns no candidates for a platform with no known clipboard reader', () => {
        expect(buildLocalCaptureCandidates('aix', '/tmp/shot.png')).toEqual([]);
    });
});

describe('remoteImageDir / remoteImagePath: under the user\'s own home, never world-writable /tmp', () => {
    // This used to be `/tmp/open-remote-ssh-tmux-<uid>/images`, and the uid was documented as
    // the thing that stopped another account pre-creating the directory or planting a
    // symlink. It did not. The uid is public (`/etc/passwd`, `ps`), so the whole path is
    // guessable before the victim ever pastes, and `/tmp`'s sticky bit prevents DELETION,
    // not creation. Two working attacks on a shared box:
    //
    //   * `mkdir -m 777 -p /tmp/open-remote-ssh-tmux-1000/images` up front. `mkdir -p -m 700`
    //     applies its mode ONLY to directories it actually creates — on an existing one it is
    //     a silent no-op, no error, no chmod. Every screenshot then lands in an attacker-
    //     readable directory, and screenshots routinely carry tokens and session cookies.
    //   * `ln -s /home/victim/.ssh /tmp/open-remote-ssh-tmux-1000`. `mkdir -p` follows the
    //     symlink for intermediate components, so images are written inside the victim's
    //     directory and the 48h `find … -delete` sweep runs there too.
    //
    // `$HOME` is not world-writable, so neither attack has anywhere to stand. That also
    // removes the need to put a uid in the path at all.
    it('places the directory under the remote user\'s home, not /tmp', () => {
        expect(remoteImageDir('/home/alice')).toBe('/home/alice/.cache/open-remote-ssh-tmux/images');
        expect(remoteImageDir('/home/alice')).not.toContain('/tmp');
        expect(remoteImageDir('/home/alice')).not.toBe(remoteImageDir('/home/bob'));
    });

    it('tolerates a home path with a trailing slash (root\'s home is "/")', () => {
        expect(remoteImageDir('/')).toBe('/.cache/open-remote-ssh-tmux/images');
        expect(remoteImageDir('/home/alice/')).toBe('/home/alice/.cache/open-remote-ssh-tmux/images');
    });

    it('rejects a home path that is not absolute, or that could escape', () => {
        expect(() => remoteImageDir('relative/path')).toThrow();
        expect(() => remoteImageDir('')).toThrow();
        expect(() => remoteImageDir('/home/../etc')).toThrow();
        expect(() => remoteImageDir('/home/alice/..')).toThrow();
    });

    // A control character (ESC, DEL, a tab) has no place in a home path, and the path is typed
    // into a terminal as a bracketed paste: an ESC[201~ inside it would end the paste early.
    it('rejects a home path carrying any control character', () => {
        expect(() => remoteImageDir('/home/a\x1b[201~b')).toThrow();
        expect(() => remoteImageDir('/home/a\tb')).toThrow();
        expect(() => remoteImageDir('/home/a\x7fb')).toThrow();
    });

    it('rejects a home path carrying a NUL or a newline', () => {
        expect(() => remoteImageDir('/home/a\0b')).toThrow();
        expect(() => remoteImageDir('/home/a\nb')).toThrow();
    });

    it('builds a path under the image dir from an injected id, named for the format', () => {
        expect(remoteImagePath('/home/alice', 'ab12cd34', 'png'))
            .toBe('/home/alice/.cache/open-remote-ssh-tmux/images/ab12cd34.png');
        expect(remoteImagePath('/home/alice', 'ab12cd34', 'jpg')).toMatch(/\/ab12cd34\.jpg$/);
    });

    it('rejects an id that is not plain hex/alphanumeric (no traversal, no spaces)', () => {
        expect(() => remoteImagePath('/home/alice', '../../../etc/passwd', 'png')).toThrow();
        expect(() => remoteImagePath('/home/alice', 'a;rm -rf /', 'png')).toThrow();
        expect(() => remoteImagePath('/home/alice', '', 'png')).toThrow();
    });
});

/** The POSIX script inside a `sh -c '<script>'` command line, unquoted again — the inverse
 * of `loginShellCommand`. Throws if the command is anything other than exactly that shape, so a
 * builder that leaves syntax outside the wrapper fails every test that reads its script. */
const shScript = (command: string): string => {
    const match = /^sh -c '((?:[^'\\!]|'\\['\\!]')*)'$/s.exec(command);
    if (!match) {
        throw new Error(`not a single sh -c word: ${command}`);
    }
    return match[1].replace(/'\\(['\\!])'/g, '$1');
};

describe('remote commands: one sh -c word, whatever the login shell is', () => {
    // sshd runs every exec through the user's LOGIN shell. `2>/dev/null` is POSIX syntax:
    // csh/tcsh parse it as the argument `2` plus a stdout redirect, so the sweep handed find
    // a stray `2` operand and never ran. Wrapping in `sh -c '<script>'` leaves the login
    // shell exactly one thing to parse — a command with a single-quoted argument, which
    // sh, bash, zsh, csh, tcsh and fish all read the same way — and runs the script in sh.
    const dir = '/home/alice/.cache/open-remote-ssh-tmux/images';
    const builders: Array<[string, string]> = [
        ['home', buildRemoteHomeCommand()],
        ['mkdir', buildRemoteMkdirCommand(dir)],
        ['cleanup', buildCleanupCommand(dir, 48)],
    ];

    it.each(builders)('wraps the %s command in sh -c', (_name, command) => {
        expect(() => shScript(command)).not.toThrow();
    });

    // A quote in the path must stay inside the wrapper: if the escaping were wrong the
    // remainder of the path would reach the login shell as code.
    it('keeps a path with a single quote inside the wrapper', () => {
        expect(shScript(buildRemoteMkdirCommand('/home/it\'s/images'))).toContain('\'/home/it\'\\\'\'s/images\'');
    });

    it('reads $HOME in sh, not in the login shell', () => {
        expect(shScript(buildRemoteHomeCommand())).toBe('printf %s "$HOME"');
    });
});

// The remote is always POSIX (tmux and this bridge are Unix-only); a Windows CI runner has no
// `sh` to stand in for it, and the structural tests above still run there.
describe.skipIf(process.platform === 'win32')('remote commands: run for real through a POSIX shell', () => {
    // What sshd does with an exec request: `$SHELL -c '<command>'`. sh stands in for the
    // login shell here; the structural test above covers the shells CI does not have.
    let scratch: string | undefined;
    afterEach(() => {
        if (scratch) {
            rmSync(scratch, { recursive: true, force: true });
            scratch = undefined;
        }
    });
    const run = (command: string, env: NodeJS.ProcessEnv = process.env): string =>
        execFileSync('sh', ['-c', command], { encoding: 'utf8', env });

    it('creates a private directory, even one whose path holds a quote, and prints the marker', () => {
        scratch = mkdtempSync(join(tmpdir(), 'orst-clip-'));
        const dir = join(scratch, 'it\'s', 'images');
        expect(run(buildRemoteMkdirCommand(dir))).toContain(MKDIR_OK_MARKER);
        expect(statSync(dir).mode & 0o777).toBe(0o700);
    });

    it('sweeps old images of every format it writes, and nothing else', () => {
        scratch = mkdtempSync(join(tmpdir(), 'orst-clip-'));
        const old = new Date(Date.now() - 49 * 3600_000);
        const sweepable = ['a.png', 'b.jpg', 'c.gif', 'd.webp'];
        for (const name of [...sweepable, 'notes.txt']) {
            writeFileSync(join(scratch, name), 'x');
            utimesSync(join(scratch, name), old, old);
        }
        writeFileSync(join(scratch, 'fresh.png'), 'x');
        run(buildCleanupCommand(scratch, 48));
        expect(readdirSync(scratch).sort()).toEqual(['fresh.png', 'notes.txt']);
    });

    // find still exits non-zero here; `exec` ignores exit codes, so silence is what counts.
    it('sweeps a missing directory silently', () => {
        const result = spawnSync('sh', ['-c', buildCleanupCommand('/nonexistent/orst-clip-test', 48)], { encoding: 'utf8' });
        expect(result.stdout + result.stderr).toBe('');
    });

    it('prints the remote home', () => {
        expect(run(buildRemoteHomeCommand(), { ...process.env, HOME: '/home/a b' })).toBe('/home/a b');
    });
});

describe('buildRemoteMkdirCommand: 0700 before the first byte lands, and provably so', () => {
    // `vscode.workspace.fs.writeFile` cannot set a mode, so the directory must already be
    // private when the file is created — otherwise the image is briefly world-readable.
    it('creates the directory with mode 700', () => {
        const cmd = shScript(buildRemoteMkdirCommand('/home/alice/.cache/open-remote-ssh-tmux/images'));
        expect(cmd).toContain('mkdir -p -m 700');
        expect(cmd).toContain('\'/home/alice/.cache/open-remote-ssh-tmux/images\'');
    });

    // `-m` is honoured only for directories mkdir actually CREATES. An existing directory
    // keeps whatever mode it already had, silently — so the mode has to be asserted, not
    // assumed, every time.
    it('also chmods an already-existing directory rather than trusting -m', () => {
        expect(shScript(buildRemoteMkdirCommand('/home/alice/x'))).toContain('chmod 700');
    });

    // `SSHConnection#exec` surfaces no exit code — it resolves on channel close whatever the
    // command did. So a `mkdir` that failed (read-only home, a plain FILE already at that
    // path, no `mkdir` on a Windows remote) used to be indistinguishable from success, and
    // the upload proceeded straight into `writeFile` with only a generic error to show for
    // it. An explicit success marker on stdout is the only reliable signal available here.
    it('emits a success marker the caller can require on stdout', () => {
        expect(shScript(buildRemoteMkdirCommand('/home/alice/x'))).toContain(MKDIR_OK_MARKER);
        // Chained with && so the marker cannot print unless every step succeeded.
        expect(shScript(buildRemoteMkdirCommand('/home/alice/x'))).toMatch(/mkdir[^&]*&&[^&]*chmod[^&]*&&.*echo/);
    });

    it('quotes a path containing a single quote rather than breaking out of the command', () => {
        const cmd = shScript(buildRemoteMkdirCommand('/home/it\'s/images'));
        expect(cmd).not.toMatch(/[^\\]'\/home\/it's/); // the inner quote is escaped, not raw
        expect(cmd.startsWith('mkdir -p -m 700 ')).toBe(true); // nothing before the wrapper's script
    });
});

describe('buildCleanupCommand: the 48h sweep', () => {
    // Same shape as the tmux session reaper: a connect-time sweep, conservative by
    // construction. Scoped with -maxdepth so it can never wander outside our own directory,
    // and restricted to regular .png files so a stray subdirectory is not deleted.
    it('deletes only regular .png files older than the given age, inside our dir only', () => {
        const cmd = shScript(buildCleanupCommand('/home/alice/.cache/open-remote-ssh-tmux/images', 48));
        expect(cmd).toContain('\'/home/alice/.cache/open-remote-ssh-tmux/images\'');
        expect(cmd).toContain('-maxdepth 1');
        expect(cmd).toContain('-type f');
        expect(cmd).toContain('-name \'*.png\'');
        expect(cmd).toContain('-mmin +2880'); // 48h in minutes
        expect(cmd).toContain('-delete');
    });

    it('converts hours to minutes for any age', () => {
        expect(shScript(buildCleanupCommand('/d', 1))).toContain('-mmin +60');
        expect(shScript(buildCleanupCommand('/d', 24))).toContain('-mmin +1440');
    });

    it('never emits a bare recursive delete', () => {
        const cmd = shScript(buildCleanupCommand('/home/alice/.cache/open-remote-ssh-tmux/images', 48));
        expect(cmd).not.toContain('rm -rf');
    });

    it('tolerates a missing directory instead of erroring on every connect', () => {
        // Nothing has been pasted yet on a fresh remote — that is the normal case, not a
        // failure worth a log line.
        expect(shScript(buildCleanupCommand('/d', 48))).toContain('2>/dev/null');
    });
});

describe('bracketedPaste: hand the path to a TUI as PASTED text, not typed', () => {
    // Claude Code and other full-screen TUIs treat typed input very differently from pasted
    // input: without the ESC[200~ / ESC[201~ wrapper a path can trigger autocomplete or be
    // submitted early on an embedded newline. tmux passes these sequences straight through.
    it('wraps the payload in the bracketed-paste markers', () => {
        expect(bracketedPaste('/tmp/x/ab.png')).toBe('\u001b[200~/tmp/x/ab.png\u001b[201~');
    });

    it('does not append a newline (the user decides when to submit)', () => {
        expect(bracketedPaste('/tmp/x/ab.png')).not.toContain('\n');
    });
});

describe('imageExtension: name a file for what it holds', () => {
    // A JPEG under a .png name is refused by tools that trust the name (an image API answers
    // "does not match the provided media type"), so the content decides.
    it.each<[string, number[], string | undefined]>([
        ['PNG', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a], 'png'],
        ['JPEG', [0xff, 0xd8, 0xff, 0xe0], 'jpg'],
        ['GIF', [...Buffer.from('GIF89a')], 'gif'],
        ['WebP', [...Buffer.from('RIFF\x10\0\0\0WEBPVP8 ')], 'webp'],
        ['another RIFF file', [...Buffer.from('RIFF\x10\0\0\0WAVEfmt ')], undefined],
        ['BMP', [...Buffer.from('BM\0\0')], undefined],
        ['SVG', [...Buffer.from('<svg xmlns=""/>')], undefined],
        ['nothing', [], undefined],
    ])('%s', (_name, bytes, extension) => {
        expect(imageExtension(new Uint8Array(bytes))).toBe(extension);
    });
});

describe('quotePathForPaste: one argument at a prompt', () => {
    it('leaves an ordinary path bare, non-ASCII letters included', () => {
        expect(quotePathForPaste('/home/alice/.cache/x/ab12.png')).toBe('/home/alice/.cache/x/ab12.png');
        expect(quotePathForPaste('/home/jos\u00e9/x.png')).toBe('/home/jos\u00e9/x.png');
    });

    it('quotes a path a shell would split or expand', () => {
        expect(quotePathForPaste('/home/John Smith/x.png')).toBe('\'/home/John Smith/x.png\'');
        expect(quotePathForPaste('/home/a$b/x.png')).toBe('\'/home/a$b/x.png\'');
    });
});
