import * as cp from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as stream from 'stream';
import { SocksClient, SocksClientOptions } from 'socks';
import * as vscode from 'vscode';
import * as ssh2 from 'ssh2';
import type { ParsedKey } from 'ssh2';
import Log from './common/logger';
import SSHDestination from './ssh/sshDestination';
import SSHConnection, { SSHTunnelConfig } from './ssh/sshConnection';
import SSHConfiguration, { sendEnvVariables } from './ssh/sshConfig';
import { expandKnownHostsFiles, expandTokens, identityTokens, resolveAgentSocket, resolveHopPort, resolveHostName, resolvePreferredAuthentications, resolveProxyChain, resolveProxyJumpHop, resolveTarget } from './ssh/connectTarget';
import { gatherIdentityFiles, isPassphraseRequired } from './ssh/identityFiles';
import { exists as fileExists } from './common/files';
import { findRandomPort } from './common/ports';
import { disposeAll } from './common/disposable';
import { installCodeServer, findServerInstallPath, redactSecrets } from './serverSetup';
import { AttemptOvertakenError, connectFailureDetail, isFatalResolveError, ProxyCommandRejectedError, redactedError, type ResolveAttempt } from './connectFailure';
import { ConnectPrompts, LoginCancelledError } from './connectPrompts';
import { HostKeyVerifier } from './hostKeyVerifier';
import { isWindows } from './common/platform';
import * as os from 'os';
import { isNullable } from '@zokugun/is-it-type';
import { ServerVersion } from './serverConfig';
import { probeTmux, type TmuxCapability } from './tmux/tmuxBootstrap';
import { applyEnvCollection } from './common/envCollection';
import { withDeadline } from './common/deadline';
import { errorText } from './common/errorText';
import { retryTransient } from './common/connectRetry';

const PASSWORD_RETRY_COUNT = 3;
const PASSPHRASE_RETRY_COUNT = 3;

export const REMOTE_SSH_AUTHORITY = 'ssh-remote';

export function getRemoteAuthority(host: string) {
    return `${REMOTE_SSH_AUTHORITY}+${host}`;
}

/**
 * Split `ssh-remote+<encoded-host>` into its type and its destination.
 *
 * The authority has exactly one separator — the *first* `+`; everything after it
 * belongs to the destination. `authority.split('+')` (what this replaces)
 * destructured only the first two segments, so a Host alias containing a `+`
 * (legal in ssh_config, and passed through verbatim by VS Code) was truncated:
 * `ssh-remote+my+host` resolved `dest === 'my'` and we connected to the wrong
 * host, or more often to none at all.
 */
export function parseAuthority(authority: string): { type: string; dest: string } {
    const separator = authority.indexOf('+');
    return separator === -1
        ? { type: authority, dest: '' }
        : { type: authority.slice(0, separator), dest: authority.slice(separator + 1) };
}

class TunnelInfo implements vscode.Disposable {
    constructor(
        readonly localPort: number,
        readonly remotePortOrSocketPath: number | string,
        private disposables: vscode.Disposable[]
    ) {
    }

    dispose() {
        disposeAll(this.disposables);
    }
}

/**
 * Fork: the callback ssh2 hands an `authHandler`, as ssh2 really takes it (lib/client.js
 * `doNextAuth`): besides an auth method, `false` — no methods left, fail the connect —
 * and `null` — skip this attempt and ask again. @types/ssh2's `NextAuthHandler` declares
 * neither, hence the one cast where the handlers are passed to ssh2.
 */
type NextAuth = (nextAuth: ssh2.AnyAuthMethod | false | null) => void;

interface SSHKey {
    filename: string;
    // Absent for an encrypted private key with no `.pub` sibling — identityFiles
    // keeps it (flagged `isPrivate`) rather than dropping it, since we can't
    // derive a parsedKey/fingerprint without the passphrase yet.
    parsedKey?: ParsedKey;
    fingerprint?: string;
    agentSupport?: boolean;
    isPrivate?: boolean;
}


/**
 * Split a ProxyCommand value into argv tokens.
 *
 * ssh-config v5.0.0 reassembles ProxyCommand's value into a single string (to
 * preserve quoting across the param boundary), but the spawn code expects
 * individual argv tokens. Calling `[].concat(someString)` does NOT split the
 * string — it wraps it, so `spawn()` ends up receiving the whole command
 * line as the executable path and fails with ENOENT. See
 * https://github.com/jeanp413/open-remote-ssh/issues/271 and
 * https://github.com/jeanp413/open-remote-ssh/issues/273.
 *
 * OpenSSH itself does no tokenization at all — it hands the string to a shell —
 * so this approximates what that shell would do, which is platform-dependent:
 * - whitespace separates tokens (outside quotes), on both platforms
 * - double quotes group a single token, on both platforms
 * - single quotes group a single token on a POSIX client only, with nothing inside
 *   them an escape (`sh -c 'nc %h %p'`); cmd.exe does not quote with them
 * - a backslash escapes the next character only on a POSIX client (`/bin/sh`),
 *   and even there only `"` and `\` are escapes *inside* double quotes — sh
 *   leaves every other backslash in a quoted span alone.
 *
 * The unconditional "backslash escapes anything, anywhere" rule this replaces
 * silently destroyed Windows ProxyCommands: `C:\Users\me\proxy.exe -H %h` came
 * out as `C:Usersmeproxy.exe` and spawned as ENOENT, and even a *quoted*
 * `"C:\Program Files\nc.exe"` came out as `C:Program Filesnc.exe` — despite the
 * `isWindows && /\.(bat|cmd)$/` branch at the call site showing Windows
 * ProxyCommands are a supported path. Trade-off: on Windows we lose shell-style
 * escaping entirely, so `\ ` no longer joins a path around a space — that path
 * must be double-quoted (which now works on both platforms). `\` is the path
 * separator in practically every Windows ProxyCommand and an escape in almost
 * none, so that is the cheaper half.
 *
 * `windows` is a parameter (not read straight from `isWindows`) so both
 * behaviours are unit-testable on either CI platform.
 *
 * Array inputs are passed through for defensive compatibility with older
 * ssh-config versions.
 */
export function splitProxyCommand(value: string | string[], windows: boolean = isWindows): string[] {
    if (Array.isArray(value)) {return value.slice();}
    const out: string[] = [];
    let cur = '';
    let i = 0;
    let quoted = false;
    let hasToken = false;
    while (i < value.length) {
        const ch = value[i];
        if (!windows && ch === '\\' && i + 1 < value.length && (!quoted || value[i + 1] === '"' || value[i + 1] === '\\')) {
            cur += value[i + 1];
            i += 2;
            hasToken = true;
            continue;
        }
        // An unterminated `'` is kept as an ordinary character rather than swallowing the rest.
        const closingQuote = !windows && !quoted && ch === '\'' ? value.indexOf('\'', i + 1) : -1;
        if (closingQuote !== -1) {
            cur += value.slice(i + 1, closingQuote);
            i = closingQuote + 1;
            hasToken = true;
            continue;
        }
        if (ch === '"') {
            quoted = !quoted;
            hasToken = true;
            i += 1;
            continue;
        }
        if (!quoted && /\s/.test(ch)) {
            if (hasToken) { out.push(cur); cur = ''; hasToken = false; }
            i += 1;
            continue;
        }
        cur += ch;
        hasToken = true;
        i += 1;
    }
    if (hasToken) {out.push(cur);}
    return out;
}

/** Longest unterminated stderr run we buffer before flushing it anyway — see
 * {@link drainProxyCommandStderr}. Generous enough for any real diagnostic line,
 * small enough that a proxy spewing newline-free binary can't grow our heap. */
const MAX_STDERR_LINE = 8192;

