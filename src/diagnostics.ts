import type { LogEntry, LogLevel } from './common/logger';
import type { TmuxCapability } from './tmux/tmuxBootstrap';

// The text "Copy Diagnostics" puts on the clipboard, for a public issue. It is an allowlist, not
// a redaction: every word in it is written in this file, and every other thing is a number, a
// version, or one of a fixed set of values. Whatever does not fit is left out, never cleaned up
// and passed on. That is why nothing here takes a string from outside into the text.

/** What the report is made from. Taken as it comes: nothing here is trusted. */
export interface DiagnosticsFacts {
    readonly versions: {
        readonly extension: string;
        readonly editorName: string;
        readonly editor: string;
        /** `process.platform` / `process.arch` of this machine. */
        readonly platform: string;
        readonly arch: string;
    };
    readonly connected: boolean;
    readonly remotePlatform: string | undefined;
    /** `undefined`: the remote has not been asked yet. */
    readonly capability: Pick<TmuxCapability, 'available' | 'version' | 'reason' | 'path'> | undefined;
    readonly layerWired: boolean;
    /** `undefined` where there can be none; `onHost`/`roundTripMs` when the host did not answer. */
    readonly terminals: {
        readonly mapped: number;
        readonly open: number;
        readonly onHost: number | undefined;
        readonly roundTripMs: number | undefined;
    } | undefined;
    /** By name under `remote.SSH.`; only the ones in {@link SETTINGS} are reported. */
    readonly settings: { readonly [K in keyof typeof SETTINGS]?: unknown };
    /** Whose `terminal.integrated.defaultProfile.*` is in effect. */
    readonly defaultProfile: 'ours' | 'other' | 'unset';
    readonly log: readonly LogEntry[];
    /** `Date.now()`; log times are given relative to it. */
    readonly now: number;
}

const OTHER = 'other';

/** `value` if it is one of `allowed`, else "other". */
function oneOf(value: unknown, allowed: readonly string[]): string {
    return allowed.find(candidate => candidate === value) ?? OTHER;
}

function count(value: unknown): string {
    return typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value)) : OTHER;
}

/** A version of two or three numbers (four would be an IP address), with the letter or the
 * pre-release suffix that tmux and semver use. */
function version(value: unknown): string {
    return typeof value === 'string' && /^\d{1,6}(\.\d{1,6}){1,2}([a-z]|-(alpha|beta|rc|insider)(\.?\d{1,4})?)?$/.test(value) ? value : OTHER;
}

const boolean = (value: unknown): string => typeof value === 'boolean' ? String(value) : OTHER;

/** The settings reported, and how each value is read. */
const SETTINGS = {
    enabled: { key: 'tmux.enabled', read: (value: unknown) => oneOf(value, ['auto', 'on', 'off']) },
    handOff: { key: 'tmux.handOff', read: (value: unknown) => oneOf(value, ['auto', 'ask', 'never']) },
    historyLimit: { key: 'tmux.historyLimit', read: count },
    reapOnConnect: { key: 'tmux.reapOnConnect', read: boolean },
    orphanMaxAgeDays: { key: 'tmux.orphanMaxAgeDays', read: count },
    setDefaultProfile: { key: 'tmux.setDefaultProfile', read: boolean },
    awayNotice: { key: 'tmux.awayNotice', read: boolean },
    openInWindow: { key: 'openInWindow', read: (value: unknown) => oneOf(value, ['auto', 'current', 'new']) },
} as const;

/**
 * The log lines that may appear, as templates. A line counts only when ALL of it matches, and
 * what is printed is the template with these filled in:
 *  - `{n}` a number, `{rc}` an exit status;
 *  - `{a|b}` one of the words listed;
 *  - `{session}` a session name, printed as its slot only: the rest is a hash of the host and
 *    folder, which would confirm a guess at them;
 *  - `{error}` an error's text, printed as {@link errorKind};
 *  - `{...}` anything, printed as nothing but that.
 * test/diagnostics.test.ts checks that src/ still writes each of them.
 */
