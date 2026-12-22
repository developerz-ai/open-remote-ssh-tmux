import { beforeEach, describe, expect, it, vi } from 'vitest';

// The provider itself (rows, laziness, refresh, failure), as opposed to the pure merge rule in
// hostTreeView.rootHosts.test.ts. The view classes it needs are not in the shared mock.
const ui = vi.hoisted(() => {
    class TreeItem {
        [key: string]: unknown;
        constructor(public label: string) { }
    }
    class ThemeIcon {
        constructor(public id: string) { }
    }
    class RelativePattern {
        constructor(public base: { fsPath: string }, public pattern: string) { }
    }
    class EventEmitter {
        private listeners: ((value: unknown) => void)[] = [];
        event = (listener: (value: unknown) => void) => {
            this.listeners.push(listener);
            return { dispose: () => undefined };
        };
        fire(value: unknown): void {
            this.listeners.forEach(listener => listener(value));
        }
        dispose(): void {
            this.listeners = [];
        }
    }
    /** As vscode.Uri.file(p).fsPath does on Windows: lower-case drive letter, native separators. */
    const file = (p: string) => ({ scheme: 'file', fsPath: /^[A-Z]:/.test(p) ? (p[0].toLowerCase() + p.slice(1)).replace(/\//g, '\\') : p });
    return {
        TreeItem, ThemeIcon, RelativePattern, EventEmitter, file,
        handlers: new Map<string, (...args: unknown[]) => unknown>(),
        saved: new EventEmitter(),
        configured: new EventEmitter(),
        watchers: [] as { pattern: RelativePattern; disposed: boolean; change: EventEmitter; create: EventEmitter; remove: EventEmitter }[],
    };
});

vi.mock('vscode', async importOriginal => {
    const actual = await importOriginal<typeof import('./mocks/vscode')>();
    return {
        ...actual,
        TreeItem: ui.TreeItem,
        ThemeIcon: ui.ThemeIcon,
        RelativePattern: ui.RelativePattern,
        EventEmitter: ui.EventEmitter,
        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
        Uri: { ...actual.Uri, file: ui.file },
        commands: {
            ...actual.commands,
            registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
                ui.handlers.set(id, handler);
                return { dispose: () => undefined };
            },
        },
        workspace: Object.assign(actual.workspace, {
            onDidSaveTextDocument: ui.saved.event,
            onDidChangeConfiguration: ui.configured.event,
            createFileSystemWatcher: (pattern: InstanceType<typeof ui.RelativePattern>) => {
                const entry = {
                    pattern, disposed: false,
                    change: new ui.EventEmitter(), create: new ui.EventEmitter(), remove: new ui.EventEmitter(),
                };
                ui.watchers.push(entry);
                return {
                    onDidChange: entry.change.event, onDidCreate: entry.create.event, onDidDelete: entry.remove.event,
                    dispose: () => { entry.disposed = true; },
                };
            },
        }),
    };
});

import { HostTreeDataProvider } from '../src/hostTreeView';
import SSHConfiguration, { type HostConfiguration } from '../src/ssh/sshConfig';
import type { RemoteLocationHistory } from '../src/remoteLocationHistory';
import { configOverrides, env, executedCommands } from './mocks/vscode';

type Row = Awaited<ReturnType<HostTreeDataProvider['getChildren']>>[number];

/** The provider over a config naming `hosts` and the given folder history. */
function setUp(hosts: string[], remembered: Record<string, string[]> = {}, config: Record<string, string> = {}) {
    const getHostConfiguration = vi.fn(() => ({}) as HostConfiguration);
    const getDisplayConfiguration = vi.fn(() => config as HostConfiguration);
    const load = vi.spyOn(SSHConfiguration, 'loadFromFS').mockResolvedValue({
        getAllConfiguredHosts: () => hosts, getHostConfiguration, getDisplayConfiguration,
    } as unknown as SSHConfiguration);
    const history = {
        getHosts: () => Object.keys(remembered),
        getHistory: (host: string) => remembered[host] ?? [],
        removeLocation: vi.fn(async (host: string, path: string) => {
            remembered[host] = remembered[host].filter(p => p !== path);
        }),
    };
    const provider = new HostTreeDataProvider(history as unknown as RemoteLocationHistory);
    const changed = vi.fn();
    provider.onDidChangeTreeData(changed);
    return { provider, load, history, changed, getHostConfiguration, getDisplayConfiguration };
}

const rows = (provider: HostTreeDataProvider, parent?: Row): Promise<Row[]> =>
    provider.getChildren(parent as Parameters<HostTreeDataProvider['getChildren']>[0]);

beforeEach(() => {
    vi.restoreAllMocks();
    ui.watchers.length = 0;
    ui.handlers.clear();
    ui.saved.dispose();
    ui.configured.dispose();
    executedCommands.length = 0;
    configOverrides.clear();
    configOverrides.set('remote.SSH.configFile', '/home/me/.ssh/config');
    env.remoteAuthority = undefined;
});

describe('listing hosts resolves no host configuration', () => {
    // Resolving one host walks the whole config (19 s for 2000 hosts when done for each), and
    // the connect-time variant also runs the user's `Match exec` commands.
    it('computes nothing up front, and only the hovered host on hover', async () => {
        const { provider, getHostConfiguration, getDisplayConfiguration } = setUp(['dev', 'box'], {}, { HostName: 'dev.example.com', User: 'john' });
        const [dev] = await rows(provider);
        const item = provider.getTreeItem(dev);
        expect(item.tooltip).toBeUndefined(); // VS Code resolves only what is undefined
        expect(getDisplayConfiguration).not.toHaveBeenCalled();

        expect(provider.resolveTreeItem(item, dev).tooltip).toBe('john@dev.example.com');
        expect(getDisplayConfiguration.mock.calls).toEqual([['dev']]);
        expect(getHostConfiguration).not.toHaveBeenCalled();
    });
});

describe('rows', () => {
    it('lists hosts with their folders, and connects on click', async () => {
        const { provider } = setUp(['dev'], { dev: ['/srv/app'] });
        const [dev] = await rows(provider);
        expect(provider.getTreeItem(dev)).toMatchObject({ label: 'dev', collapsibleState: 1, contextValue: 'openremotessh.explorer.host' });
        const [folder] = await rows(provider, dev);
        const item = provider.getTreeItem(folder);
        expect(item).toMatchObject({ label: 'app', description: '/srv', tooltip: '/srv/app' });
        await expect(rows(provider, folder)).resolves.toEqual([]);

        await ui.handlers.get('openremotessh.explorer.reopenFolderInCurrentWindow')!(folder);
        expect(executedCommands[0].command).toBe('vscode.openFolder');
        await ui.handlers.get('openremotessh.explorer.emptyWindowInNewWindow')!(dev);
        expect(executedCommands[1]).toEqual({ command: 'vscode.newWindow', args: [{ remoteAuthority: 'ssh-remote+dev', reuseWindow: false }] });
    });

    // basename('/') is '', which rendered as a row with no name at all.
    it('names the root folder "/"', async () => {
        const { provider } = setUp(['dev'], { dev: ['/'] });
        const [dev] = await rows(provider);
        const [folder] = await rows(provider, dev);
        expect(provider.getTreeItem(folder).label).toBe('/');
    });

    // VS Code reads a string tooltip INSTEAD of label + description, so a host was announced
    // as its address and never as its name, nor as connected.
    it('tells a screen reader the name and the connected state', async () => {
        env.remoteAuthority = 'ssh-remote+dev';
        const { provider } = setUp(['dev'], { dev: ['/srv/app'] });
        const [dev] = await rows(provider);
        const [folder] = await rows(provider, dev);
        expect(provider.getTreeItem(dev).accessibilityInformation?.label).toBe('dev, connected');
        expect(provider.getTreeItem(folder).accessibilityInformation?.label).toBe('app, folder in /srv');
    });
});

describe('a config that cannot be read', () => {
    // It used to reject: the view went blank and claimed "No SSH hosts yet".
    it('says so in a row that opens the config, and keeps the remembered hosts', async () => {
        const { provider, load } = setUp([], { old: ['/srv/app'] });
        load.mockRejectedValue(new Error('EACCES: permission denied'));
        const [problem, old] = await rows(provider);
        expect(provider.getTreeItem(problem)).toMatchObject({
            label: 'Cannot read the SSH config',
            description: 'EACCES: permission denied',
            command: { command: 'openremotessh.explorer.configure' },
        });
        const item = provider.getTreeItem(old);
        expect(item.label).toBe('old');
        expect(provider.resolveTreeItem(item, old).tooltip).toBe('old');
        await expect(rows(provider, problem)).resolves.toEqual([]);
    });
});

describe('refresh', () => {
    it('follows the config when it is saved here', () => {
        const { changed } = setUp([]);
        ui.saved.fire({ uri: ui.file('/home/me/other') });
        expect(changed).not.toHaveBeenCalled();
        ui.saved.fire({ uri: ui.file('/home/me/.ssh/config') });
        expect(changed).toHaveBeenCalledTimes(1);
    });

    // Uri.fsPath lower-cases the drive letter; os.homedir() does not. The raw comparison
    // never matched on Windows, so saving the config never refreshed the view.
    it('recognises the config on Windows whatever the drive letter case and separators', () => {
        configOverrides.set('remote.SSH.configFile', 'C:\\Users\\me/.ssh/config');
        const { changed } = setUp([]);
        ui.saved.fire({ uri: { scheme: 'file', fsPath: 'c:\\Users\\me\\.ssh\\config' } });
        expect(changed).toHaveBeenCalledTimes(1);
    });

    it('follows a change made outside this window', () => {
        const { changed } = setUp([]);
        expect(ui.watchers[0].pattern).toMatchObject({ base: { fsPath: '/home/me/.ssh' }, pattern: 'config' });
        ui.watchers[0].change.fire(undefined);
        ui.watchers[0].create.fire(undefined);
        ui.watchers[0].remove.fire(undefined);
        expect(changed).toHaveBeenCalledTimes(3);
    });

    // The watcher takes a glob. A raw `config[1]` watches `config1`, and never the file itself.
    it('watches a file by its name, not by the pattern the name happens to be', () => {
        configOverrides.set('remote.SSH.configFile', '/home/me/ssh{a}[work]');
        setUp([]);
        expect(ui.watchers[0].pattern.pattern).toBe('ssh[{]a[}][[]work[]]');
    });

    it('watches the new file when the setting changes, and nothing after dispose', () => {
        const { provider, changed } = setUp([]);
        ui.configured.fire({ affectsConfiguration: () => false });
        expect(ui.watchers).toHaveLength(1);

        configOverrides.set('remote.SSH.configFile', '/etc/team/ssh_config');
        ui.configured.fire({ affectsConfiguration: (id: string) => id === 'remote.SSH.configFile' });
        expect(changed).toHaveBeenCalledTimes(1);
        expect(ui.watchers.map(w => w.disposed)).toEqual([true, false]);
        expect(ui.watchers[1].pattern).toMatchObject({ base: { fsPath: '/etc/team' }, pattern: 'ssh_config' });

        provider.dispose();
        expect(ui.watchers[1].disposed).toBe(true);
    });

    it('refreshes after removing a folder from the history', async () => {
        const { provider, history, changed } = setUp(['dev'], { dev: ['/srv/app'] });
        const [dev] = await rows(provider);
        const [folder] = await rows(provider, dev);
        await ui.handlers.get('openremotessh.explorer.deleteFolderHistoryItem')!(folder);
        expect(history.removeLocation).toHaveBeenCalledWith('dev', '/srv/app');
        expect(changed).toHaveBeenCalledTimes(1);
    });
});
