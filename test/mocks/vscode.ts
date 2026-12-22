// Minimal stand-in for the `vscode` module, aliased in via `vitest.config.mts`.
// The real module only exists inside the extension host, so unit tests that pull
// in production code (which does `import * as vscode from 'vscode'`) need this
// stub. Keep it small: add surface here only when a module under test needs it.

export const version = '1.70.2';

/** Every URL handed to `env.openExternal`. */
export const openedUrls: unknown[] = [];

/** What `env.clipboard.writeText` was given, newest last. */
export const clipboardTexts: string[] = [];

export const env: { appRoot: string; appName: string; clipboard: { writeText(text: string): Promise<void> }; machineId: string; remoteName?: string; remoteAuthority?: string; openExternal(target: unknown): Promise<boolean> } = {
    appRoot: '/vscode/appRoot',
    appName: 'VSCodium',
    clipboard: {
        writeText(text: string): Promise<void> {
            clipboardTexts.push(text);
            return Promise.resolve();
        },
    },
    machineId: 'test-machine-id',
    // Undefined models a local window; a test sets these to model a remote one.
    remoteName: undefined,
    remoteAuthority: undefined,
    openExternal(target: unknown): Promise<boolean> {
        openedUrls.push(target);
        return Promise.resolve(true);
    },
};

/**
 * Values a test can seed to simulate user/workspace configuration. Keys are the
 * fully-qualified setting id (e.g. `remote.SSH.serverValidation`). Anything not
 * present resolves to the caller-provided default, mirroring real `vscode`.
 */
export const configOverrides = new Map<string, unknown>();

/**
 * Per-setting `inspect()` scope values a test can seed to model *where* a user's choice
 * lives — User/Global (`globalValue`; in a remote window this also reflects the remote
 * user settings), Workspace, or folder. Keyed by fully-qualified id; an unseeded id
 * inspects as "nothing set at any scope".
 */
export const inspectOverrides = new Map<string, { globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown }>();

/**
 * Every `config.update(...)` call, recorded as `(id, value, target)` so a test can assert
 * what — and whether — the extension wrote, and at which scope.
 */
export const updateCalls: { id: string; value: unknown; target: unknown }[] = [];

/** What the next `config.update(...)` calls settle with. Unset: they resolve at once. A test
 * sets `result` to hold a write open (the remote settings file not written yet) or fail it. */
export const updateControl: { result?: () => Promise<void> } = {};

/** Mirror of `vscode.ConfigurationTarget` (values match the real enum) — the default-profile
 * write targets `Workspace`; exposed so a test can assert the scope. */
export enum ConfigurationTarget {
    Global = 1,
    Workspace = 2,
    WorkspaceFolder = 3,
}

class MockWorkspaceConfiguration {
    public constructor(private readonly section: string | undefined) {}

    public get<T>(key: string, defaultValue?: T): T | undefined {
        const id = this.section ? `${this.section}.${key}` : key;
        return configOverrides.has(id) ? (configOverrides.get(id) as T) : defaultValue;
    }

    public inspect<T>(key: string): { key: string; globalValue?: T; workspaceValue?: T; workspaceFolderValue?: T } {
        const id = this.section ? `${this.section}.${key}` : key;
        const seeded = inspectOverrides.get(id) ?? {};
        return {
            key: id,
            globalValue: seeded.globalValue as T | undefined,
            workspaceValue: seeded.workspaceValue as T | undefined,
            workspaceFolderValue: seeded.workspaceFolderValue as T | undefined,
        };
    }

    public update(key: string, value: unknown, target?: unknown): Promise<void> {
        const id = this.section ? `${this.section}.${key}` : key;
        updateCalls.push({ id, value, target });
        return updateControl.result ? updateControl.result() : Promise.resolve();
    }
}

/**
 * The subset of `vscode.Uri` the remote-location reader inspects (scheme /
 * authority / path only). A test seeds these onto `workspace` to model the open
 * workspace; production derives the remote host + path from them.
 */
export interface UriLike {
    scheme: string;
    authority: string;
    path: string;
}

/** `vscode.Uri.from` / `joinPath` / `file` — the components are all a test inspects, so they
 * are the "Uri" (`fsPath` only for a local file, as production reads it there). */
export const Uri = {
    from(components: UriLike): UriLike {
        return { ...components };
    },
    joinPath(base: UriLike, ...segments: string[]): UriLike {
        return { ...base, path: [base.path.replace(/\/$/, ''), ...segments].join('/') };
    },
    parse(value: string): string {
        return value;
    },
    file(fsPath: string): UriLike & { fsPath: string } {
        return { scheme: 'file', authority: '', path: fsPath, fsPath };
    },
};

