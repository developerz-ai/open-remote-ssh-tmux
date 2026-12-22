import * as crypto from 'crypto';
import * as os from 'os';
import { untildify } from '../common/files';
import { isWindows } from '../common/platform';
import { asciiLowerCase } from './patternMatch';
import type SSHConfiguration from './sshConfig';
import type { HostConfiguration } from './sshConfig';
import SSHDestination from './sshDestination';

// Fork: from a destination and the user's SSH config to what a connect needs to know: who and
// where the target is, the jump hosts on the way, and its agent, known-hosts files and methods.
// Everything here is a pure reading of the config, by OpenSSH's rules; nothing dials or asks.

/**
 * Whether a `ProxyJump`/`ProxyCommand` value means "do not proxy" — either unset
 * or the literal `none`.
 *
 * `none` is the documented OpenSSH way to *cancel* a proxy inherited from an
 * earlier or wildcard block (ssh_config(5)), and the first-seen-wins
 * evaluation of the config faithfully hands it back to us. `'none'` is truthy, so a plain
 * `if (sshHostConfig['ProxyCommand'])` took the proxy branch anyway and spawned a
 * binary literally called `none` → ENOENT → "Could not establish connection";
 * `ProxyJump none` likewise tried to resolve a host named `none`. Folding the
 * unset case in here too keeps the call site a single check per branch.
 *
 * OpenSSH compares case-insensitively (`strcasecmp(*arg, "none")`), so we do too.
 * The array shape is the same defensive ssh-config-version compatibility path
 * {@link splitProxyCommand} carries.
 */
export function isProxyDisabled(value: string | string[] | undefined): boolean {
    // A whitespace-only value counts as unset: `splitProxyCommand` yields no
    // tokens for it, so the old truthiness check spawned `undefined` (ENOENT).
    const text = (Array.isArray(value) ? value.join(' ') : value ?? '').trim();
    return !text || text.toLowerCase() === 'none';
}

/** Which proxy a host's configuration asks for — see {@link chooseProxy}. */
export type ProxyChoice =
    | { kind: 'none' }
    | { kind: 'jump'; value: string }
    | { kind: 'command'; value: string | string[] };

/**
 * Fork: pick between `ProxyJump` and `ProxyCommand` the way OpenSSH does. ssh_config(5):
 * the two compete, and "whichever is specified first will prevent later instances of
 * the other from taking effect" — `none` included, so `ProxyJump none` in a host block
 * also cancels a `ProxyCommand` inherited from `Host *`. Upstream always tried
 * ProxyJump first, and a `none` there fell through to the ProxyCommand.
 *
 * "First" is read off the key order of `SSHConfiguration.getHostConfiguration`, which lists
 * each option where it first saw it (pinned by test/authResolver.chooseProxy.test.ts).
 * A blank value specifies nothing and is skipped — see {@link isProxyDisabled}.
 */
export function chooseProxy(hostConfig: Readonly<Record<string, string | string[] | undefined>>): ProxyChoice {
    for (const [key, value] of Object.entries(hostConfig)) {
        if ((key !== 'ProxyJump' && key !== 'ProxyCommand') || value === undefined) {
            continue;
        }
        const text = (Array.isArray(value) ? value.join(' ') : value).trim();
        if (!text) {
            continue;
        }
        if (isProxyDisabled(value)) {
            return { kind: 'none' };
        }
        return key === 'ProxyJump' ? { kind: 'jump', value: text } : { kind: 'command', value };
    }
    return { kind: 'none' };
}

/**
 * Expand OpenSSH-style `%x` config tokens (`HostName`, `ProxyCommand` args)
 * against a token→value map, honouring `%%` as a literal `%`.
 *
 * The code this replaces chained single-shot `String.replace(token, value)`
 * calls per token, which only ever substituted the *first* occurrence of a
 * repeated token (`%h %h` left the second `%h` untouched) and had no escape
 * for a literal `%` at all. This scans the template once, left to right, so
 * every occurrence is replaced and `%%` is never mistaken for a token.
 */
export function expandTokens(template: string, tokens: Record<string, string>): string {
    let out = '';
    for (let i = 0; i < template.length; i++) {
        const ch = template[i];
        if (ch === '%' && i + 1 < template.length) {
            const next = template[i + 1];
            if (next === '%') {
                out += '%';
                i += 1;
                continue;
            }
            if (Object.prototype.hasOwnProperty.call(tokens, next)) {
                out += tokens[next];
                i += 1;
                continue;
            }
        }
        out += ch;
    }
    return out;
}

