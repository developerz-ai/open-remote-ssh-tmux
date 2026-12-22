import { errorText } from './common/errorText';
import { redactSecrets, ServerInstallError } from './serverSetup';
import { KnownHostsConfigError, ProxyJumpLoopError } from './ssh/connectTarget';
import type SSHConnection from './ssh/sshConnection';

// Fork: how a run of `resolve()` can fail, whether VS Code should try again, and what the user
// and the log are told about it.

/** A ProxyCommand refused before spawning; not retryable (the config will not change). */
export class ProxyCommandRejectedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ProxyCommandRejectedError';
    }
}

/**
 * Fork: what one run of `resolve()` remembers until it settles. The resolver holds the
 * newest; an older one has been overtaken by it, or by `dispose()`.
 */
export interface ResolveAttempt {
    /** Everything this run dialled. */
    readonly connections: SSHConnection[];
    /** VS Code is reconnecting a window that was connected before. */
    readonly isReconnect: boolean;
    /** A host key was refused: for good (changed, revoked, declined by the user), or for now —
     * changed, on a reconnect: see {@link isFatalResolveError}. */
    hostKeyRefused: 'for good' | 'for now' | undefined;
    /** The connection to the destination was up, and then lost. */
    linkLost: boolean;
}

/** Fork: thrown inside a run that has been overtaken, to stop it. Never reaches the user. */
export class AttemptOvertakenError extends Error {
    constructor() {
        super('This connection attempt was replaced by a newer one, or the window is closing');
        this.name = 'AttemptOvertakenError';
    }
}

/**
 * Fork: whether VS Code should stop retrying (`NotAvailable`: "Cannot reconnect. Please
 * reload the window") rather than try again by itself.
 *
 * A refused host key is final, with one exception: a host whose key changed while the window
 * was away. A laptop that wakes before its VPN can reach another machine under the same name,
 * and must come back by itself once the right one answers. Nothing is accepted meanwhile:
 * each try is refused before authentication, and a host on file is never asked about.
 *
 * A failed install is final unless the link dropped under it — the script's output is then
 * cut short and reads as a broken install, but nothing is wrong with the server.
 */
export function isFatalResolveError(e: unknown, attempt: Readonly<Pick<ResolveAttempt, 'hostKeyRefused' | 'linkLost'>>): boolean {
    if (attempt.hostKeyRefused) {
        return attempt.hostKeyRefused === 'for good';
    }
    if (e instanceof ServerInstallError) {
        return !attempt.linkLost;
    }
    return e instanceof ProxyCommandRejectedError || e instanceof ProxyJumpLoopError || e instanceof KnownHostsConfigError || !(e instanceof Error);
}

/** Fork: `e` for the log, which gets pasted into bug reports: the full text, minus secrets. */
export function redactedError(e: unknown): unknown {
    if (!(e instanceof Error) || !e.stack || redactSecrets(e.stack) === e.stack) {
        return e;
    }
    return Object.assign(new Error(redactSecrets(e.message)), { name: e.name, code: (e as { code?: unknown }).code, stack: redactSecrets(e.stack) });
}

/** Fork: longest reason the "Could not establish connection" dialog shows; the log has it all. */
const MAX_FAILURE_DETAIL = 300;
// A connection token outside the syntax redactSecrets() knows: a UUID, or hex as long as one.
const BARE_TOKEN = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{32,}\b/gi;

/**
 * Fork: why a connect failed, in one line for the dialog. The messages come from us, Node and
 * ssh2, with at most a line of the install script's output in them — all but one: the text of
 * an SSH disconnect (the only error with a numeric `code`) is written by the server, perhaps
 * before its host key was verified, and must not speak to the user in our name.
 *
 * Secrets are taken out before the text is cut: half a token no longer looks like one.
 */
export function connectFailureDetail(e: unknown): string {
    const { code } = Object(e) as { code?: unknown };
    if (typeof code === 'number') {
        return `The SSH server ended the connection (reason ${code}). Its message is in the Remote - SSH log.`;
    }
    const lines = redactSecrets(e === undefined ? '' : errorText(e)).replace(BARE_TOKEN, '<redacted>').split(/[\r\n]+/);
    const line = lines.map((text) => text.replace(/\p{C}+/gu, ' ').trim()).find((text) => !!text)
        ?? (typeof code === 'string' ? code : 'The Remote - SSH log has the details.');
    return line.length > MAX_FAILURE_DETAIL ? `${line.slice(0, MAX_FAILURE_DETAIL - 1)}…` : line;
}