export const LOG_LINES: readonly string[] = [
    // Connecting.
    'Resolving ssh remote authority \'{...}\' (attempt #{n})',
    'Connection attempt #{n} was replaced or cancelled',
    'SSH connect failed ({error}), retrying in {seconds}s',
    'Error resolving authority',
    'Trying no-auth authentication',
    'Trying password authentication',
    'Trying keyboard-interactive authentication',
    'Trying publickey authentication: {...}',
    // Whether persistent terminals are on, and what became of setting them up.
    'Persistent terminals unavailable: {windows|not-installed|too-old|unreachable}',
    'Persistent terminals: restored the tmux server socket, which had been deleted',
    'Persistent terminals: the remote did not answer the capability check — plain shells for now, retrying on reconnect',
    'Persistent terminals: the remote did not answer in time — opening a plain shell for this terminal',
    'Persistent terminals: the host no longer seems to support them ({windows|not-installed|too-old}) — the open ones stay as they are',
    'Persistent terminals: close watch failed: {error}',
    'Persistent terminal settings changed -> {rewire|refresh|offer-cleanup|none}',
    'Persistent terminal housekeeping failed: {error}',
    'Away notice skipped: {error}',
    'Persistent terminals: the server runs one command at a time, so nothing watches for this window closing',
    'Terminal lifetime: KillUserProcesses={true|false|unknown} Linger={true|false|unknown} -> {at risk|ok}',
    'Tmux terminal layer wired successfully',
    'Tmux wiring failed: {error}',
    'Tmux wiring superseded before it registered anything',
    'Tmux wiring superseded during the default profile write',
    'Failed to initialize tmux provider: {error}',
    'Tmux provider refresh failed: {error}',
    'Tmux provider reconfigure failed: {error}',
    'Could not {set|clear} default tmux terminal profile: {error}',
    'Skipping default terminal profile write (remote.SSH.tmux.setDefaultProfile is false)',
    // The connect-time pass over this folder's terminals.
    'tmux reconcile: {n} slot(s) to resolve, {n} session(s) on remote',
    'tmux slot {n}: mapped={yes|no} open={yes|no} attached={yes|no} windows={n} owner={me|other|unknown} stale={yes|no} handOff={auto|ask|never} -> {restore-takeover|handoff-takeover|offer|restore|adopt|skip} ({...})',
    'tmux slot {n}: mapped={yes|no} open={yes|no} remote=none handOff={auto|ask|never} -> {restore-takeover|handoff-takeover|offer|restore|adopt|skip} ({...})',
    'tmux reconcile: slot {n} kept unconfirmed ({incompatible|unreachable|unknown|unconfirmed})',
    'tmux reconcile: mapping not saved: {error}',
    'tmux reconcile: retry failed: {error}',
    'tmux terminals: {n} to re-attach, {n} to reclaim, {n} to adopt, {n} to take over from an idle machine, {n} pruned',
    'tmux terminals: opened {n} session(s) VS Code did not restore',
    'tmux terminals: adopted {n} session(s) from the previous naming scheme',
    'tmux terminals: took over {n} session(s) from another machine at the user\'s request',
    'tmux terminals: could not reach the remote to take the terminals over',
    'tmux terminals: slot {n} was taken over by another machine — session kept, not re-attaching',
    'tmux housekeeping: {n} killed, {n} old sessions kept',
    // One terminal.
    'tmux terminal: new slot {n} ({session})',
    'tmux terminal: slot {n} claimed from the restore queue ({session})',
    'tmux terminal: slot {n} claimed by another machine first — trying the next',
    'tmux terminal: slot {n} closed ({window shutdown/reload|shell process exit|unknown})',
    'tmux terminal: slot {n} closed ({window shutdown/reload|shell process exit|unknown}) — session kept',
    'tmux terminal: slot {n} closed by the user — killing {session}',
    'tmux terminal: slot {n} — session ended',
    'tmux terminal: slot {n} — session kept',
    'tmux terminal: slot {n} failed to open: {error}',
    'tmux list-sessions failed (rc {rc}): {error}',
    'tmux reaper: list-sessions failed: {error}',
];

