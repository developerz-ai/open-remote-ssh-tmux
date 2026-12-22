import * as os from 'os';
import * as vscode from 'vscode';
import { REMOTE_SSH_AUTHORITY } from '../authResolver';
import { errorText } from '../common/errorText';
import { resolveHostName, resolveTarget } from '../ssh/connectTarget';
import SSHConfiguration, { type HostConfiguration } from '../ssh/sshConfig';
import SSHDestination from '../ssh/sshDestination';
import type { WorkspaceIdentity } from './sessionReaper';
import type { TmuxSessionContext } from './terminalProvider';
import { canonicalHostKey, canonicalWorkspaceKey, type SshTarget } from './tmuxSession';

// Which (host, workspace) this window's sessions are named by: from the open folder's authority
// and the user's SSH config to the identity `tmuxSession.ts` hashes.

/** The minimal slice of a `vscode.Uri` {@link deriveTmuxSessionContext} reads — the
 * workspace folder's scheme, resolved authority, and remote path. `vscode.Uri` is
 * structurally assignable, so the wrapper passes one straight through. */
export interface RemoteFolderUri {
    readonly scheme: string;
    readonly authority: string;
    readonly path: string;
}

/**
 * The (host, workspace) identity tmux session names are keyed to, parsed from a
 * resolved remote workspace-folder URI. Pure + exported so the parse is unit-tested
 * without the VS Code workspace surface.
 *
 * The host is decoded from the `ssh-remote+<encoded-dest>` authority the resolver put
 * on the folder URI (`SSHDestination.parseEncoded`, exactly as
 * `getRemoteWorkspaceLocationData` does) — NOT from `vscode.env.remoteName`, which is
 * the remote *type* (always `'ssh-remote'`) and identical for every SSH host: keying
 * the session hash on it collapses `tmuxSession.ts`'s host+workspace identity to
 * workspace-only. `workspaceKey` is the real remote folder path, which the caller also
 * uses as the `tmux new-session -c` cwd — so there is no fabricated `/home/user`
 * fallback: a non-remote / non-`ssh-remote` folder, or an empty window with no folder,
 * yields `undefined` (wire nothing) rather than a made-up path.
 */
export function deriveTmuxSessionContext(folder: RemoteFolderUri | undefined): { hostKey: string; workspaceKey: string } | undefined {
    if (!folder || folder.scheme !== 'vscode-remote') {
        return undefined;
    }
    const prefix = `${REMOTE_SSH_AUTHORITY}+`;
    if (!folder.authority.startsWith(prefix)) {
        return undefined; // a different remote type (WSL, dev container, …) — not ours
    }
    const hostKey = SSHDestination.parseEncoded(folder.authority.slice(prefix.length)).hostname;
    if (!hostKey) {
        return undefined; // undecodable/empty host — can't form a stable identity
    }
    return { hostKey, workspaceKey: folder.path };
}

/** The user's SSH config, as far as naming sessions needs it. */
type NamingConfig = Pick<SSHConfiguration, 'getHostConfiguration' | 'getFormerNamingConfigurations'>;

/** Who and where the window's connection goes, as it was read when dialling: the resolver.
 * `undefined` before the first connect. */
export interface ConnectedTo {
    getTarget(): SshTarget | undefined;
}

/** Stands in for a config that cannot be read. */
const NO_CONFIG: NamingConfig = { getHostConfiguration: () => ({}), getFormerNamingConfigurations: () => [{}] };

/**
 * The provider's session context for `folder` (`deriveTmuxSessionContext`) opened through
 * `dest`: the canonical identity — the `target` the window is connected to, or before that the
 * one the resolver would dial (`resolveTarget`; it may run the config's commands) — and the
 * folder's normalised path — the folder path as typed for the cwd, and the identities older
 * versions named the same sessions by, which are adopted.
 */