/**
 * Resolve an SSH port: the port written in the destination (`host:2201`, a ProxyJump
 * `host:2201`) wins, else ssh_config `Port`, else `fallback` (22).
 *
 * Fork: upstream let ssh_config `Port` beat the destination's own port. OpenSSH does
 * the opposite — a port given on the command line (`-p`, `ssh://host:port`, a
 * ProxyJump spec) is never overridden by the config — so `box:2201` now means 2201.
 *
 * Shared by the destination, a hop's own connection port and the *next* hop's
 * forward-out destination port so all agree — the hop's own port previously fell back
 * to the final destination's port (`sshPort`) instead of 22, which is wrong
 * whenever the final host listens on a non-standard port.
 */
export function resolveHopPort(configuredPort: string | undefined, jumpPort: number | undefined, fallback = 22): number {
    return jumpPort || (configuredPort ? parseInt(configuredPort, 10) : fallback);
}

/**
 * Fork: the login user — the one written in the destination (`admin@box`, the
 * equivalent of `ssh admin@box` / `-l`), else ssh_config `User`, else the local user.
 * Upstream let the config win, so `admin@box` logged in as the config's user; OpenSSH
 * never lets the config override a user given on the command line.
 *
 * `localUser` is a function so it is only looked up as the last resort:
 * `os.userInfo()` throws for a UID with no passwd entry (containers), which must not
 * stop a connect that names its user.
 */
export function resolveUser(destinationUser: string | undefined, configuredUser: string | undefined, localUser: () => string): string {
    return destinationUser || configuredUser || localUser();
}

/**
 * The name to dial for `alias`: ssh_config `HostName` with `%h` (and `%%`) expanded,
 * else the alias itself. Fork: one rule for the destination and every ProxyJump hop —
 * upstream expanded `%h` for the destination only, so a hop was dialled as a literal
 * `%h.internal`.
 */
export function resolveHostName(configuredHostName: string | undefined, alias: string): string {
    return configuredHostName ? expandTokens(configuredHostName, { h: alias }) : alias;
}

/**
 * Fork: who and where a ProxyJump hop is. A hop is its own `ssh` invocation, so each
 * part comes from its ProxyJump entry (`user@host:port`), else from *that hop's* config,
 * else the default — the local user, port 22. The destination's login is deliberately
 * not a parameter: upstream fell back to it, and `admin@box` behind `ProxyJump bastion`
 * tried to log in to bastion as admin.
 */
export function resolveProxyJumpHop(
    hop: { hostname: string; user?: string; port?: number },
    hopConfig: { HostName?: string; User?: string; Port?: string },
    localUser: () => string
): { hostName: string; user: string; port: number } {
    return {
        hostName: resolveHostName(hopConfig.HostName, hop.hostname),
        user: resolveUser(hop.user, hopConfig.User, localUser),
        port: resolveHopPort(hopConfig.Port, hop.port),
    };
}

/**
 * Fork: who and where `dest` really is, and its configuration, evaluated for the user the
 * destination names (`Match user` must see the `admin` of `admin@box`). The one way to compute
 * it: the resolver dials this target and the terminal layer names its sessions after it, so
 * two computations that drift apart lose the user's terminals.
 *
 * What is written in the destination beats the config, as in OpenSSH — see
 * {@link resolveUser}, {@link resolveHopPort}.
 * https://github.com/openssh/openssh-portable/blob/5ec5504f1d328d5bfa64280cd617c3efec4f78f3/sshconnect.c#L1561-L1562
 */
export function resolveTarget(
    dest: SSHDestination,
    sshconfig: Pick<SSHConfiguration, 'getHostConfiguration'>,
    localUser: () => string
): { config: HostConfiguration; hostName: string; user: string; port: number } {
    const config = sshconfig.getHostConfiguration(dest.hostname, dest.user);
    return { config, ...resolveProxyJumpHop(dest, { HostName: config.HostName, User: config.User, Port: config.Port }, localUser) };
}

/** Fork: one jump host to dial, with its own configuration. */
export interface ProxyJumpHop {
    readonly dest: SSHDestination;
    readonly config: Record<string, string>;
}

/** Fork: a chain of jump hosts that never ends; not retryable (the config will not change). */
export class ProxyJumpLoopError extends Error {
    constructor(path: readonly string[]) {
        super(`ProxyJump loops: ${path.join(' -> ')}`);
        this.name = 'ProxyJumpLoopError';
    }
}

