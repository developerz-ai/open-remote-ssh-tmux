import * as vscode from 'vscode';
import * as path from 'path';
import SSHConfiguration, { getSSHConfigPath } from './ssh/sshConfig';
import { getRemoteWorkspaceLocationData, RemoteLocationHistory } from './remoteLocationHistory';
import { Disposable } from './common/disposable';
import { errorText } from './common/errorText';
import { addNewHost, openRemoteSSHLocationWindow, openRemoteSSHWindow, openSSHConfigFile } from './commands';
import SSHDestination from './ssh/sshDestination';
import { connectedDestination, folderAccessibleName, folderItemLook, folderLabel, hostAccessibleName, hostAddress, hostItemLook, isConnectedFolder, isConnectedHost } from './hostPresentation';
import { reuseCurrentWindow } from './windowTarget';

class HostItem {
    constructor(
        public hostname: string,
        public locations: string[],
        // Fork: `user@hostname:port` from the SSH config, for the tooltip. Computed on demand:
        // resolving one host walks the whole config.
        public address: () => string
    ) {
    }
}

class HostLocationItem {
    constructor(
        public path: string,
        public hostname: string
    ) {
    }
}

/** Fork: shown first when the SSH config cannot be read or parsed; a click opens it. */
class ConfigErrorItem {
    constructor(
        public reason: string
    ) {
    }
}

type DataTreeItem = HostItem | HostLocationItem | ConfigErrorItem;

/**
 * The tree's root nodes: the user's configured hosts, plus any host we remember a folder for
 * that the config does not name.
 *
 * Those two sets are not the same, which is the bug this exists to fix. A root node used to
 * come *only* from a `Host` entry in the SSH config, while a remembered folder is keyed by the
 * hostname decoded from the remote authority — so connecting to `host.example.com` directly
 * (rather than through a configured alias) recorded the folder under a key with no node to
 * hang it on. It sat in `globalState`, correct and unreachable: reported from the field as
 * "I opened a dir and it's not showing in the list". Wildcard/negated `Host` patterns are
 * excluded from the configured list upstream (they name no single host), which makes a
 * config built out of patterns another way to hit the same dead end.
 *
 * Configured hosts keep their file order — that order is the user's, and re-sorting a list
 * they scan by position would be its own small betrayal. The remembered-only extras go after
 * them, sorted, because `globalState` key order is an implementation detail and a tree that
 * reshuffles itself between renders is worse than one that is merely alphabetical.
 *
 * Pure and exported so the merge rule is unit-testable without standing up TreeItem,
 * EventEmitter and ThemeIcon; the view keeps only presentation.
 */
export function rootHostList(configured: readonly string[], remembered: readonly string[]): string[] {
    const hosts = [...new Set(configured)];
    const known = new Set(hosts);
    const extras = remembered.filter(host => !known.has(host)).sort((a, b) => a.localeCompare(b));
    return [...hosts, ...extras];
}

export class HostTreeDataProvider extends Disposable implements vscode.TreeDataProvider<DataTreeItem> {

    private readonly _onDidChangeTreeData = this._register(new vscode.EventEmitter<DataTreeItem | DataTreeItem[] | void>());
    public readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
    private configWatcher: vscode.Disposable | undefined;