export function sessionIdentity(
    folder: { hostKey: string; workspaceKey: string },
    dest: SSHDestination,
    sshconfig: NamingConfig,
    localUser: () => string,
    target: SshTarget = resolveTarget(dest, sshconfig, localUser),
): TmuxSessionContext {
    const hostKey = canonicalHostKey(target);
    const workspaceKey = canonicalWorkspaceKey(folder.workspaceKey);
    // From 1.3 on: the target as those versions read it. Before: the alias and the path, as typed.
    const former = sshconfig.getFormerNamingConfigurations(dest.hostname)
        .map(config => formerHostKey(dest, config, target.hostName, localUser))
        .filter(key => key !== undefined && key !== hostKey) as string[];
    const legacy = [{ hostKey: folder.hostKey, workspaceKey: folder.workspaceKey }, ...[...new Set(former)].map(key => ({ hostKey: key, workspaceKey }))];
    return { hostKey, workspaceKey, cwd: folder.workspaceKey, legacy };
}

/**
 * The host half of the names 1.3 to 1.5.1 gave: the target as they read it in the SSH config
 * (`former`), whose `User` and `Port` beat the typed ones for the name — though since 1.5.0 not
 * for the connection.
 *
 * `undefined` when that was a fixed address which is neither the host's name nor the one it has
 * today. The config gave it by mistake, it may well be another entry's own, and adopting under
 * it would take that entry's terminals on a machine that has both addresses.
 */
function formerHostKey(dest: SSHDestination, former: HostConfiguration, hostNameNow: string, localUser: () => string): string | undefined {
    const hostName = resolveHostName(former.HostName, dest.hostname);
    const givenByName = !former.HostName || /%h/.test(former.HostName.replace(/%%/g, ''));
    if (!givenByName && ![dest.hostname, hostNameNow].some(own => own.toLowerCase() === hostName.toLowerCase())) {
        return undefined;
    }
    return canonicalHostKey({
        hostName,
        user: former.User || dest.user || localUser(),
        port: parseInt(former.Port ?? '', 10) || dest.port || 22,
    });
}

/**
 * Live session identity for the current window, from the first workspace folder's URI, the
 * `target` it is connected to and the user's SSH config (the names of older versions). `undefined` when there is no resolved remote SSH workspace folder (a
 * local window, an empty remote window, or a non-`ssh-remote` folder). Shared by the
 * terminal-layer wiring and the kill command so both name this workspace's sessions
 * identically. An unreadable SSH config degrades to the destination as typed (the resolver
 * could not have connected through it either).
 */
export async function currentTmuxIdentity(
    log: { trace(message: string): void },
    target?: SshTarget,
): Promise<TmuxSessionContext | undefined> {
    return identityOf(vscode.workspace.workspaceFolders?.[0]?.uri, log, target);
}

/**
 * The host halves of the session names a window connected through `authority` may meet: the
 * canonical one, then the older ones it would adopt. For a window with no folder open, whose
 * terminals are other folders'.
 */
export async function currentHostKeys(
    authority: string,
    log: { trace(message: string): void },
    target?: SshTarget,
): Promise<string[]> {
    const identity = await identityOf({ scheme: 'vscode-remote', authority, path: '/' }, log, target);
    return identity ? workspaceIdentities(identity).map(({ hostKey }) => hostKey) : [];
}

async function identityOf(
    folder: RemoteFolderUri | undefined,
    log: { trace(message: string): void },
    target: SshTarget | undefined,
): Promise<TmuxSessionContext | undefined> {
    const legacy = deriveTmuxSessionContext(folder);
    if (!folder || !legacy) {
        return undefined;
    }
    const dest = SSHDestination.parseEncoded(folder.authority.slice(`${REMOTE_SSH_AUTHORITY}+`.length));
    const sshconfig = await SSHConfiguration.loadFromFS().catch((err: unknown) => {
        log.trace(`Persistent terminals: could not read the SSH config for the session identity: ${errorText(err)}`);
        return NO_CONFIG;
    });
    return sessionIdentity(legacy, dest, sshconfig, localUserName, target);
}

/** The local account name, the SSH user of last resort (as in the resolver). */
function localUserName(): string {
    try {
        return os.userInfo().username;
    } catch {
        return '';
    }
}

/** The workspace's session identities: canonical, then the older ones sessions may still carry
 * until adopted (the kill paths must cover them all). */
export function workspaceIdentities({ hostKey, workspaceKey, legacy = [] }: TmuxSessionContext): WorkspaceIdentity[] {
    return [{ hostKey, workspaceKey }, ...legacy];
}
