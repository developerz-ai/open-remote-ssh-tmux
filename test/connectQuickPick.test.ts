import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The shared mock's quick pick has no item buttons; add the event and the icon class here.
const buttons = vi.hoisted(() => ({ press: undefined as ((event: { item: unknown }) => void) | undefined }));
vi.mock('vscode', async importOriginal => {
    const actual = await importOriginal<typeof import('./mocks/vscode')>();
    return {
        ...actual,
        ThemeIcon: class {
            constructor(public id: string) { }
        },
        window: {
            ...actual.window,
            createQuickPick: () => Object.assign(actual.window.createQuickPick(), {
                onDidTriggerItemButton: (listener: (event: { item: unknown }) => void) => {
                    buttons.press = listener;
                    return { dispose: () => { buttons.press = undefined; } };
                },
            }),
        },
    };
});

import {
    acceptedAction, ADD_HOST_LABEL, buildConnectItems, CONFIGURE_HOSTS_LABEL, loadConnectPickSources, pickConnectDestination, typedItem,
    type ConnectPickItem, type ConnectPickSources,
} from '../src/connectQuickPick';
import SSHConfiguration, { type HostConfiguration } from '../src/ssh/sshConfig';
import type { RecentHosts } from '../src/recentHosts';
import type { RemoteLocationHistory } from '../src/remoteLocationHistory';
import { createdQuickPicks, QuickPickItemKind, type MockQuickPick } from './mocks/vscode';

// "Connect to Host..." used to be a bare input box: the user had to remember and type every
// host. It is now a pick — recent hosts first, then the rest of the SSH config, then "Add New
// SSH Host..." / "Configure SSH Hosts..." — and typing an unlisted [user@]host[:port] still
// connects to it, as the input box did.

const addresses: Record<string, string> = { dev: 'john@dev.example.com', staging: 'ops@10.0.0.5:2222' };
const sources = (recent: string[], hosts: string[]): ConnectPickSources => ({
    recent,
    hosts,
    address: host => addresses[host] ?? host,
    forget: () => Promise.resolve(),
});

const labels = (items: readonly ConnectPickItem[]): string[] =>
    items.map(item => (item.kind === QuickPickItemKind.Separator ? `--${item.label}` : item.label));

describe('buildConnectItems', () => {
    it('lists recent hosts first, then the remaining hosts, then the add/configure entries', () => {
        expect(labels(buildConnectItems(sources(['staging'], ['dev', 'staging', 'box'])))).toEqual([
            '--recently connected', 'staging',
            '--other hosts', 'dev', 'box',
            '--', ADD_HOST_LABEL, CONFIGURE_HOSTS_LABEL,
        ]);
    });

    it('needs no group headings when nothing was connected to yet', () => {
        expect(labels(buildConnectItems(sources([], ['dev'])))).toEqual(['dev', '--', ADD_HOST_LABEL, CONFIGURE_HOSTS_LABEL]);
    });

    it('still offers add/configure with no hosts at all', () => {
        expect(labels(buildConnectItems(sources([], [])))).toEqual(['--', ADD_HOST_LABEL, CONFIGURE_HOSTS_LABEL]);
    });

    it('describes each host by the address it resolves to, unless that is the host itself', () => {
        const items = buildConnectItems(sources(['dev'], ['box']));
        expect(items.find(item => item.label === 'dev')?.description).toBe('john@dev.example.com');
        expect(items.find(item => item.label === 'box')?.description).toBeUndefined();
    });

    it('carries the action each entry runs', () => {
        const items = buildConnectItems(sources([], ['dev']));
        expect(items.find(item => item.label === 'dev')?.action).toEqual({ kind: 'connect', destination: 'dev' });
        expect(items.find(item => item.label === ADD_HOST_LABEL)?.action).toEqual({ kind: 'add' });
        expect(items.find(item => item.label === CONFIGURE_HOSTS_LABEL)?.action).toEqual({ kind: 'configure' });
    });
});