/** Mirror of `vscode.FileSystemError` — production tells "no such file" by its `code`. */
export class FileSystemError extends Error {
    public constructor(message: string, public readonly code: string) {
        super(message);
    }

    public static FileNotFound(message = 'file not found'): FileSystemError {
        return new FileSystemError(message, 'FileNotFound');
    }
}

/** Mirror of `vscode.FileType` (values match the real enum). */
export enum FileType {
    Unknown = 0,
    File = 1,
    Directory = 2,
    SymbolicLink = 64,
}

/** Paths `workspace.fs.stat` reports as missing; every other one is a directory. */
export const missingPaths = new Set<string>();

/** Files `workspace.fs` can read, by path. Anything else is "file not found". */
export const remoteFiles = new Map<string, string>();

/** What `workspace.fs` calls wait on / fail with first. Unset: the remote answers at once. */
export const remoteFsControl: { before?: () => Promise<void> } = {};

/** A tiny event: `fire` calls every listener; the returned disposable unsubscribes. */
class MockEvent<T> {
    private readonly listeners = new Set<Listener<T>>();

    public readonly event = (listener: Listener<T>): { dispose(): void } => {
        this.listeners.add(listener);
        return { dispose: () => void this.listeners.delete(listener) };
    };

    public fire(value: T): void {
        for (const listener of [...this.listeners]) {
            listener(value);
        }
    }

    /** How many listeners are subscribed right now. */
    public get size(): number {
        return this.listeners.size;
    }
}

type Listener<T> = (value: T) => void;

/** `vscode.EventEmitter` — the tree view owns one. */
export class EventEmitter<T> extends MockEvent<T> {
    public dispose(): void {
        // no-op: the listeners go with the test.
    }
}

/** The workspace events production subscribes to at activation; a test may `fire` them. */
export const workspaceEvents = {
    configuration: new MockEvent<{ affectsConfiguration(section: string): boolean }>(),
    folders: new MockEvent<unknown>(),
    saved: new MockEvent<unknown>(),
};

/** `vscode.RelativePattern` — carries its parts, like the real one. */
export class RelativePattern {
    public constructor(public readonly baseUri: UriLike, public readonly pattern: string) {}
}

/** Every file watcher production created, newest last — a test fires its events. */
export const fileWatchers: MockFileSystemWatcher[] = [];

export class MockFileSystemWatcher {
    public disposed = false;
    public readonly changed = new MockEvent<unknown>();
    public readonly created = new MockEvent<unknown>();
    public readonly deleted = new MockEvent<unknown>();
    public readonly onDidChange = this.changed.event;
    public readonly onDidCreate = this.created.event;
    public readonly onDidDelete = this.deleted.event;

    public constructor(public readonly pattern: unknown) {}

    public dispose(): void {
        this.disposed = true;
    }
}

/** The terminal events production subscribes to; a test fires them. */
export const terminalEvents = {
    opened: new MockEvent<unknown>(),
    closed: new MockEvent<unknown>(),
};

/** What production has registered with the editor and not released again. */
export const registered = {
    commands: new Map<string, (...args: unknown[]) => unknown>(),
    profileProviders: new Map<string, unknown>(),
    resolvers: new Map<string, unknown>(),
    treeViews: new Set<string>(),
};

/** Forget every registration (each test activates from a clean editor). */
export function clearRegistered(): void {
    registered.commands.clear();
    registered.profileProviders.clear();
    registered.resolvers.clear();
    registered.treeViews.clear();
}

async function readRemoteFile(uri: UriLike): Promise<Uint8Array> {
    await remoteFsControl.before?.();
    const text = remoteFiles.get(uri.path);
    if (text === undefined) {
        throw FileSystemError.FileNotFound(uri.path);
    }
    return new TextEncoder().encode(text);
}

async function statRemote(uri: UriLike): Promise<{ type: FileType }> {
    await remoteFsControl.before?.();
    if (missingPaths.has(uri.path)) {
        throw FileSystemError.FileNotFound(uri.path);
    }
    return { type: remoteFiles.has(uri.path) ? FileType.File : FileType.Directory };
}

/** Every text document production opened or showed, newest last. */
export const openedDocuments: { content?: string }[] = [];