/** Longest a remembered line can be before the logger cuts it (`common/logger.ts`). */
const CUT_LENGTH = 500;
const MAX_LOG_LINES = 40;

/** Codes and class names that say what kind of failure it was, and nothing about where. */
const ERROR_KINDS = [
    'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH',
    'ENETDOWN', 'EPIPE', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EACCES', 'EPERM', 'ENOENT', 'EEXIST', 'EISDIR', 'ENOTDIR', 'EMFILE', 'ENOSPC',
    'EROFS', 'EINVAL', 'DeadlineError', 'ServerInstallError', 'ProxyCommandRejectedError', 'ProxyJumpLoopError', 'TypeError', 'RangeError',
    'SyntaxError', 'AbortError', 'AggregateError',
];

/** Whole error texts of our own, with no more in them than they say. */
const ERROR_TEXTS = [
    /^SSH connection is closed$/,
    /^SSH connection is not available$/,
    /^(tmux command|tmux probe|reading the workspace settings|the look at what changed|the default terminal profile write|the remote command) did not finish within \d{1,7}ms$/,
];

/** What may be said of an error's text: one of our own messages, else the known code in it. */
function errorKind(text: string): string {
    if (ERROR_TEXTS.some(known => known.test(text))) {
        return text;
    }
    return ERROR_KINDS.find(kind => new RegExp(`(?<![\\w.-])${kind}(?![\\w.-])`).test(text)) ?? '(details withheld)';
}

interface Placeholder {
    readonly pattern: string;
    render(text: string): string;
}

const asIs = (text: string): string => text;
const PLACEHOLDERS: Readonly<Record<string, Placeholder>> = {
    n: { pattern: '\\d{1,10}', render: asIs },
    rc: { pattern: '\\d{1,3}|unknown', render: asIs },
    seconds: { pattern: '\\d{1,6}(?:\\.\\d{1,3})?', render: asIs },
    session: { pattern: 'code-[0-9a-f]+-\\d{1,6}', render: name => `…-${name.slice(name.lastIndexOf('-') + 1)}` },
    error: { pattern: '.*', render: errorKind },
    '...': { pattern: '.*', render: () => '…' },
};

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** A template as a function from a log line to what may be printed of it, if it matches. */
function compile(template: string): (message: string) => string | undefined {
    const parts = template.split(/\{([^}]*)\}/); // literal, placeholder, literal, …
    const placeholders = parts.filter((_, i) => i % 2 === 1).map((name): Placeholder =>
        PLACEHOLDERS[name] ?? { pattern: name.split('|').map(escapeRegExp).join('|'), render: asIs });
    const literals = parts.filter((_, i) => i % 2 === 0);
    const pattern = new RegExp(`^${literals.map((literal, i) =>
        escapeRegExp(literal) + (i < placeholders.length ? `(${placeholders[i].pattern})` : '')).join('')}$`);
    return message => {
        const match = pattern.exec(message);
        return match
            ? literals.map((literal, i) => literal + (i < placeholders.length ? placeholders[i].render(match[i + 1]) : '')).join('')
            : undefined;
    };
}

const RENDERERS = LOG_LINES.map(compile);

/** What may be printed of `entry`, or `undefined` to withhold it. */
function renderLogLine(entry: LogEntry): string | undefined {
    if (entry.message.length >= CUT_LENGTH) {
        return undefined;
    }
    for (const render of RENDERERS) {
        const text = render(entry.message);
        if (text !== undefined) {
            return entry.error ? `${text}: ${errorName(entry.error)}` : text;
        }
    }
    return undefined;
}