/**
 * Consume a ProxyCommand child's stderr, handing complete lines to `onLine`.
 *
 * `cp.spawn` pipes all three stdio streams by default, but only `stdout`/`stdin`
 * are wired up (into the ssh2 `sock`). Nothing read `stderr`, so as soon as the
 * proxy had written one pipe buffer (~64KB on Linux) to it the child blocked on
 * write *forever*: the connect then hung until `readyTimeout` with nothing in the
 * log to explain it. Verbose proxies (`ssh -v -W …`, `cloudflared`) reach that
 * routinely, and below the threshold every diagnostic they emitted was thrown
 * away. Draining fixes the hang; logging what we drained is the diagnostic that
 * was missing.
 *
 * Line-buffered so a chunk boundary mid-message doesn't produce two garbled log
 * entries, and defensive on every edge: `onLine` failures and stream `error`s are
 * swallowed (the point is to keep *reading*, and an unhandled stream 'error'
 * would take down the extension host), and an over-long unterminated run is
 * flushed rather than buffered without limit.
 *
 * Caller's responsibility: log this at trace level only. Proxy stderr is
 * attacker-influenced third-party output and may echo prompts; it is never
 * credentials we hold, but it does not belong in the default-visible log.
 */
export function drainProxyCommandStderr(stderr: stream.Readable | null | undefined, onLine: (line: string) => void): void {
    if (!stderr) {
        return;
    }
    let buffered = '';
    const emit = (line: string) => {
        const trimmed = line.replace(/\r$/, '');
        if (!trimmed.trim()) {
            return;
        }
        try {
            onLine(trimmed);
        } catch {
            // A failing logger must never stop us draining the pipe — that would
            // reinstate the very hang this function exists to prevent. It also
            // must not escape: we're inside a stream 'data' emit.
        }
    };
    stderr.setEncoding('utf8');
    stderr.on('data', (chunk: string) => {
        buffered += chunk;
        let newline = buffered.indexOf('\n');
        while (newline !== -1) {
            emit(buffered.slice(0, newline));
            buffered = buffered.slice(newline + 1);
            newline = buffered.indexOf('\n');
        }
        while (buffered.length > MAX_STDERR_LINE) {
            emit(buffered.slice(0, MAX_STDERR_LINE));
            buffered = buffered.slice(MAX_STDERR_LINE);
        }
    });
    const flush = () => {
        if (buffered) {
            emit(buffered);
            buffered = '';
        }
    };
    stderr.on('end', flush);
    stderr.on('close', flush);
    stderr.on('error', () => {
        // The child died mid-write (EPIPE/ECONNRESET on the pipe). Nothing to do
        // but stop; the resolver already surfaces the failure through the child's
        // own 'error' handler and the destroyed sock.
    });
}

/** Fork: ssh2 keepalive when the ssh config sets none (15 s × 3 → a dead link is noticed in ~45 s). */
const DEFAULT_KEEPALIVE_INTERVAL_S = 15;
const DEFAULT_KEEPALIVE_COUNT_MAX = 3;

/**
 * ssh2 keepalive settings from OpenSSH's `ServerAliveInterval` (seconds; `0` disables,
 * as in OpenSSH) and `ServerAliveCountMax`, else the defaults above. Without any, ssh2
 * never noticed a half-dead link (sleep, NAT drop): every channel open on it — a
 * terminal's exec, VS Code's SOCKS reconnect — waited forever.
 */
export function keepaliveConfig(serverAliveInterval: string | undefined, serverAliveCountMax: string | undefined): { keepaliveInterval: number; keepaliveCountMax: number } {
    const whole = (value: string | undefined) => value !== undefined && /^\d+$/.test(value.trim()) ? parseInt(value, 10) : undefined;
    return {
        keepaliveInterval: (whole(serverAliveInterval) ?? DEFAULT_KEEPALIVE_INTERVAL_S) * 1000,
        keepaliveCountMax: whole(serverAliveCountMax) || DEFAULT_KEEPALIVE_COUNT_MAX,
    };
}

/**
 * Open the channel through ProxyJump hop `hop` to the next hop (or the destination),
 * bounded: on a half-dead hop the channel open is never answered. The hop's own
 * connect (auth, which may prompt) stays governed by its `readyTimeout`.
 */
export async function openProxyJumpStream<T>(
    hop: { connect(): Promise<unknown>; forwardOut(srcIP: string, srcPort: number, destIP: string, destPort: number): Promise<T> },
    destIP: string,
    destPort: number,
    timeoutMs: number
): Promise<T> {
    await hop.connect();
    return withDeadline(hop.forwardOut('127.0.0.1', 0, destIP, destPort), timeoutMs, `ProxyJump channel to ${destIP}:${destPort}`);
}