export const workspace: {
    openTextDocument(options: { content?: string }): Promise<{ content?: string }>;
    workspaceFile?: UriLike;
    workspaceFolders?: { uri: UriLike }[];
    getConfiguration(section?: string): MockWorkspaceConfiguration;
    fs: { stat(uri: UriLike): Promise<unknown>; readFile(uri: UriLike): Promise<Uint8Array> };
    onDidChangeConfiguration: MockEvent<{ affectsConfiguration(section: string): boolean }>['event'];
    onDidChangeWorkspaceFolders: MockEvent<unknown>['event'];
    onDidSaveTextDocument: MockEvent<unknown>['event'];
    createFileSystemWatcher(pattern: unknown): MockFileSystemWatcher;
    registerRemoteAuthorityResolver(authorityPrefix: string, resolver: unknown): { dispose(): void };
} = {
    // Undefined models "no workspace open"; a test overwrites these per case.
    // (`workspaceFolders` is `undefined` with nothing open but an EMPTY ARRAY for
    // an empty-folder workspace — the case that must not crash `activate()`.)
    workspaceFile: undefined,
    workspaceFolders: undefined,
    getConfiguration(section?: string): MockWorkspaceConfiguration {
        return new MockWorkspaceConfiguration(section);
    },
    openTextDocument(options: { content?: string }): Promise<{ content?: string }> {
        return Promise.resolve(options);
    },
    fs: {
        stat: statRemote,
        readFile: readRemoteFile,
    },
    onDidChangeConfiguration: workspaceEvents.configuration.event,
    onDidChangeWorkspaceFolders: workspaceEvents.folders.event,
    onDidSaveTextDocument: workspaceEvents.saved.event,
    createFileSystemWatcher(pattern: unknown): MockFileSystemWatcher {
        const watcher = new MockFileSystemWatcher(pattern);
        fileWatchers.push(watcher);
        return watcher;
    },
    registerRemoteAuthorityResolver(authorityPrefix: string, resolver: unknown): { dispose(): void } {
        registered.resolvers.set(authorityPrefix, resolver);
        return { dispose: () => void registered.resolvers.delete(authorityPrefix) };
    },
};

/** Every output channel production created, newest last. */
export const outputChannels: MockOutputChannel[] = [];

class MockOutputChannel {
    public readonly name: string;
    public readonly lines: string[] = [];
    private disposed = false;

    public constructor(channelName: string) {
        this.name = channelName;
    }

    public append(value: string): void {
        this.lines.push(value);
    }

    /** Throws once disposed, like the real channel ("Channel has been closed"). */
    public appendLine(value: string): void {
        if (this.disposed) {
            throw new Error('Channel has been closed');
        }
        this.lines.push(value);
    }

    public clear(): void {
        this.lines.length = 0;
    }

    public show(): void {
        // no-op: nothing to reveal in a headless test.
    }

    public hide(): void {
        // no-op.
    }

    public dispose(): void {
        this.disposed = true;
    }
}

/**
 * Seedable return value for `window.showWarningMessage` — a test sets this to the
 * button label it wants the simulated user to click (or leaves it `undefined` to
 * model dismiss/cancel). Mirrors the real API returning the chosen item.
 */
export const messageResponses: { warning: unknown; information: unknown } = { warning: undefined, information: undefined };

/** Messages surfaced via the `window.show*Message` APIs, recorded (message + items)
 * per call so a test can assert what — and whether — a dialog was shown. */
export const shownMessages: { warning: unknown[][]; information: unknown[][]; error: unknown[][] } = { warning: [], information: [], error: [] };

/** Seedable return value for `window.showInputBox` — a test sets this to the string
 * the simulated user typed (or leaves it `undefined` to model dismiss/Escape). */
export const inputBoxResponses: { value: string | undefined } = { value: undefined };

/** Every `window.showInputBox(options)` call, recorded so a test can exercise the
 * options' own `validateInput`, matching how the real UI would reject bad input
 * before the value is even returned to the caller. */
export const shownInputBoxes: { title?: string; validateInput?: (value: string) => string | undefined | null }[] = [];

/** Mirror of `vscode.QuickPickItemKind` (values match the real enum). */
export enum QuickPickItemKind {
    Separator = -1,
    Default = 0,
}

/**
 * Stand-in for `vscode.QuickPick`: holds the properties production sets, and lets a test
 * play the user — `type(value)` (fires `onDidChangeValue`), `accept(item?)` (selects, then
 * fires `onDidAccept`), `hide()` (Escape).
 */
export class MockQuickPick<T> {
    public title: string | undefined;
    public placeholder: string | undefined;
    public matchOnDescription = false;
    public items: readonly T[] = [];
    public selectedItems: readonly T[] = [];
    public activeItems: readonly T[] = [];
    public value = '';
    public shown = false;
    public disposed = false;

    private readonly changeValue = new MockEvent<string>();
    private readonly didAccept = new MockEvent<void>();
    private readonly didHide = new MockEvent<void>();
    public readonly onDidChangeValue = this.changeValue.event;
    public readonly onDidAccept = this.didAccept.event;
    public readonly onDidHide = this.didHide.event;