function errorName(error: NonNullable<LogEntry['error']>): string {
    return ERROR_KINDS.find(kind => kind === error.code) ?? ERROR_KINDS.find(kind => kind === error.name) ?? OTHER;
}

const LEVELS: readonly LogLevel[] = ['Trace', 'Info', 'Error'];

function logSection(log: readonly LogEntry[], now: number): string[] {
    const rendered = log.map(entry => ({ entry, text: renderLogLine(entry) }));
    const shown = rendered.filter(({ text }) => text !== undefined).slice(-MAX_LOG_LINES);
    const lines = shown.map(({ entry, text }) =>
        `-${((now - entry.at) / 1000).toFixed(1)} ${oneOf(entry.level, LEVELS).padEnd(5)} ${text}`);

    const withheld = rendered.length - shown.length;
    if (withheld > 0) {
        const kinds = new Map<string, number>();
        for (const { entry, text } of rendered) {
            if (text === undefined && entry.error) {
                const kind = errorName(entry.error);
                kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
            }
        }
        const errors = [...kinds].map(([kind, times]) => times === 1 ? kind : `${kind} (${times})`).join(', ');
        lines.push(`${withheld} other ${withheld === 1 ? 'line' : 'lines'} withheld${errors ? `; errors among them: ${errors}` : ''}`);
    }
    return lines;
}

function persistentTerminalsLine({ capability, layerWired }: DiagnosticsFacts): string {
    const state = layerWired ? 'on' : 'off';
    if (!capability) {
        return `${state}; the remote has not been checked`;
    }
    return capability.available
        ? `${state}; tmux ${version(capability.version)}`
        : `${state}; not available (${oneOf(capability.reason, ['windows', 'not-installed', 'too-old', 'unreachable'])})`;
}

function terminalsLine({ mapped, open, onHost, roundTripMs }: NonNullable<DiagnosticsFacts['terminals']>): string {
    const here = `${count(mapped)} remembered, ${count(open)} open`;
    return onHost === undefined
        ? `${here}; the host did not answer`
        : `${here}, ${count(onHost)} on the host; round trip ${count(roundTripMs)} ms`;
}

/** The report, as plain text. */
export function buildDiagnostics(facts: DiagnosticsFacts): string {
    const { versions, settings } = facts;
    const editor = oneOf(versions.editorName, ['VSCodium', 'VSCodium - Insiders', 'Visual Studio Code', 'Visual Studio Code - Insiders', 'Code - OSS']);
    const platform = oneOf(versions.platform, ['linux', 'darwin', 'win32', 'freebsd']);
    const arch = oneOf(versions.arch, ['x64', 'arm64', 'arm', 'ia32', 'riscv64', 'ppc64', 's390x', 'loong64']);
    const remote = oneOf(facts.remotePlatform, ['linux', 'macos', 'darwin', 'windows', 'freebsd', 'openbsd', 'netbsd', 'dragonfly', 'alpine']);
    return [
        'Remote-SSH diagnostics',
        '',
        `Extension: ${version(versions.extension)}`,
        `Editor: ${editor} ${version(versions.editor)} on ${platform} ${arch}`,
        `Remote: ${facts.connected ? `${remote}, connected` : 'not connected'}`,
        `Persistent terminals: ${persistentTerminalsLine(facts)}`,
        ...(facts.terminals ? [`Terminals: ${terminalsLine(facts.terminals)}`] : []),
        `Default terminal profile: ${oneOf(facts.defaultProfile, ['ours', 'unset'])}`,
        '',
        ...Object.entries(SETTINGS).map(([name, { key, read }]) => `remote.SSH.${key}: ${read(settings[name as keyof typeof SETTINGS])}`),
        '',
        'Log, in seconds before this report:',
        ...logSection(facts.log, facts.now),
        '',
    ].join('\n');
}