describe('buildConnectItems: what goes wrong', () => {
    // Resolving a host walks the whole config, so describing every host of a 2000-host config
    // took 19 s before the pick appeared.
    it('resolves only as many addresses as a large config allows, recent hosts first', () => {
        const hosts = Array.from({ length: 2000 }, (_, i) => `h${i}`);
        const address = vi.fn((host: string) => `me@${host}.example.com`);
        const items = buildConnectItems({ ...sources(['h1999'], hosts), address });
        expect(address.mock.calls.length).toBeLessThanOrEqual(10);
        expect(items.find(item => item.label === 'h1999')?.description).toBe('me@h1999.example.com');
        expect(items.find(item => item.label === 'h1998')?.description).toBeUndefined();
        expect(items.filter(item => item.action?.kind === 'connect')).toHaveLength(2000);
    });

    it('describes every host of an ordinary config', () => {
        const hosts = Array.from({ length: 100 }, (_, i) => `h${i}`);
        const items = buildConnectItems({ ...sources([], hosts), address: host => `me@${host}` });
        expect(items.filter(item => item.description)).toHaveLength(100);
    });

    it('explains an unreadable config on the entry that opens it', () => {
        const items = buildConnectItems({ ...sources(['dev'], []), configError: 'EACCES: permission denied' });
        expect(items.find(item => item.label === CONFIGURE_HOSTS_LABEL)?.detail).toBe('Cannot read the SSH config: EACCES: permission denied');
    });
});

describe('loadConnectPickSources', () => {
    afterEach(() => vi.restoreAllMocks());
    const recentHosts = { list: () => ['dev'], remove: vi.fn(async () => undefined) } as unknown as RecentHosts;
    const history = { getHosts: () => ['old.example.com'] } as unknown as RemoteLocationHistory;

    it('lists configured and remembered hosts, and never runs the config\'s commands', async () => {
        const getHostConfiguration = vi.fn();
        vi.spyOn(SSHConfiguration, 'loadFromFS').mockResolvedValue({
            getAllConfiguredHosts: () => ['dev'],
            getHostConfiguration,
            getDisplayConfiguration: (host: string) => ({ HostName: `${host}.example.com` }) as unknown as HostConfiguration,
        } as unknown as SSHConfiguration);
        const loaded = await loadConnectPickSources(recentHosts, history);
        expect(loaded).toMatchObject({ recent: ['dev'], hosts: ['dev', 'old.example.com'], configError: undefined });
        expect(loaded.address('me@dev:22')).toBe('me@dev.example.com:22');
        expect(getHostConfiguration).not.toHaveBeenCalled();
    });

    // It used to reject, so "Connect to Host..." showed nothing at all, not even a typed host.
    it('still offers the known hosts when the config cannot be read', async () => {
        vi.spyOn(SSHConfiguration, 'loadFromFS').mockRejectedValue(new Error('EACCES: permission denied'));
        const loaded = await loadConnectPickSources(recentHosts, history);
        expect(loaded).toMatchObject({ recent: ['dev'], hosts: ['old.example.com'], configError: 'EACCES: permission denied' });
        expect(loaded.address('dev')).toBe('dev');
        await loaded.forget('dev');
        expect(recentHosts.remove).toHaveBeenCalledWith('dev');
    });
});

describe('typedItem', () => {
    const items = buildConnectItems(sources([], ['dev']));

    it('offers an unlisted destination as typed', () => {
        expect(typedItem(' me@new.example.com:2222 ', items)).toMatchObject({
            label: 'me@new.example.com:2222',
            alwaysShow: true,
            action: { kind: 'connect', destination: 'me@new.example.com:2222' },
        });
    });

    it('adds nothing for a listed host, blank input, or input with no hostname', () => {
        expect(typedItem('dev', items)).toBeUndefined();
        expect(typedItem('   ', items)).toBeUndefined();
        expect(typedItem('@:22', items)).toBeUndefined();
        expect(typedItem('ssh box', items)).toBeUndefined();
    });
});

describe('acceptedAction', () => {
    it('runs the selected entry', () => {
        expect(acceptedAction({ label: 'x', action: { kind: 'add' } }, 'whatever')).toEqual({ kind: 'add' });
    });

    it('connects to the typed value when nothing is selected', () => {
        expect(acceptedAction(undefined, ' host ')).toEqual({ kind: 'connect', destination: 'host' });
    });

    it('does nothing with nothing selected and nothing typed', () => {
        expect(acceptedAction(undefined, '  ')).toBeUndefined();
    });
});