    public show(): void {
        this.shown = true;
    }

    public hide(): void {
        if (this.shown) {
            this.shown = false;
            this.didHide.fire();
        }
    }

    public dispose(): void {
        this.disposed = true;
    }

    public type(value: string): void {
        this.value = value;
        this.changeValue.fire(value);
    }

    public accept(item?: T): void {
        this.selectedItems = item ? [item] : [];
        this.didAccept.fire();
    }
}

/** Every quick pick production created, newest last — a test drives `.at(-1)`. */
export const createdQuickPicks: MockQuickPick<unknown>[] = [];

/** `vscode.Position` / `vscode.SnippetString` — carry their parts, like the real ones. */
export class Position {
    public constructor(public readonly line: number, public readonly character: number) {}
}

export class SnippetString {
    public constructor(public readonly value: string) {}
}

/** Fired when the window gets or loses the focus. */
export const windowStateEvent = new MockEvent<{ focused: boolean }>();

/** Every terminal `window.createTerminal` was asked for, newest last. */
export const createdTerminals: unknown[] = [];

export const window = {
    terminals: [] as unknown[],
    /** What VS Code has as the active terminal; a test sets it, as `show()` does for a real tab. */
    activeTerminal: undefined as unknown,
    /** The focused editor; a test sets the one a command is to find. */
    activeTextEditor: undefined as unknown,
    onDidOpenTerminal: terminalEvents.opened.event,
    onDidCloseTerminal: terminalEvents.closed.event,
    onDidChangeWindowState: windowStateEvent.event,
    createTerminal(options: unknown): unknown {
        createdTerminals.push(options);
        return { creationOptions: options };
    },
    createQuickPick<T>(): MockQuickPick<T> {
        const pick = new MockQuickPick<T>();
        createdQuickPicks.push(pick as MockQuickPick<unknown>);
        return pick;
    },
    createOutputChannel(channelName: string): MockOutputChannel {
        const channel = new MockOutputChannel(channelName);
        outputChannels.push(channel);
        return channel;
    },
    /** One provider per id in the whole extension host, whichever extension owns it — the
     * real API throws on a second one. */
    registerTerminalProfileProvider(id: string, provider: unknown): { dispose(): void } {
        if (registered.profileProviders.has(id)) {
            throw new Error(`Terminal profile provider "${id}" already registered`);
        }
        registered.profileProviders.set(id, provider);
        return { dispose: () => void registered.profileProviders.delete(id) };
    },
    showTextDocument(document: { content?: string }): Promise<unknown> {
        openedDocuments.push(document);
        return Promise.resolve({ document });
    },
    createTreeView(id: string): { dispose(): void } {
        registered.treeViews.add(id);
        return { dispose: () => void registered.treeViews.delete(id) };
    },
    showInputBox(options?: { title?: string; validateInput?: (value: string) => string | undefined | null }): Promise<string | undefined> {
        shownInputBoxes.push(options ?? {});
        return Promise.resolve(inputBoxResponses.value);
    },
    showWarningMessage(message: string, ...items: unknown[]): Promise<unknown> {
        shownMessages.warning.push([message, ...items]);
        return Promise.resolve(messageResponses.warning);
    },
    showInformationMessage(message: string, ...items: unknown[]): Promise<unknown> {
        shownMessages.information.push([message, ...items]);
        return Promise.resolve(messageResponses.information);
    },
    showErrorMessage(message: string, ...items: unknown[]): Promise<unknown> {
        shownMessages.error.push([message, ...items]);
        return Promise.resolve(undefined);
    },
};

/** Every `commands.executeCommand(...)` call, recorded as `(command, args)` so a
 * test can assert what a handler asked VS Code to do (e.g. open a new window). */
export const executedCommands: { command: string; args: unknown[] }[] = [];

export const commands = {
    executeCommand(command: string, ...args: unknown[]): Promise<unknown> {
        executedCommands.push({ command, args });
        return Promise.resolve(undefined);
    },
    registerCommand(id: string, handler: (...args: unknown[]) => unknown): { dispose(): void } {
        registered.commands.set(id, handler);
        return { dispose: () => void registered.commands.delete(id) };
    },
};

/**
 * Stand-in for `vscode.TerminalProfile` — a value the terminal provider constructs
 * (`new vscode.TerminalProfile(options)`), so it must exist at runtime. It only
 * needs to carry the options through for assertions; the real class does the same.
 */
export class TerminalProfile {
    public constructor(public readonly options: unknown) {}
}