    constructor(
        private locationHistory: RemoteLocationHistory
    ) {
        super();

        this._register(vscode.commands.registerCommand('openremotessh.explorer.add', () => addNewHost()));
        this._register(vscode.commands.registerCommand('openremotessh.explorer.configure', () => openSSHConfigFile()));
        this._register(vscode.commands.registerCommand('openremotessh.explorer.refresh', () => this.refresh()));
        this._register(vscode.commands.registerCommand('openremotessh.explorer.emptyWindowInNewWindow', e => this.openRemoteSSHWindow(e, false)));
        this._register(vscode.commands.registerCommand('openremotessh.explorer.emptyWindowInCurrentWindow', e => this.openRemoteSSHWindow(e, true)));
        this._register(vscode.commands.registerCommand('openremotessh.explorer.reopenFolderInNewWindow', e => this.openRemoteSSHLocationWindow(e, false)));
        this._register(vscode.commands.registerCommand('openremotessh.explorer.reopenFolderInCurrentWindow', e => this.openRemoteSSHLocationWindow(e, true)));
        this._register(vscode.commands.registerCommand('openremotessh.explorer.deleteFolderHistoryItem', e => this.deleteHostLocation(e)));
        // Fork: what clicking a host / folder does — current or new window per
        // `remote.SSH.openInWindow` (see windowTarget.ts). Not contributed: only the tree runs them.
        this._register(vscode.commands.registerCommand('openremotessh.explorer.emptyWindow', e => this.openRemoteSSHWindow(e, reuseCurrentWindow())));
        this._register(vscode.commands.registerCommand('openremotessh.explorer.reopenFolder', e => this.openRemoteSSHLocationWindow(e, reuseCurrentWindow())));

        this._register(vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('remote.SSH.configFile')) {
                this.watchConfig();
                this.refresh();
            }
        }));
        this._register(vscode.workspace.onDidSaveTextDocument(e => {
            // Fork: compare as Uris — `fsPath` lower-cases a Windows drive letter and
            // `os.homedir()` does not, so the raw path never matched there.
            if (e.uri.fsPath === vscode.Uri.file(getSSHConfigPath()).fsPath) {
                this.refresh();
            }
        }));
        this.watchConfig();
        this._register({ dispose: () => this.configWatcher?.dispose() });
    }

    /** Fork: follow edits made outside this window too (another window, a terminal, a sync tool). */
    private watchConfig() {
        this.configWatcher?.dispose();
        const configPath = getSSHConfigPath();
        // The name is a glob to the watcher; one character in brackets is how a glob spells itself.
        const literalName = path.basename(configPath).replace(/[[\]{}*?]/g, '[$&]');
        const watcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(vscode.Uri.file(path.dirname(configPath)), literalName));
        watcher.onDidChange(() => this.refresh());
        watcher.onDidCreate(() => this.refresh());
        watcher.onDidDelete(() => this.refresh());
        this.configWatcher = watcher;
    }

    getTreeItem(element: DataTreeItem): vscode.TreeItem {
        if (element instanceof ConfigErrorItem) {
            const treeItem = new vscode.TreeItem('Cannot read the SSH config');
            treeItem.description = element.reason;
            treeItem.tooltip = element.reason;
            treeItem.accessibilityInformation = { label: `Cannot read the SSH config: ${element.reason}` };
            treeItem.iconPath = new vscode.ThemeIcon('warning');
            treeItem.command = { command: 'openremotessh.explorer.configure', title: 'Open SSH Configuration File' };
            return treeItem;
        }
        if (element instanceof HostLocationItem) {
            const label = folderLabel(element.path);
            const treeItem = new vscode.TreeItem(label);
            // Fork: mark the folder open in this window; a click opens it, full path on hover.
            const parent = path.posix.dirname(element.path);
            const connected = isConnectedFolder(element.hostname, element.path, getRemoteWorkspaceLocationData());
            const look = folderItemLook(parent, connected);
            // A string tooltip replaces label + description for a screen reader, hence this.
            treeItem.accessibilityInformation = { label: folderAccessibleName(label, parent, connected) };
            treeItem.description = look.description;
            treeItem.tooltip = element.path;
            treeItem.iconPath = new vscode.ThemeIcon(look.icon);
            treeItem.contextValue = 'openremotessh.explorer.folder';
            treeItem.command = { command: 'openremotessh.explorer.reopenFolder', title: 'Open Folder', arguments: [element] };
            return treeItem;
        }

        const treeItem = new vscode.TreeItem(element.hostname);
        treeItem.collapsibleState = element.locations.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None;
        // Fork: mark the host this window is connected to; a label click connects, and VS Code
        // then expands an item that has a command only from its twistie.
        // The tooltip is left undefined on purpose: `resolveTreeItem` fills it in on hover.
        const connected = isConnectedHost(element.hostname, connectedDestination(vscode.env.remoteAuthority));
        const look = hostItemLook(connected);
        treeItem.description = look.description;
        treeItem.accessibilityInformation = { label: hostAccessibleName(element.hostname, connected) };
        treeItem.iconPath = new vscode.ThemeIcon(look.icon);
        treeItem.contextValue = 'openremotessh.explorer.host';
        treeItem.command = { command: 'openremotessh.explorer.emptyWindow', title: 'Connect to Host', arguments: [element] };
        return treeItem;
    }

    /** Fork: VS Code calls this when a row is hovered — the one time a host's address is needed. */
    resolveTreeItem(item: vscode.TreeItem, element: DataTreeItem): vscode.TreeItem {
        if (element instanceof HostItem) {
            item.tooltip = element.address();
        }
        return item;
    }

    async getChildren(element?: DataTreeItem): Promise<DataTreeItem[]> {
        if (!element) {
            // Fork: an unreadable or malformed config used to reject here, which blanked the
            // view and hid the remembered hosts along with the reason.
            let sshConfigFile: SSHConfiguration | undefined;
            const problems: ConfigErrorItem[] = [];
            try {
                sshConfigFile = await SSHConfiguration.loadFromFS();
            } catch (err) {
                problems.push(new ConfigErrorItem(errorText(err)));
            }
            const hosts = rootHostList(sshConfigFile?.getAllConfiguredHosts() ?? [], this.locationHistory.getHosts());
            return [...problems, ...hosts.map(hostname => new HostItem(
                hostname,
                this.locationHistory.getHistory(hostname),
                () => hostAddress(hostname, sshConfigFile?.getDisplayConfiguration(hostname) ?? {})
            ))];
        }
        if (element instanceof HostItem) {
            return element.locations.map(location => new HostLocationItem(location, element.hostname));
        }
        return [];
    }

    private refresh() {
        this._onDidChangeTreeData.fire();
    }

    private async deleteHostLocation(element: HostLocationItem) {
        await this.locationHistory.removeLocation(element.hostname, element.path);
        this.refresh();
    }

    private async openRemoteSSHWindow(element: HostItem, reuseWindow: boolean) {
        // `element.hostname` is a Host alias/value straight from the user's SSH
        // config, so route it through the same `SSHDestination.parse` boundary as
        // every other command-input site (user@/port/bracketed-IPv6 aware) rather
        // than the raw-string constructor.
        const sshDest = SSHDestination.parse(element.hostname);
        openRemoteSSHWindow(sshDest.toEncodedString(), reuseWindow);
    }

    private async openRemoteSSHLocationWindow(element: HostLocationItem, reuseWindow: boolean) {
        const sshDest = SSHDestination.parse(element.hostname);
        openRemoteSSHLocationWindow(sshDest.toEncodedString(), element.path, reuseWindow);
    }
}
