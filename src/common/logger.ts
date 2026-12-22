import { isPrimitive, isRecord, isString } from '@zokugun/is-it-type';
import * as vscode from 'vscode';
import { inspect } from 'node:util';

export type LogLevel = 'Trace' | 'Info' | 'Error';

/**
 * Fork: one remembered log line. Entries are raw and NOT safe to show or copy on their own:
 * a message can name hosts, users and paths. Only `src/diagnostics.ts` may turn them into
 * output, through its allowlist.
 */
export interface LogEntry {
    /** `Date.now()` when it was logged. */
    readonly at: number;
    readonly level: LogLevel;
    /** The message as passed in, cut to {@link MAX_ENTRY_MESSAGE} characters. */
    readonly message: string;
    /** Only when the line's `data` was an Error; `code` only when it is a string. */
    readonly error?: { readonly name: string; readonly code?: string };
}

/** How many lines {@link Log.recent} remembers. */
const MAX_ENTRIES = 200;
/** The install script is logged whole once; that much text must not stay in memory. */
const MAX_ENTRY_MESSAGE = 500;

/** `vscode.LogLevel.Trace`, as a literal so a host without `env.logLevel` cannot throw here. */
const TRACE_LOG_LEVEL = 1;

export default class Log {
    private output: vscode.OutputChannel;
    private readonly entries: LogEntry[] = [];
    private disposed = false;

    constructor(name: string) {
        this.output = vscode.window.createOutputChannel(name);
    }

    /**
     * Fork: the last {@link MAX_ENTRIES} lines, oldest first, for the diagnostics command.
     * Includes Trace lines the log level kept out of the channel. Raw — see {@link LogEntry}.
     */
    public recent(): readonly LogEntry[] {
        return this.entries.slice();
    }

    public trace(message: string, data?: unknown): void {
        this.record('Trace', message, data);
        // Fork: a plain OutputChannel has no level of its own, so follow VS Code's
        // (`env.logLevel`, 1.74+; absent on older hosts, which keep the old always-on).
        const level = (vscode.env as { logLevel?: number }).logLevel;
        if (level !== undefined && level !== TRACE_LOG_LEVEL) {
            return;
        }
        this.write('Trace', message, data);
    }

    public info(message: string, data?: unknown): void {
        this.logLevel('Info', message, data);
    }

    public error(message: string, data?: unknown): void {
        this.logLevel('Error', message, data);
    }

    public logLevel(level: LogLevel, message: string, data?: unknown): void {
        this.record(level, message, data);
        this.write(level, message, data);
    }

    /**
     * Fork: remember a line. `data` is never kept, nor an Error's message or stack: they carry
     * command output and paths. Logging must not fail because of what it was given.
     */
    private record(level: LogLevel, message: string, data: unknown): void {
        try {
            const entry: LogEntry = { at: Date.now(), level, message: truncate(message) };
            this.entries.push(data instanceof Error ? { ...entry, error: describeError(data) } : entry);
            if (this.entries.length > MAX_ENTRIES) {
                this.entries.shift();
            }
        } catch {
            // A hostile getter or a non-string message: this line is lost, nothing else.
        }
    }

    private write(level: LogLevel, message: string, data: unknown): void {
        // Fork: VS Code throws on a write to a closed channel, and what is still winding down
        // when the window closes (a socket, a proxy's stderr) logs from event handlers.
        if (this.disposed) {
            return;
        }
        this.output.appendLine(`[${level}  - ${this.now()}] ${message}`);
        if (data) {
            this.output.appendLine(toString(data));
        }
    }

    private now(): string {
        const now = new Date();
        return padLeft(now.getUTCHours() + '', 2, '0')
            + ':' + padLeft(now.getUTCMinutes() + '', 2, '0')
            + ':' + padLeft(now.getUTCSeconds() + '', 2, '0') + '.' + padLeft(now.getUTCMilliseconds() + '', 3, '0');
    }

    public show() {
        this.output.show();
    }

    public dispose() {
        this.disposed = true;
        this.output.dispose();
    }
}

/**
 * The first {@link MAX_ENTRY_MESSAGE} characters as a string of their own: V8's `slice` only
 * points into the original, which would keep the whole install script alive for the cut.
 */
function truncate(message: string): string {
    return message.length <= MAX_ENTRY_MESSAGE
        ? message
        : Buffer.from(message.slice(0, MAX_ENTRY_MESSAGE), 'utf16le').toString('utf16le');
}

function describeError(error: Error): LogEntry['error'] {
    const { name: rawName, code } = error as { name: unknown; code?: unknown };
    const name = typeof rawName === 'string' ? rawName : 'Error';
    return typeof code === 'string' ? { name, code } : { name };
}

function padLeft(s: string, n: number, pad = ' ') {
    return pad.repeat(Math.max(0, n - s.length)) + s;
}

function toString(value: unknown): string {
    if (isPrimitive(value)) {
        return `${value}`;
    }
    else if (value instanceof Error) {
        return value.stack || value.message;
    }
    else if (isRecord(value)) {
        if (value.success === false && isString(value.message)) {
            return value.message;
        }
    }

    return inspect(value, { depth: null, compact: true, breakLength: Infinity });
}