// What a `%h`/`%n`/`%r` value expanded into a ProxyCommand may not contain. It starts
// from OpenSSH's own checks on a host or user name given on the command line (ssh.c
// `valid_hostname` / `valid_ruser`, CVE-2023-51385): no leading `-` (an option of the
// proxy program), no quote, no `;&<>|(){}`, no control character. It is deliberately
// stricter than OpenSSH from there: `valid_ruser` lets `$`, whitespace and `\` through,
// and the value may land inside the user's own `sh -c "… %r"` or a remote shell
// (`ssh bastion nc %h %p`). So anything a POSIX shell or a glob could interpret is
// refused for both: `$`, `\`, whitespace, `%`, `!`, `*`, `?`, `[`, `]`, `~`, `#`.
const UNSAFE_TOKEN_VALUE = /^-|['`"$\\;&<>|(){}\s%!*?[\]~#]|\p{Cc}/u;
// The one `%` a host name may carry: the zone of a link-local IPv6 literal (`fe80::1%eth0`).
const IPV6_ZONE = /^([0-9a-f.]*:[0-9a-f:.]*)%[A-Za-z0-9_.-]+$/i;

/**
 * The characters that follow a `%` in a ProxyCommand's words — i.e. the tokens it really
 * expands. Scanned as {@link expandTokens} does, so `%%r` is a literal `%r`, not a use.
 */
function usedTokens(templates: readonly string[]): Set<string> {
    const used = new Set<string>();
    for (const template of templates) {
        for (let i = 0; i < template.length - 1; i++) {
            if (template[i] === '%') {
                used.add(template[++i]);
            }
        }
    }
    return used;
}

// cmd.exe metacharacters (plus line breaks): inside a `%x` token they would be
// command syntax, not text — see buildProxyCommandSpawn().
const CMD_METACHARACTERS = /[&|<>^%"!()\r\n]/;

/**
 * How to spawn a ProxyCommand: argv split ({@link splitProxyCommand}), `%h %n %p %r`
 * expanded ({@link expandTokens}).
 *
 * `%h`, `%n` and `%r` come from the remote authority — a link, a workspace file — and
 * the command passes them on: `ssh bastion nc %h %p` to the bastion's shell,
 * `sh -c "nc %h %p"` to a local one. So on every platform a value that a shell could
 * interpret is refused before anything is spawned (`UNSAFE_TOKEN_VALUE` — stricter than
 * OpenSSH on purpose), and `%p` must be a number. Only the tokens the command really
 * uses are vetted: a value that is never expanded reaches nothing, and must not stop
 * `O'Brien@box` from connecting through `nc %h %p`. The error names the token, never
 * the value. A token in the first word — the program — is refused whatever its value.
 *
 * A Windows `.bat`/`.cmd` must run through cmd.exe
 * (`shell: true`, verbatim args), where a token value from the remote authority — a
 * link, a workspace file — containing `&`, `|`, `%`, `"`, … would be command syntax
 * (`ssh-remote+x&calc` ran `calc`). Such a value is refused before it reaches cmd.
 *
 * Arguments are quoted only when they contain a space, as upstream did: a `.bat` sees
 * its quotes in `%1`, so quoting every argument would break working scripts. With the
 * authority tokens vetted, what remains unquoted is the user's own config text.
 */
export function buildProxyCommandSpawn(
    value: string | string[],
    tokens: { h: string; n: string; p: string; r: string },
    windows: boolean = isWindows
): { command: string; args: string[]; options: cp.SpawnOptionsWithoutStdio } {
    const words = splitProxyCommand(value, windows);
    // The first word is the program to run, and the value checks below allow `/` and
    // `..`: a token there would let the authority choose what is launched.
    if (['h', 'n', 'r', 'p'].some((token) => usedTokens(words.slice(0, 1)).has(token))) {
        throw new ProxyCommandRejectedError('Refusing to run the ProxyCommand: its program name contains a % token; tokens are only expanded in arguments');
    }
    const used = usedTokens(words);
    const isUnsafe: Record<'h' | 'n' | 'r' | 'p', (tokenValue: string) => boolean> = {
        h: (host) => UNSAFE_TOKEN_VALUE.test(host.replace(IPV6_ZONE, '$1')),
        n: (host) => UNSAFE_TOKEN_VALUE.test(host.replace(IPV6_ZONE, '$1')),
        r: (user) => UNSAFE_TOKEN_VALUE.test(user),
        p: (port) => !/^\d+$/.test(port),
    };
    for (const token of ['h', 'n', 'r', 'p'] as const) {
        if (used.has(token) && isUnsafe[token](tokens[token])) {
            throw new ProxyCommandRejectedError(`Refusing to run the ProxyCommand: the %${token} value is not a safe ${token === 'r' ? 'user name' : token === 'p' ? 'port' : 'host name'}`);
        }
    }
    let args = words.map((arg) => expandTokens(arg, tokens));
    let command = args.shift()!;
    let options: cp.SpawnOptionsWithoutStdio = {};
    if (windows && /\.(bat|cmd)$/.test(command)) {
        for (const [token, tokenValue] of Object.entries(tokens)) {
            if (used.has(token) && CMD_METACHARACTERS.test(tokenValue)) {
                throw new ProxyCommandRejectedError(`Refusing to run a .bat/.cmd ProxyCommand: the %${token} value contains a cmd.exe metacharacter`);
            }
        }
        command = `"${command}"`;
        args = args.map((arg) => arg.includes(' ') ? `"${arg}"` : arg);
        options = { shell: true, windowsHide: true, windowsVerbatimArguments: true };
    }
    return { command, args, options };
}

/** The ProxyCommand for the log: its arguments can carry tokens or credentials. */
export function redactedProxyCommandLine(command: string, args: readonly string[]): string {
    return `${command} (${args.length} argument(s) redacted)`;
}

/** The one thing teardown needs of an `SSHConnection`. */
export interface ClosableConnection {
    close(): Promise<void>;
}

/**
 * Which connections `dispose()` (and a retry's teardown) must close. A ProxyJump
 * chain connects hop[0] for real (TCP); each later hop, and the destination
 * connection sitting on top of the chain, is layered on via a forwarded-out
 * stream (`sock:` in the ssh2 config) — ending hop[0] tends to cascade down
 * through those interrupted streams, but that's an implicit transport side
 * effect, not something this resolver should rely on to close connections it
 * created. Close every one of them explicitly instead of only hop[0].
 *
 * Typed structurally (not as `SSHConnection`) so {@link teardownAttempt} — its
 * only consumer besides `dispose()` — stays unit-testable without ssh2.
 */
export function connectionsToClose(sshConnection: ClosableConnection | undefined, proxyConnections: readonly ClosableConnection[]): ClosableConnection[] {
    return [sshConnection, ...proxyConnections].filter((connection): connection is ClosableConnection => connection !== undefined);
}

/** Fork: how long the first connect of a window keeps retrying a transient network failure. */
const FIRST_CONNECT_RETRY_BUDGET_MS = 60_000;

/**
 * Fork: connect to the destination, retrying a transient network failure on a window's
 * first resolve. VS Code retries only reconnects; a failed attempt #1 left the window
 * broken until a manual reload — and it failed routinely when several remote windows were
 * restored at once after the PC woke (happy-eyeballs ETIMEDOUT in ~300 ms, ENOTFOUND while
 * DNS came up). A proxied connect rides a one-shot stream, so it is never retried here.
 */
export function connectDestination(
    connection: { connect(): Promise<unknown> },
    options: {
        resolveAttempt: number;
        proxied: boolean;
        onRetry: (err: unknown, delayMs: number) => void;
        /** False once the resolver released `connection` (a newer attempt, dispose), or the
         * user was asked something: never re-dial it, never ask the same thing over itself. */
        isCurrent: () => boolean;
    },
): Promise<unknown> {
    if (options.resolveAttempt !== 1 || options.proxied) {
        return connection.connect();
    }
    return retryTransient(() => connection.connect(), {
        budgetMs: FIRST_CONNECT_RETRY_BUDGET_MS,
        onRetry: options.onRetry,
        isCurrent: options.isCurrent,
    });
}

/**
 * One resolve attempt's disposable state, structurally typed — no ssh2, no
 * `child_process` — so the release order and failure-isolation below are unit
 * tested rather than only reachable through a live connection.
 */
export interface AttemptTeardown {
    /** Open tunnels. Emptied in place by `disposeAll`, so a retry neither
     * re-disposes them nor keeps growing the array. */
    readonly tunnels: vscode.Disposable[];
    /** The destination connection, if the attempt got that far. */
    readonly sshConnection: ClosableConnection | undefined;
    /** Every ProxyJump hop, in the order they were dialled. */
    readonly proxyConnections: readonly ClosableConnection[];
    /** The ProxyCommand child, if one was spawned. */
    readonly proxyCommandProcess: { kill(): unknown } | undefined;
}

/**
 * Release everything one resolve attempt allocated: tunnels first (they sit on
 * top of the connections), then every connection, then the ProxyCommand child
 * whose stdio the connections were riding on — outermost first, RAII order.
 *
 * Shared by `dispose()` and by the *start* of `resolve()`: one resolver instance
 * lives for the extension's lifetime and `resolve()` is re-entered on every
 * retry/reconnect, so without this each attempt silently abandoned the previous
 * attempt's authenticated connection, its listening local forwarding/SOCKS
 * servers, and its ProxyCommand child (`dispose()` only ever saw the *latest* of
 * each). A transient `installCodeServer` failure — TemporarilyNotAvailable, which
 * VS Code retries — leaked one full set per attempt, for the window's lifetime.
 *
 * Nothing here is allowed to throw: on the retry path a failure while releasing
 * attempt N-1 must neither abort attempt N nor strand the rest of attempt N-1's
 * handles. Every failure is reported through `onError` instead — which is also
 * why this doesn't let `disposeAll`'s deliberate rethrow escape.
 */
export function teardownAttempt(state: AttemptTeardown, onError: (message: string, err: unknown) => void): void {
    try {
        disposeAll(state.tunnels);
    } catch (err) {
        onError('Error disposing SSH tunnels', err);
    }
    for (const connection of connectionsToClose(state.sshConnection, state.proxyConnections)) {
        try {
            connection.close().catch((err) => onError('Error closing SSH connection', err));
        } catch (err) {
            onError('Error closing SSH connection', err);
        }
    }
    if (state.proxyCommandProcess) {
        try {
            state.proxyCommandProcess.kill();
        } catch (err) {
            onError('Error killing ProxyCommand process', err);
        }
    }
}

export class RemoteSSHResolver implements vscode.RemoteAuthorityResolver, vscode.Disposable {

    private proxyConnections: SSHConnection[] = [];
    private sshConnection: SSHConnection | undefined;
    /** Fork: the run of `resolve()` whose state the fields here hold — see {@link ResolveAttempt}. */
    private currentAttempt: ResolveAttempt | undefined;
    private proxyCommandProcess: cp.ChildProcessWithoutNullStreams | undefined;

    private socksTunnel: SSHTunnelConfig | undefined;
    private tunnels: TunnelInfo[] = [];
    private tmuxCapability: TmuxCapability | undefined;
    /** Remote OS as reported by the server install (`linux`/`macos`/`windows`), captured for
     * the terminal layer: VS Code keys `terminal.integrated.defaultProfile.<suffix>` off the
     * REMOTE platform, so writing that setting needs this, not the client's platform. */
    private remotePlatform: string | undefined;
    /** The `ssh-remote+…` authority this resolver was last asked to resolve — see
     * {@link getAuthority}. */
    private resolvedAuthority: string | undefined;
    /** Terminal environment variables this resolver has already contributed, so a
     * re-resolve rewrites only what changed (`common/envCollection.ts`). Survives across
     * resolve attempts because the resolver instance does. */
    private readonly appliedEnvVariables = new Map<string, string>();

    private labelFormatterDisposable: vscode.Disposable | undefined;
    /** Fork: verifies the host key of the destination and of every jump host. */
    private readonly hostKeys: HostKeyVerifier;

    /** Exposed for tmux terminal provider wiring — the SSH connection after resolve completes. */
    getSSHConnection(): SSHConnection | undefined {
        return this.sshConnection;
    }

    /** Exposed for tmux terminal provider wiring — the probe result after resolve completes. */
    /** Remote OS after resolve completes — see {@link defaultProfileSettingKey}. */
    getRemotePlatform(): string | undefined {
        return this.remotePlatform;
    }

    /** The full `ssh-remote+<encoded-host>` authority of this connection, for addressing the
     * remote filesystem (`vscode.Uri`). Set as soon as `resolve` is entered, so it is
     * available even while the connection is still coming up. */
    getAuthority(): string | undefined {
        return this.resolvedAuthority;
    }

    getTmuxCapability(): TmuxCapability | undefined {
        return this.tmuxCapability;
    }

    /** Callback invoked after successful resolve() to wire tmux terminal components.
     * Must not throw; resolution failures are handled before calling. */
    private onResolveSuccess?: (() => void);

    /** Register a callback to be invoked after resolve() succeeds. Used by extension.ts
     * to wire terminal provider/reaper after SSH connection + tmux capability are known. */
    onResolveSuccessfullyCompleted(callback: () => void): void {
        this.onResolveSuccess = callback;
    }

    constructor(
        readonly context: vscode.ExtensionContext,
        readonly logger: Log
    ) {
        this.hostKeys = new HostKeyVerifier(logger);
    }

    /**
     * Release whatever the *previous* resolve attempt allocated, before this one
     * allocates its own.
     *
     * Ordering matters and is deliberate: this runs at the very top of the resolve
     * body, before a single new connection/tunnel/child is assigned to a field, so
     * it can only ever see state from an earlier attempt — it can never tear down
     * what the current attempt is building. The one case it does cut short is a
     * *still-in-flight* earlier attempt (VS Code awaits our promise before
     * retrying, so this needs a caller that re-enters concurrently): that attempt's
     * connection dies under it, and it is no longer `currentAttempt`, so it stops at its
     * next step (`assertCurrent`) instead of storing its state over ours. Newest
     * attempt wins, deliberately — the alternative is the leak this exists to fix.
     *
     * A run that fails calls this for itself too: VS Code retries only some failures, and
     * the others left an authenticated connection, a proxy child and listening ports behind
     * in a window that would never use them.
     */
    private teardownPreviousAttempt(): void {
        teardownAttempt(
            {
                tunnels: this.tunnels,
                sshConnection: this.sshConnection,
                proxyConnections: this.proxyConnections,
                proxyCommandProcess: this.proxyCommandProcess,
            },
            this.reportTeardownError
        );
        this.currentAttempt = undefined;
        this.sshConnection = undefined;
        this.proxyConnections = [];
        this.proxyCommandProcess = undefined;
        // Not closed explicitly: the SOCKS tunnel belongs to `sshConnection` and
        // went down with it (`SSHConnection#close` closes its tunnels). Dropping
        // the reference stops `openTunnel` routing the next attempt's traffic
        // through a dead tunnel's port.
        this.socksTunnel = undefined;
    }

    private readonly reportTeardownError = (message: string, err: unknown): void => {
        this.logger.trace(`${message}: ${err instanceof Error ? err.message : String(err)}`);
    };

    resolve(authority: string, context: vscode.RemoteAuthorityResolverContext): Thenable<vscode.ResolverResult> {
        const { type, dest } = parseAuthority(authority);
        if (type !== REMOTE_SSH_AUTHORITY) {
            throw new Error(`Invalid authority type for SSH resolver: ${type}`);
        }

        this.logger.info(`Resolving ssh remote authority '${authority}' (attempt #${context.resolveAttempt})`);

        // Remember the authority VS Code is actually connected through. It is the only
        // first-hand source of it — `vscode.env.remoteName` gives just the type (`ssh-remote`),
        // and the workspace-folder URI is absent in an empty window — and the clipboard bridge
        // needs the full string to address the remote filesystem (`getAuthority`).
        this.resolvedAuthority = authority;

        const sshDest = SSHDestination.parseEncoded(dest);

        // It looks like default values are not loaded yet when resolving a remote,
        // so let's hardcode the default values here
        const remoteSSHconfig = vscode.workspace.getConfiguration('remote.SSH');
        const enableDynamicForwarding = remoteSSHconfig.get<boolean>('enableDynamicForwarding', true)!;
        const enableAgentForwarding = remoteSSHconfig.get<boolean>('enableAgentForwarding', true)!;
        const serverDownloadUrlTemplate = remoteSSHconfig.get<string>('serverDownloadUrlTemplate');
        const serverVersion = remoteSSHconfig.get<ServerVersion>('serverVersion', 'match');
        const defaultExtensions = remoteSSHconfig.get<string[]>('defaultExtensions', []);
        const remotePlatformMap = remoteSSHconfig.get<Record<string, string>>('remotePlatform', {});
        const remoteServerListenOnSocket = remoteSSHconfig.get<boolean>('remoteServerListenOnSocket', false)!;
        const connectTimeout = remoteSSHconfig.get<number>('connectTimeout', 60)!;
        const serverInstallPathMap = remoteSSHconfig.get<Record<string, string>>('serverInstallPath', {});

        return vscode.window.withProgress({
            title: `Setting up SSH Host ${sshDest.hostname}`,
            location: vscode.ProgressLocation.Notification,
            cancellable: false
        }, async () => {
            // Every attempt starts from a clean slate — see teardownPreviousAttempt().
            this.teardownPreviousAttempt();
            // Fork: this run may be overtaken at any `await` — see ResolveAttempt.
            const attempt: ResolveAttempt = { connections: [], isReconnect: context.resolveAttempt > 1, hostKeyRefused: undefined, linkLost: false };
            this.currentAttempt = attempt;
            const isCurrent = () => this.currentAttempt === attempt;
            const assertCurrent = () => {
                if (!isCurrent()) {
                    throw new AttemptOvertakenError();
                }
            };
            // Fork: retried on a window's first resolve (see `connectDestination`).
            const connect = (connection: SSHConnection, proxied: boolean, prompts: ConnectPrompts) => {
                attempt.connections.push(connection);
                prompts.connection = connection;
                return connectDestination(connection, {
                    resolveAttempt: context.resolveAttempt,
                    proxied,
                    isCurrent: () => isCurrent() && !prompts.asked && !attempt.hostKeyRefused,
                    onRetry: (err, delayMs) => this.logger.info(`SSH connect failed (${err instanceof Error ? err.message || err.name : String(err)}), retrying in ${delayMs / 1000}s`),
                }).catch((err: unknown) => { throw prompts.cancelled ? new LoginCancelledError() : err; });
            };
            try {
                // Fork: Include problems (a legacy comma-separated list) go to the log.
                const sshconfig = await SSHConfiguration.loadFromFS(undefined, (message) => this.logger.info(`SSH config: ${message}`));
                // Fork: a user/port written in the destination beats ssh_config, as in OpenSSH — see resolveTarget().
                const localUser = () => os.userInfo().username || '';
                const { config: sshHostConfig, hostName: sshHostName, user: sshUser, port: sshPort } = resolveTarget(sshDest, sshconfig, localUser);

                // Fork: whichever of ProxyJump/ProxyCommand comes first wins — see chooseProxy().
                // Fork: a jump host's own proxy is followed too — see resolveProxyChain().
                const { hops: proxyJumps, proxyCommand } = resolveProxyChain({ dest: sshDest, config: sshHostConfig }, (host, user) => sshconfig.getHostConfiguration(host, user), localUser);

                // Fork: `%` tokens in both, and what IdentityAgent may say besides a path — see identityTokens(), resolveAgentSocket().
                const sshTokens = identityTokens({ hostName: sshHostName, alias: sshDest.hostname, port: sshPort, user: sshUser, hostKeyAlias: sshHostConfig['HostKeyAlias'], jumpHost: proxyJumps[proxyJumps.length - 1]?.dest.hostname ?? '' });
                const sshAgentSock = resolveAgentSocket(sshHostConfig['IdentityAgent'], sshTokens);
                const sshHostKeyConfig = { ...sshHostConfig, UserKnownHostsFile: expandKnownHostsFiles(sshHostConfig['UserKnownHostsFile'], sshTokens) };
                // Fork: ssh2 throws when it is to forward an agent and has none; ssh just forwards nothing.
                const agentForward = enableAgentForwarding && !!sshAgentSock && (sshHostConfig['ForwardAgent'] || 'no').toLowerCase() === 'yes';
                const agent = agentForward ? new ssh2.OpenSSHAgent(sshAgentSock) : undefined;

                const preferredAuthentications = resolvePreferredAuthentications(sshHostConfig['PreferredAuthentications']);

                const identityFiles: string[] = ((sshHostConfig['IdentityFile'] as unknown as string[]) || []).map((file) => expandTokens(file, sshTokens));
                const identitiesOnly = (sshHostConfig['IdentitiesOnly'] || 'no').toLowerCase() === 'yes';
                const identityKeys = await gatherIdentityFiles(identityFiles, sshAgentSock, identitiesOnly, this.logger);

                // Create proxy jump connections if any. `none` cancels an inherited
                // proxy and must not be treated as a host/command — see isProxyDisabled().
                let proxyStream: ssh2.ClientChannel | stream.Duplex | undefined;
                if (proxyJumps.length) {
                    for (let i = 0; i < proxyJumps.length; i++) {
                        const { dest: proxy, config: proxyHostConfig } = proxyJumps[i];
                        // Fork: the hop's own user/host/port, never the destination's login — see resolveProxyJumpHop().
                        const { hostName: proxyHostName, user: proxyUser, port: proxyPort } = resolveProxyJumpHop(proxy, proxyHostConfig, localUser);
                        // Fork: and its own agent, keys and methods: a hop is a separate `ssh` to OpenSSH.
                        const proxyTokens = identityTokens({ hostName: proxyHostName, alias: proxy.hostname, port: proxyPort, user: proxyUser, hostKeyAlias: proxyHostConfig['HostKeyAlias'], jumpHost: proxyJumps[i - 1]?.dest.hostname ?? '' });
                        const proxyAgentSock = resolveAgentSocket(proxyHostConfig['IdentityAgent'], proxyTokens);
                        const proxyHostKeyConfig = { ...proxyHostConfig, UserKnownHostsFile: expandKnownHostsFiles(proxyHostConfig['UserKnownHostsFile'], proxyTokens) };

                        const proxyAgentForward = enableAgentForwarding && !!proxyAgentSock && (proxyHostConfig['ForwardAgent'] || 'no').toLowerCase() === 'yes';
                        const proxyAgent = proxyAgentForward ? new ssh2.OpenSSHAgent(proxyAgentSock) : undefined;

                        const proxyIdentityFiles: string[] = ((proxyHostConfig['IdentityFile'] as unknown as string[]) || []).map((file) => expandTokens(file, proxyTokens));
                        const proxyIdentitiesOnly = (proxyHostConfig['IdentitiesOnly'] || 'no').toLowerCase() === 'yes';
                        const proxyIdentityKeys = await gatherIdentityFiles(proxyIdentityFiles, proxyAgentSock, proxyIdentitiesOnly, this.logger);

                        const proxyPrompts = new ConnectPrompts();
                        const proxyAuthHandler = this.getSSHAuthHandler(proxyUser, proxyHostName, proxyIdentityKeys, resolvePreferredAuthentications(proxyHostConfig['PreferredAuthentications']), proxyAgentSock, proxyPrompts);
                        // Fork: ask for the host-key types already in known_hosts first.
                        const proxyAlgorithms = await this.hostKeys.preferredHostKeyAlgorithms(proxyHostName, proxyPort, proxyHostKeyConfig);
                        assertCurrent();
                        if (i === 0 && proxyCommand !== undefined) {
                            // No `await` from here to connect() — see spawnProxyCommand().
                            proxyStream = this.spawnProxyCommand(proxyCommand, { h: proxyHostName, n: proxy.hostname, p: proxyPort.toString(), r: proxyUser });
                        }
                        const proxied = proxyStream !== undefined;
                        const proxyConnection = new SSHConnection({
                            host: !proxyStream ? proxyHostName : undefined,
                            port: !proxyStream ? proxyPort : undefined,
                            sock: proxyStream,
                            username: proxyUser,
                            readyTimeout: connectTimeout * 1000,
                            // Fork: notice a half-dead hop instead of waiting on it forever.
                            ...keepaliveConfig(proxyHostConfig['ServerAliveInterval'], proxyHostConfig['ServerAliveCountMax']),
                            strictVendor: false,
                            ...proxyAlgorithms,
                            agentForward: proxyAgentForward,
                            agent: proxyAgent,
                            hostVerifier: this.hostKeys.buildHostVerifier(proxyHostName, proxyPort, proxyHostKeyConfig, attempt, proxyPrompts),
                            authHandler: (arg0, arg1, arg2) => (proxyAuthHandler(arg0, arg1, arg2 as NextAuth), undefined)
                        });
                        this.proxyConnections.push(proxyConnection);
                        // Fork: the first hop is dialled directly, so it is retried like a destination is.
                        await connect(proxyConnection, proxied, proxyPrompts);

                        const nextProxyJump = i < proxyJumps.length - 1 ? proxyJumps[i + 1] : undefined;
                        const destIP = nextProxyJump ? resolveHostName(nextProxyJump.config['HostName'], nextProxyJump.dest.hostname) : sshHostName;
                        const destPort = nextProxyJump ? resolveHopPort(nextProxyJump.config['Port'], nextProxyJump.dest.port) : sshPort;
                        // Fork: bounded — an unanswered channel open on a dead hop hung the connect.
                        proxyStream = await openProxyJumpStream(proxyConnection, destIP, destPort, connectTimeout * 1000);
                    }
                }

                // Create final shh connection
                const sshPrompts = new ConnectPrompts();
                const sshAuthHandler = this.getSSHAuthHandler(sshUser, sshHostName, identityKeys, preferredAuthentications, sshAgentSock, sshPrompts);
                // Fork: ask for the host-key types already in known_hosts first.
                const sshAlgorithms = await this.hostKeys.preferredHostKeyAlgorithms(sshHostName, sshPort, sshHostKeyConfig);
                assertCurrent();
                if (!proxyJumps.length && proxyCommand !== undefined) {
                    // No `await` from here to connect() — see spawnProxyCommand().
                    proxyStream = this.spawnProxyCommand(proxyCommand, { h: sshHostName, n: sshDest.hostname, p: sshPort.toString(), r: sshUser });
                }

                const destination = this.sshConnection = new SSHConnection({
                    host: !proxyStream ? sshHostName : undefined,
                    port: !proxyStream ? sshPort : undefined,
                    sock: proxyStream,
                    username: sshUser,
                    readyTimeout: connectTimeout * 1000,
                    // Fork: notice a half-dead link instead of waiting on it forever.
                    ...keepaliveConfig(sshHostConfig['ServerAliveInterval'], sshHostConfig['ServerAliveCountMax']),
                    strictVendor: false,
                    ...sshAlgorithms,
                    agentForward,
                    agent,
                    hostVerifier: this.hostKeys.buildHostVerifier(sshHostName, sshPort, sshHostKeyConfig, attempt, sshPrompts),
                    authHandler: (arg0, arg1, arg2) => (sshAuthHandler(arg0, arg1, arg2 as NextAuth), undefined),
                });
                await connect(destination, proxyStream !== undefined, sshPrompts);
                assertCurrent();
                destination.on('ssh:disconnect', () => { attempt.linkLost = true; });

                const envVariables: Record<string, string | null> = {};
                if (agentForward) {
                    envVariables['SSH_AUTH_SOCK'] = null;
                }

                // Find the custom install path for this hostname (supports wildcards)
                const customInstallPath = findServerInstallPath(sshDest.hostname, serverInstallPathMap);

                // Fork (upstream #241): names only in the log, the values may be secrets.
                const sentEnv = sendEnvVariables(sshHostConfig['SendEnv']);
                if (Object.keys(sentEnv).length) {
                    this.logger.trace(`SendEnv: ${Object.keys(sentEnv).join(', ')}`);
                }

                const installResult = await installCodeServer(
                    destination,
                    serverDownloadUrlTemplate,
                    serverVersion,
                    defaultExtensions,
                    Object.keys(envVariables),
                    remotePlatformMap[sshDest.hostname],
                    remoteServerListenOnSocket,
                    customInstallPath,
                    this.logger,
                    this.context.extensionPath,
                    sentEnv
                );

                // Probe for tmux capability on the remote
                assertCurrent();
                const tmuxCapability = await probeTmux(
                    (cmd) => destination.exec(cmd),
                    installResult.platform
                );
                assertCurrent();
                this.remotePlatform = installResult.platform;
                // Fork: a probe that got no answer says nothing new about the tmux it found before:
                // the running terminals are still on that one. Without its path and TMUX_TMPDIR
                // the terminal layer asks the default server, and reads "no such session" as gone.
                const { path, tmpdir } = this.tmuxCapability ?? {};
                this.tmuxCapability = tmuxCapability.reason === 'unreachable' ? { ...tmuxCapability, path, tmpdir } : tmuxCapability;
                if (!this.tmuxCapability.available) {
                    this.logger.info(`Persistent terminals unavailable: ${this.tmuxCapability.reason}`);
                }
                if (this.tmuxCapability.socketRecovered) {
                    // Fork: the tmux server had lost its socket; the probe restored it.
                    this.logger.info('Persistent terminals: restored the tmux server socket, which had been deleted');
                }
                if (this.tmuxCapability.otherServer) {
                    // Fork: terminals an older version started on a second tmux server.
                    this.logger.info(this.tmuxCapability.otherServer === 'followed'
                        ? 'Persistent terminals: found them on another tmux server of this user, working there'
                        : 'Persistent terminals: another tmux server of this user may hold some, but it is not clear which to use, staying on the default one');
                }

                for (const key of Object.keys(envVariables)) {
                    if (!isNullable(installResult[key])) {
                        envVariables[key] = String(installResult[key]);
                    }
                }

                // Update terminal env variables, but only where they actually changed.
                // A reconnect re-resolves the same socket path (it comes from the
                // already-running server), and re-writing it would mark every open terminal
                // stale — VS Code then offers to relaunch them, which for this fork's
                // tmux-backed terminals means discarding the session that survived the
                // reconnect in the first place. See `common/envCollection.ts`.
                const changedEnv = applyEnvCollection(
                    this.context.environmentVariableCollection,
                    this.appliedEnvVariables,
                    envVariables
                );
                if (changedEnv.length) {
                    this.logger.trace(`Terminal environment updated: ${changedEnv.join(', ')}`);
                }

                if (enableDynamicForwarding) {
                    const socksPort = await findRandomPort();
                    assertCurrent();
                    const socksTunnel = await destination.addTunnel({
                        name: `ssh_tunnel_socks_${socksPort}`,
                        localPort: socksPort,
                        socks: true
                    });
                    assertCurrent();
                    this.socksTunnel = socksTunnel;
                }

                const tunnelConfig = await this.openTunnel(0, installResult.listeningOn);
                if (!isCurrent()) {
                    // Nobody else knows about this listener.
                    tunnelConfig.dispose();
                    throw new AttemptOvertakenError();
                }
                this.tunnels.push(tunnelConfig);

                // Enable ports view
                // Fork: fire-and-forget — a context key never blocks resolving the authority.
                void vscode.commands.executeCommand('setContext', 'forwardedPortsViewEnabled', true);

                this.labelFormatterDisposable?.dispose();
                this.labelFormatterDisposable = vscode.workspace.registerResourceLabelFormatter({
                    scheme: 'vscode-remote',
                    authority: `${REMOTE_SSH_AUTHORITY}+*`,
                    formatting: {
                        label: '${path}',
                        separator: '/',
                        tildify: true,
                        workspaceSuffix: `SSH: ${sshDest.hostname}` + (sshDest.port && sshDest.port !== 22 ? `:${sshDest.port}` : '')
                    }
                });

                const resolvedResult: vscode.ResolverResult = new vscode.ResolvedAuthority('127.0.0.1', tunnelConfig.localPort, installResult.connectionToken);
                resolvedResult.extensionHostEnv = envVariables;

                // Trigger tmux wiring callback after successful resolution
                try {
                    this.onResolveSuccess?.();
                } catch (err) {
                    this.logger.trace(`onResolveSuccess callback failed: ${err instanceof Error ? err.message : String(err)}`);
                }

                return resolvedResult;
            } catch (e: unknown) {
                if (!isCurrent()) {
                    // Fork: overtaken. Whoever did that released what this run had stored; a
                    // step that was still in flight may have opened more on its connections
                    // since. Its failure is no news to the user: no dialog.
                    this.logger.info(`Connection attempt #${context.resolveAttempt} was replaced or cancelled`);
                    teardownAttempt({ tunnels: [], sshConnection: undefined, proxyConnections: attempt.connections, proxyCommandProcess: undefined }, this.reportTeardownError);
                    throw vscode.RemoteAuthorityResolverError.TemporarilyNotAvailable(new AttemptOvertakenError().message);
                }

                this.logger.error(`Error resolving authority`, redactedError(e));

                // Fork: release what this run built, now — see teardownPreviousAttempt(). Decide
                // first: closing the connection ourselves also reads as a lost link.
                const fatal = isFatalResolveError(e, attempt);
                this.teardownPreviousAttempt();

                // Initial connection
                if (context.resolveAttempt === 1) {
                    this.logger.show();

                    const closeRemote = 'Close Remote';
                    const retry = 'Retry';
                    const result = await vscode.window.showErrorMessage(`Could not establish connection to "${sshDest.hostname}"`, { modal: true, detail: connectFailureDetail(e) }, closeRemote, retry);
                    if (result === closeRemote) {
                        await vscode.commands.executeCommand('workbench.action.remote.close');
                    } else if (result === retry) {
                        await vscode.commands.executeCommand('workbench.action.reloadWindow');
                    }
                }

                if (fatal || !(e instanceof Error)) {
                    throw vscode.RemoteAuthorityResolverError.NotAvailable(redactSecrets(errorText(e)));
                } else {
                    // Fork: redacted — VS Code shows this message too.
                    throw vscode.RemoteAuthorityResolverError.TemporarilyNotAvailable(redactSecrets(e.message));
                }
            }
        });
    }

    /**
     * Fork: start a ProxyCommand and return the stream to connect over. Moved out of
     * `resolve()` because a jump host may need one too; argv construction is
     * buildProxyCommandSpawn() (unsafe-token and cmd.exe injection guards).
     *
     * The caller must reach connect() without another `await`. A proxy that failed to start,
     * or exited, while known_hosts was being read did so before ssh2 listened to the stream:
     * the connect then never settled, and now that SSHConnection refuses a dead stream the
     * user would still be told that instead of what went wrong with the proxy.
     */
    private spawnProxyCommand(value: string | string[], tokens: { h: string; n: string; p: string; r: string }): stream.Duplex {
        const { command: proxyCommand, args: proxyArgs, options } = buildProxyCommandSpawn(value, tokens);

        this.logger.trace(`Spawning ProxyCommand: ${redactedProxyCommandLine(proxyCommand, proxyArgs)}`);

        const child = cp.spawn(proxyCommand, proxyArgs, options);
        const proxyStream = stream.Duplex.from({ readable: child.stdout, writable: child.stdin });
        // A bad ProxyCommand binary (e.g. ENOENT) emits 'error' on the child process
        // asynchronously, after this synchronous setup has returned — left unhandled
        // that's an uncaught exception instead of the resolver's error dialog. Destroy
        // the sock so ssh2's Client (which already listens for 'error' on `sock`, see
        // node_modules/ssh2/lib/client.js) surfaces it through the normal
        // connect()-rejects-into-catch path in resolve(). The stream listener is a defensive
        // backstop against Duplex.from itself emitting 'error'.
        child.on('error', (err) => {
            this.logger.error(`ProxyCommand '${proxyCommand}' failed to start`, err);
            proxyStream.destroy(err);
        });
        // Fork: all ssh2 can say about a proxy that gave up is "Premature close".
        child.on('exit', (code, signal) => this.logger.info(`ProxyCommand exited (${signal ?? `code ${code}`})`));
        proxyStream.on('error', (err) => {
            this.logger.trace(`ProxyCommand stream error: ${err instanceof Error ? err.message : String(err)}`);
        });
        // stdio is piped (spawn's default) but only stdout/stdin are wired
        // up above; an unread stderr pipe fills at ~64KB and blocks the
        // child forever. Drain it — at trace level, since it's third-party
        // output — see drainProxyCommandStderr().
        drainProxyCommandStderr(child.stderr, (line) => this.logger.trace(`ProxyCommand stderr: ${line}`));
        this.proxyCommandProcess = child;
        return proxyStream;
    }

    private async openTunnel(localPort: number, remotePortOrSocketPath: number | string) {
        // Fork: this run's own, read before the first `await` — a newer run may replace the fields.
        const sshConnection = this.sshConnection;
        const socksTunnel = this.socksTunnel;
        localPort = localPort > 0 ? localPort : await findRandomPort();

        const disposables: vscode.Disposable[] = [];
        const remotePort = typeof remotePortOrSocketPath === 'number' ? remotePortOrSocketPath : undefined;
        const remoteSocketPath = typeof remotePortOrSocketPath === 'string' ? remotePortOrSocketPath : undefined;
        if (socksTunnel && remotePort) {
            const forwardingServer = await new Promise<net.Server>((resolve, reject) => {
                this.logger.trace(`Creating forwarding server ${localPort}(local) => ${socksTunnel.localPort!}(socks) => ${remotePort}(remote)`);
                const socksOptions: SocksClientOptions = {
                    proxy: {
                        host: '127.0.0.1',
                        port: socksTunnel.localPort!,
                        type: 5
                    },
                    command: 'connect',
                    destination: {
                        host: '127.0.0.1',
                        port: remotePort
                    }
                };
                const server: net.Server = net.createServer()
                    .on('error', reject)
                    // Fork: `net.Server` ignores the listener's return value; the body
                    // catches every failure itself, so the promise is safe to drop.
                    .on('connection', (socket: net.Socket) => void (async () => {
                        // Fork: from the start — a client that resets while the SOCKS
                        // handshake runs would otherwise raise an uncaught 'error'.
                        socket.on('error', () => socket.destroy());
                        try {
                            const socksConn = await SocksClient.createConnection(socksOptions);
                            if (socket.destroyed) {
                                // Fork: nobody is left to use, or end, the remote connection.
                                socksConn.socket.destroy();
                                return;
                            }
                            // An unhandled 'error' on either end of the pipe (e.g. ECONNRESET) would
                            // otherwise be an uncaught exception that kills the extension host.
                            // Destroy the counterpart so the pipe tears down cleanly instead.
                            socket.on('error', () => socksConn.socket.destroy());
                            socksConn.socket.on('error', () => socket.destroy());
                            socket.pipe(socksConn.socket);
                            socksConn.socket.pipe(socket);
                        } catch (error) {
                            // The SOCKS handshake failed, so this already-accepted client
                            // socket was never wired to anything — nothing else owns it. Left
                            // alone it stays open forever and the client just hangs. Destroy
                            // it, same as the equivalent path in `sshConnection.addTunnel`.
                            // Fork: one Info line — field logs show this only for a connection
                            // VS Code made on a link that had just died, which it recovers from.
                            this.logger.info(`SOCKS connection to 127.0.0.1:${remotePort} failed: ${error instanceof Error ? error.message : String(error)}`);
                            socket.destroy();
                        }
                    })())
                    .on('listening', () => resolve(server))
                    // Fork: loopback only (no host = every interface).
                    .listen(localPort, '127.0.0.1');
            });
            disposables.push({
                dispose: () => forwardingServer.close(() => {
                    this.logger.trace(`SOCKS forwading server closed`);
                }),
            });
        } else {
            this.logger.trace(`Opening tunnel ${localPort}(local) => ${remotePortOrSocketPath}(remote)`);
            const tunnelConfig = await sshConnection!.addTunnel({
                name: `ssh_tunnel_${localPort}_${remotePortOrSocketPath}`,
                remoteAddr: '127.0.0.1',
                remotePort,
                remoteSocketPath,
                localPort
            });
            disposables.push({
                dispose: () => {
                    // Fork: fire-and-forget — closing a named tunnel never rejects, and
                    // `dispose` is synchronous by contract.
                    void sshConnection?.closeTunnel(tunnelConfig.name);
                    this.logger.trace(`Tunnel ${tunnelConfig.name} closed`);
                }
            });
        }

        return new TunnelInfo(localPort, remotePortOrSocketPath, disposables);
    }

    private getSSHAuthHandler(sshUser: string, sshHostName: string, identityKeys: SSHKey[], preferredAuthentications: string[], sshAgentSock: string | undefined, userPrompts: ConnectPrompts) {
        let passwordRetryCount = PASSWORD_RETRY_COUNT;
        let keyboardRetryCount = PASSWORD_RETRY_COUNT;
        // Fork: set when the server let an agent key sign — see where it is read.
        let agentKeySigned = false;
        identityKeys = identityKeys.slice();
        return async (methodsLeft: string[] | null, _partialSuccess: boolean | null, callback: NextAuth) => {
            // ssh2 invokes this handler without awaiting it (it's a plain
            // callback-style API), so a throw/rejection anywhere below (e.g. the
            // identity file is deleted between the fileExists check and readFile,
            // or showInputBox rejects) would otherwise be an unhandled rejection
            // AND leave `callback` never called — ssh2 stalls until `readyTimeout`
            // instead of failing fast. This guarantees `callback(false)` ("try the
            // next auth method") always fires.
            try {
                if (methodsLeft === null) {
                    this.logger.info(`Trying no-auth authentication`);

                    return callback({
                        type: 'none',
                        username: sshUser,
                    });
                }
                if (agentKeySigned) {
                    // Fork: the server accepted the agent key and still wants more
                    // (`AuthenticationMethods publickey,password`). ssh2 records which methods
                    // are left only for the other auth types, so `methodsLeft` still says
                    // `publickey` and the second factor was never asked for. `none` makes the
                    // server repeat its list. Only then: each `none` counts towards MaxAuthTries.
                    agentKeySigned = false;
                    return callback({
                        type: 'none',
                        username: sshUser,
                    });
                }
                // Fork: in PreferredAuthentications order, as OpenSSH does; upstream only used it as a filter.
                const attemptsLeft: Record<string, number | undefined> = {
                    'publickey': identityKeys.length,
                    'password': passwordRetryCount,
                    'keyboard-interactive': keyboardRetryCount,
                };
                const method = preferredAuthentications.find((name) => methodsLeft.includes(name) && attemptsLeft[name]);
                if (method === 'publickey') {
                    const identityKey = identityKeys.shift()!;

                    this.logger.info(identityKey.parsedKey
                        ? `Trying publickey authentication: ${identityKey.filename} ${identityKey.parsedKey.type} SHA256:${identityKey.fingerprint}`
                        : `Trying publickey authentication: ${identityKey.filename} (encrypted, passphrase required)`);

                    if (identityKey.agentSupport) {
                        return callback({
                            type: 'agent',
                            username: sshUser,
                            agent: new class extends ssh2.OpenSSHAgent {
                                // Only return the current key
                                override getIdentities(callback: ssh2.IdentityCallback<ParsedKey>): void {
                                    // Invariant: agentSupport is only ever set alongside a resolved parsedKey (see identityFiles.ts).
                                    callback(undefined, [identityKey.parsedKey!]);
                                }
                                override sign(pubKey: ParsedKey, data: Buffer, options?: ssh2.SigningRequestOptions | ssh2.SignCallback, cb?: ssh2.SignCallback): boolean {
                                    const [request, done] = typeof options === 'function' ? [undefined, options] : [options, cb];
                                    return super.sign(pubKey, data, request, (err, signature) => {
                                        agentKeySigned = !err;
                                        done?.(err, signature);
                                    });
                                }
                            }(sshAgentSock!)
                        });
                    }
                    if (identityKey.isPrivate && identityKey.parsedKey) {
                        return callback({
                            type: 'publickey',
                            username: sshUser,
                            key: identityKey.parsedKey
                        });
                    }
                    if (!await fileExists(identityKey.filename)) {
                        // Try next identity file
                        return callback(null);
                    }

                    let keyBuffer: Buffer;
                    try {
                        keyBuffer = await fs.promises.readFile(identityKey.filename);
                    } catch (err) {
                        // Fork: readable `.pub`, unreadable key — one bad file must not end the
                        // whole authentication (the catch below does), other keys may work.
                        this.logger.info(`Skipping identity file ${identityKey.filename}: ${err instanceof Error ? err.message : String(err)}`);
                        return callback(null);
                    }
                    let result = ssh2.utils.parseKey(keyBuffer); // First try without passphrase
                    // Fork: every encrypted format (OpenSSH, legacy PEM, PPK) — see isPassphraseRequired().
                    if (isPassphraseRequired(result)) {
                        let passphraseRetryCount = PASSPHRASE_RETRY_COUNT;
                        while (result instanceof Error && passphraseRetryCount > 0) {
                            const passphrase = await userPrompts.ask(() => vscode.window.showInputBox({
                                title: `Enter passphrase for ${identityKey.filename}`,
                                password: true,
                                ignoreFocusOut: true
                            }));
                            if (!passphrase) {
                                break;
                            }
                            result = ssh2.utils.parseKey(keyBuffer, passphrase);
                            passphraseRetryCount--;
                        }
                    }
                    if (!result || result instanceof Error) {
                        // Try next identity file
                        return callback(null);
                    }

                    const key = Array.isArray(result) ? result[0] : result;
                    return callback({
                        type: 'publickey',
                        username: sshUser,
                        key
                    });
                }
                if (method === 'password') {
                    if (passwordRetryCount === PASSWORD_RETRY_COUNT) {
                        this.logger.info(`Trying password authentication`);
                    }

                    const password = await userPrompts.ask(() => vscode.window.showInputBox({
                        title: `Enter password for ${sshUser}@${sshHostName}`,
                        password: true,
                        ignoreFocusOut: true
                    }));
                    passwordRetryCount--;

                    if (!password) {
                        return userPrompts.cancel();
                    }
                    return callback({
                        type: 'password',
                        username: sshUser,
                        password
                    });
                }
                if (method === 'keyboard-interactive') {
                    if (keyboardRetryCount === PASSWORD_RETRY_COUNT) {
                        this.logger.info(`Trying keyboard-interactive authentication`);
                    }
                    // Fork: counted per attempt, not per round of prompts: a password and a code
                    // asked in two rounds used up two, and a server that refuses without asking
                    // anything used up none, so it was asked again without end.
                    keyboardRetryCount--;

                    return callback({
                        type: 'keyboard-interactive',
                        username: sshUser,
                        prompt: (_name, instructions, _instructionsLang, prompts, finish) => void (async () => {
                            // Same fire-and-forget hazard as the outer handler: ssh2 calls
                            // `prompt` without awaiting it, so a throw here (e.g.
                            // showInputBox rejecting) would otherwise leave `finish` never
                            // called and this keyboard-interactive attempt stalled until
                            // `readyTimeout`. Treat a failure like a user cancel.
                            try {
                                const responses: string[] = [];
                                for (const prompt of prompts) {
                                    const response = await userPrompts.ask(() => vscode.window.showInputBox({
                                        title: `(${sshUser}@${sshHostName}) ${prompt.prompt}`,
                                        // Fork: the server's own text, e.g. the challenge a code answers (RFC 4256 3.2: "SHOULD be displayed").
                                        prompt: instructions.trim() || undefined,
                                        password: !prompt.echo,
                                        ignoreFocusOut: true
                                    }));
                                    if (response === undefined) {
                                        return userPrompts.cancel();
                                    }
                                    responses.push(response);
                                }
                                finish(responses);
                            } catch (err) {
                                this.logger.error(`Keyboard-interactive prompt failed`, err);
                                userPrompts.cancel();
                            }
                        })()
                    });
                }

                callback(false);
            } catch (err) {
                this.logger.error(`SSH auth handler failed`, err);
                callback(false);
            }
        };
    }

    dispose() {
        // Same release step a retry performs, so the two can't drift apart.
        this.teardownPreviousAttempt();
        this.labelFormatterDisposable?.dispose();
    }
}