/**
 * Fork (upstream #338): every jump host to dial for `target`, in order, and the
 * ProxyCommand that reaches the first of them, if any. Upstream used to dial the entries of
 * the target's own `ProxyJump` and nothing else, so a jump host behind another one was
 * dialled directly and timed out.
 *
 * Only the *first* entry of a list follows its own configuration, as in OpenSSH: for
 * `ProxyJump a,b` it runs `ssh -J a … b`, and that `-J` overrides whatever proxy `b` is
 * configured with. (Upstream's port expands every entry.)
 *
 * A host whose ProxyJump names the host itself — a `Host *` block that also covers the
 * bastion — is reached through the entries before it, or directly: OpenSSH refuses such a
 * config, but it connects today. Any longer loop is a {@link ProxyJumpLoopError}.
 */
export function resolveProxyChain(
    target: ProxyJumpHop,
    getHostConfiguration: (host: string, user?: string) => Record<string, string>,
    localUser: () => string
): { hops: ProxyJumpHop[]; proxyCommand: string | string[] | undefined } {
    // Who a hop really is: `bastion` and `ops@bastion:22` can be the same login.
    const identity = ({ dest, config }: ProxyJumpHop) => {
        const user = dest.user || config['User'] || localUser();
        return `${user}@${dest.hostname.toLowerCase()}:${resolveHopPort(config['Port'], dest.port)}`;
    };
    const hops: ProxyJumpHop[] = [];
    const path = [identity(target)];
    for (let first = target; ;) {
        const choice = chooseProxy(first.config);
        if (choice.kind !== 'jump') {
            return { hops, proxyCommand: choice.kind === 'command' ? choice.value : undefined };
        }
        const listed = choice.value.split(',').map((entry) => entry.trim()).filter((entry) => !!entry).map((entry): ProxyJumpHop => {
            // An entry may also be an `ssh://[user@]host[:port]` URI (ssh_config(5)).
            const dest = SSHDestination.parse(entry.replace(/^ssh:\/\//i, ''));
            return { dest, config: getHostConfiguration(dest.hostname, dest.user) };
        });
        const itself = listed.findIndex((entry) => identity(entry) === path[0]);
        const entries = itself === -1 ? listed : listed.slice(0, itself);
        if (!entries.length) {
            return { hops, proxyCommand: undefined };
        }
        const next = identity(entries[0]);
        if (path.includes(next)) {
            throw new ProxyJumpLoopError([next, ...path.slice(0, path.indexOf(next) + 1)].reverse());
        }
        hops.unshift(...entries);
        path.unshift(next);
        first = entries[0];
    }
}

/**
 * Fork (upstream #198): the `%` tokens ssh_config(5) allows in `IdentityFile`, `IdentityAgent`
 * and `UserKnownHostsFile` — all of them — for one target: the destination or a jump host,
 * each with its own values. As in OpenSSH's ssh.c (`cinfo`):
 *  - `%h` is lower-cased, and so is a HostKeyAlias in `%k`; the name as typed (`%n`) is not;
 *  - `%j` is only the *host* of the last ProxyJump entry, whatever the manual says ("the
 *    contents of the ProxyJump option"): `jumpHost`, the host this one is reached through;
 *  - `%C` is the SHA-1 of `%l%h%p%r%j`. Before OpenSSH 9.7 or so `%j` was not part of it,
 *    which only shows for a target behind a jump host.
 *
 * Getters, because `os.userInfo()` throws for a UID with no passwd entry (containers): only a
 * config that uses `%u` or `%i` may fail on that.
 */
export function identityTokens(target: { hostName: string; alias: string; port: number; user: string; hostKeyAlias?: string; jumpHost: string }): Record<string, string> {
    const host = asciiLowerCase(target.hostName);
    return {
        get C() { return crypto.createHash('sha1').update(`${os.hostname()}${host}${target.port}${target.user}${target.jumpHost}`).digest('hex'); },
        d: os.homedir(),
        h: host,
        get i() { return String(os.userInfo().uid); },
        j: target.jumpHost,
        k: target.hostKeyAlias ? asciiLowerCase(target.hostKeyAlias) : target.alias,
        L: os.hostname().split('.')[0],
        l: os.hostname(),
        n: target.alias,
        p: String(target.port),
        r: target.user,
        get u() { return os.userInfo().username; },
    };
}

/**
 * Fork: the agent socket for one target, as OpenSSH reads `IdentityAgent`: `none` means no
 * agent, `SSH_AUTH_SOCK` and `$NAME` name an environment variable, anything else is a path
 * with `%` tokens. Unset, it is the environment's agent. Upstream took all of them as paths.
 */
export function resolveAgentSocket(
    identityAgent: string | undefined,
    tokens: Record<string, string>,
    env: Readonly<Record<string, string | undefined>> = process.env,
    windows: boolean = isWindows
): string | undefined {
    const inherited = env['SSH_AUTH_SOCK'] || (windows ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
    if (!identityAgent || identityAgent === 'SSH_AUTH_SOCK') {
        return inherited ? untildify(inherited) : undefined;
    }
    if (identityAgent.toLowerCase() === 'none') {
        return undefined;
    }
    const variable = /^\$(?:\{(\w+)\}|(\w+))$/.exec(identityAgent);
    if (variable) {
        return env[variable[1] || variable[2]] || undefined;
    }
    return untildify(expandTokens(identityAgent, tokens));
}

/** Fork: a `UserKnownHostsFile` we cannot make sense of; not retryable (the config will not change). */
export class KnownHostsConfigError extends Error {
    constructor(entry: string, reason: string) {
        super(`Cannot verify the host key: UserKnownHostsFile "${entry}" cannot be used (${reason})`);
        this.name = 'KnownHostsConfigError';
    }
}

/**
 * Fork: `UserKnownHostsFile` with its `%` tokens and `${VAR}` expanded, for one target.
 * (`GlobalKnownHostsFile` takes neither, ssh_config(5).)
 *
 * An entry that cannot be expanded ends the connect, as in OpenSSH. Dropping it, or looking
 * for a file of that literal name, would find nothing on file for the host, and a *changed*
 * key would then get the first-connect prompt instead of a refusal. For the same reason the
 * result may not be empty or `none`, and a value may not lead to another file: host and user
 * can come from a link, and `known_hosts.d/%r` must not let its sender pick the file that
 * vouches for them.
 */
export function expandKnownHostsFiles(
    value: string | string[] | undefined,
    tokens: Readonly<Record<string, string>>,
    env: Readonly<Record<string, string | undefined>> = process.env
): string | string[] | undefined {
    const expand = (entry: string): string => {
        const refuse = (reason: string): never => { throw new KnownHostsConfigError(entry, reason); };
        if (!/%|\$\{/.test(entry)) {
            return entry;
        }
        // One pass, so a `%` or `${` inside a value is not expanded again.
        const expanded = entry.replace(/%([^]?)|\$\{([^}]*)(\}?)/g, (_match, token: string | undefined, name: string, end: string) => {
            if (token === undefined) {
                return (end ? env[name] : undefined) ?? refuse(`\${${name}${end} is not set or not closed`);
            }
            if (token === '%') {
                return '%';
            }
            if (!Object.prototype.hasOwnProperty.call(tokens, token)) {
                return refuse(`%${token} is not supported here`);
            }
            let text = '';
            try {
                text = tokens[token];
            } catch (err) {
                refuse(err instanceof Error ? err.message : String(err));
            }
            // Not a HostKeyAlias, which is the user's own.
            const fromAuthority = 'hnr'.includes(token) || (token === 'k' && text === tokens.n);
            if (fromAuthority && (/^\.{1,2}$/.test(text) || text.includes('/') || (isWindows && text.includes('\\')))) {
                refuse(`the %${token} value is not a plain file name`);
            }
            return text;
        });
        return !expanded || expanded.toLowerCase() === 'none' ? refuse('it names no file') : expanded;
    };
    return Array.isArray(value) ? value.map(expand) : value === undefined ? undefined : expand(value);
}

/**
 * Fork: whether the config asks for `StrictHostKeyChecking yes`: refuse a host that is not on
 * file instead of asking about it. Only ever stricter — `no` and `accept-new` would skip the
 * question, and are not honoured.
 *
 * Not when ssh could know a key that we do not see — from a command, from DNS, or under a
 * canonical name: refusing would lock the user out of a host `ssh` connects to, so we ask.
 * (A certificate authority is the fourth such case; `verifyKnownHost` reports it.)
 *
 * Options are looked up in any spelling: the config keeps the user's.
 */
export function refusesUnknownHosts(hostConfig: Readonly<Record<string, unknown>>): boolean {
    const option = (wanted: string): string => {
        const value = Object.entries(hostConfig).find(([name]) => name.toLowerCase() === wanted)?.[1];
        return (Array.isArray(value) ? value.join(' ') : typeof value === 'string' ? value : '').trim().toLowerCase();
    };
    return ['yes', 'true'].includes(option('stricthostkeychecking'))
        && ['knownhostscommand', 'verifyhostkeydns', 'canonicalizehostname'].every((name) => ['', 'no', 'false', 'none'].includes(option(name)));
}

/** Fork: a target's `PreferredAuthentications`, in its order — a jump host has its own. */
export function resolvePreferredAuthentications(value: string | undefined): string[] {
    return value ? value.split(',').map(s => s.trim()) : ['publickey', 'password', 'keyboard-interactive'];
}