describe('pickConnectDestination', () => {
    let added = 0;
    let configured = 0;
    const actions = {
        add: (): Promise<void> => {
            added++;
            return Promise.resolve();
        },
        configure: (): Promise<void> => {
            configured++;
            return Promise.resolve();
        },
    };

    beforeEach(() => {
        createdQuickPicks.length = 0;
        added = 0;
        configured = 0;
    });

    /** Start the pick and wait until it is on screen. */
    async function open(recent: string[], hosts: string[]): Promise<{ result: Promise<string | undefined>; pick: MockQuickPick<ConnectPickItem> }> {
        const result = pickConnectDestination(() => Promise.resolve(sources(recent, hosts)), actions);
        await new Promise(resolve => setTimeout(resolve, 0));
        const pick = createdQuickPicks.at(-1) as MockQuickPick<ConnectPickItem>;
        expect(pick.shown).toBe(true);
        return { result, pick };
    }

    it('resolves the chosen host and closes the pick', async () => {
        const { result, pick } = await open(['dev'], ['dev', 'box']);
        pick.accept(pick.items.find(item => item.label === 'box'));
        await expect(result).resolves.toBe('box');
        expect(pick.shown).toBe(false);
        expect(pick.disposed).toBe(true);
    });

    it('offers and connects to a typed, unlisted destination', async () => {
        const { result, pick } = await open([], ['dev']);
        pick.type('me@fresh:2200');
        const typed = pick.items.find(item => item.label === 'me@fresh:2200');
        expect(typed).toBeDefined();
        pick.accept(typed);
        await expect(result).resolves.toBe('me@fresh:2200');
    });

    it('drops the typed entry again when the input is cleared', async () => {
        const { pick } = await open([], ['dev']);
        pick.type('fresh');
        pick.type('');
        expect(labels(pick.items)).toEqual(['dev', '--', ADD_HOST_LABEL, CONFIGURE_HOSTS_LABEL]);
        pick.hide();
    });

    it('runs "Add New SSH Host..." and resolves nothing to connect to', async () => {
        const { result, pick } = await open([], ['dev']);
        pick.accept(pick.items.find(item => item.label === ADD_HOST_LABEL));
        await expect(result).resolves.toBeUndefined();
        expect(added).toBe(1);
    });

    it('runs "Configure SSH Hosts..." and resolves nothing to connect to', async () => {
        const { result, pick } = await open([], ['dev']);
        pick.accept(pick.items.find(item => item.label === CONFIGURE_HOSTS_LABEL));
        await expect(result).resolves.toBeUndefined();
        expect(configured).toBe(1);
    });

    // A renamed or removed host stayed in the recent group until ten others pushed it out.
    it('forgets a recent host by its button and keeps the pick open', async () => {
        const forget = vi.fn(() => Promise.resolve());
        const result = pickConnectDestination(() => Promise.resolve({ ...sources(['gone', 'dev'], ['dev']), forget }), actions);
        await new Promise(resolve => setTimeout(resolve, 0));
        const pick = createdQuickPicks.at(-1) as MockQuickPick<ConnectPickItem>;
        const gone = pick.items.find(item => item.label === 'gone');
        expect(gone?.buttons).toMatchObject([{ iconPath: { id: 'close' }, tooltip: 'Remove from recently connected' }]);
        expect(pick.items.find(item => item.label === ADD_HOST_LABEL)?.buttons).toBeUndefined();

        pick.type('g');
        buttons.press!({ item: gone });
        expect(forget).toHaveBeenCalledWith('gone');
        expect(labels(pick.items)).toEqual(['--recently connected', 'dev', 'g', '--', ADD_HOST_LABEL, CONFIGURE_HOSTS_LABEL]);
        expect(pick.shown).toBe(true);
        pick.hide();
        await expect(result).resolves.toBeUndefined();
    });

    it('resolves undefined when dismissed', async () => {
        const { result, pick } = await open([], ['dev']);
        pick.hide();
        await expect(result).resolves.toBeUndefined();
        expect(pick.disposed).toBe(true);
    });
});
