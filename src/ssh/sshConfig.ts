import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import SSHConfig, { type Match, Directive, Line, Section } from 'ssh-config';
import * as vscode from 'vscode';
import { exists as fileExists, normalizeToSlash, untildify } from '../common/files';
import { isWindows } from '../common/platform';
import { glob } from 'glob';
import { evaluateSSHConfig } from './configEvaluator';
import { matchPattern } from './patternMatch';

// Only a few directives might return an array
// https://github.com/cyjake/ssh-config/blob/master/src/ssh-config.ts#L10
export type HostConfiguration = {
    CanonicalDomains?: string | string[];
    GlobalKnownHostsFile?: string | string[];
    Host?: string | string[];
    IPQoS?: string | string[];
    Match?: string | string[];
    ProxyCommand?: string | string[];
    SendEnv?: string | string[];
    UserKnownHostsFile?: string | string[];
} & Record<string, string>;

const systemSSHConfig = isWindows ? path.resolve(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'ssh\\ssh_config') : '/etc/ssh/ssh_config';
const defaultSSHConfigPath = path.resolve(os.homedir(), '.ssh/config');

export function getSSHConfigPath() {
    const sshConfigPath = vscode.workspace.getConfiguration('remote.SSH').get<string>('configFile');
    return sshConfigPath ? untildify(sshConfigPath) : defaultSSHConfigPath;
}

function isDirective(line: Line): line is Directive {
    return line.type === SSHConfig.DIRECTIVE;
}

function isHostSection(line: Line): line is Section {
    return isDirective(line) && line.param === 'Host' && !!line.value && !!(line as Section).config;
}

// `Host` *and* `Match` open a nested block, and anything that walks the tree
// (name normalization, Include expansion, host listing) must descend into both.
// Keyed on the presence of `config` rather than on `param` because `Match` sections
// are the case we kept missing: ssh-config leaves a directive's `param` as written, so
// a `Match` block we skipped surfaced as lowercase `hostname`/`user`/`port` and every
// caller reading `HostName` saw `undefined`.
function isNestedSection(line: Line): line is Section {
    return isDirective(line) && !!(line as Section).config;
}

function isIncludeDirective(line: Line): line is Section {
    return isDirective(line) && line.param === 'Include' && !!line.value;
}

// Fork: port of upstream #358 — names a system-wide fragment declares for its own proxy
// (`.host` and `machine/.host` in systemd), not hosts the user configured: never listed.
function isSpecialHost(value: string) {
    return /(^|\/)\./.test(value);
}

const SSH_CONFIG_PROPERTIES: Record<string, string> = {
    'host': 'Host',
    'hostname': 'HostName',
    'user': 'User',
    'port': 'Port',
    'identityagent': 'IdentityAgent',
    'identitiesonly': 'IdentitiesOnly',
    'identityfile': 'IdentityFile',
    'forwardagent': 'ForwardAgent',
    'preferredauthentications': 'PreferredAuthentications',
    'proxyjump': 'ProxyJump',
    'proxycommand': 'ProxyCommand',
    'include': 'Include',
    // Fork: read by the host verifier and the connect config's keepalive.
    'userknownhostsfile': 'UserKnownHostsFile',
    'globalknownhostsfile': 'GlobalKnownHostsFile',
    'hostkeyalias': 'HostKeyAlias',
    'serveraliveinterval': 'ServerAliveInterval',
    'serveralivecountmax': 'ServerAliveCountMax',
    'sendenv': 'SendEnv',
    // Fork: read by the evaluator (configEvaluator.ts).
    'canonicalizehostname': 'CanonicalizeHostname',
    'canonicaldomains': 'CanonicalDomains',
    'certificatefile': 'CertificateFile',
};

function normalizeProp(prop: Directive) {
    prop.param = SSH_CONFIG_PROPERTIES[prop.param.toLowerCase()] || prop.param;
}

function normalizeSSHConfig(config: SSHConfig) {
    for (const line of config) {
        if (isDirective(line)) {
            normalizeProp(line);
        }
        if (isNestedSection(line)) {
            normalizeSSHConfig(line.config);
        }
    }
    return config;
}

/**
 * Fork: the pathname patterns of one `Include` directive, as OpenSSH reads it:
 * separated by whitespace only, a quoted one being the way to write a pathname with
 * spaces. ssh-config (5.3+) hands the value over already split that way — a list of
 * `{ val }` words when there are several, a plain string when there is one, quotes
 * stripped — so there is nothing left to split.
 *
 * Upstream split the value on commas instead (and only on commas). A comma is part of
 * the pathname in OpenSSH, so `Include a.conf,b.conf` now names the one file
 * `a.conf,b.conf`; write `Include a.conf b.conf`.
 */
export function includePatterns(value: Directive['value']): string[] {
    const words = typeof value === 'string' ? [value] : value.map(({ val }) => val);
    return words.map(s => s.trim()).filter(s => !!s);
}

// OpenSSH caps nested Include expansion at 16 levels (sshd's `includedepth`)
// and errors out beyond that; we mirror the cap but degrade gracefully
// (stop expanding further) rather than throwing, since a malformed/cyclic
// config shouldn't take down the whole extension.
const MAX_INCLUDE_DEPTH = 16;

/** Fork: where a note about an `Include` that needs the user's attention goes (the caller's log). */
export type IncludeWarning = (message: string) => void;

// Walks `config` looking for Include directives to expand in place, and
// recurses into Host/Match sections so a host-scoped Include (inside a
// `Host foo { Include ... }` block) is honoured too, not just top-level ones.
// `includeDir` is where a relative Include resolves: OpenSSH reads it against ~/.ssh for the
// user config and against the system config's own directory for the system config.
async function resolveIncludes(config: SSHConfig, includeDir: string, visited: Set<string>, warn: IncludeWarning): Promise<void> {
    const includedConfigs: [number, SSHConfig[]][] = [];
    for (let i = 0; i < config.length; i++) {
        const line = config[i];
        if (isIncludeDirective(line)) {
            // Fork: the pathname list — see includePatterns().
            const values = includePatterns(line.value);
            const configs: SSHConfig[] = [];
            for (const value of values) {
                const includePaths = await glob(normalizeToSlash(untildify(value)), {
                    absolute: true,
                    cwd: normalizeToSlash(includeDir),
                    // Fork: `Include conf.d/*` also matches a directory in there; reading it failed
                    // the whole config.
                    nodir: true
                });
                // Fork: glob(3) sorts, npm's glob does not, and the first value of a directive wins:
                // whether `10-work` beat `90-defaults` depended on the order on disk.
                includePaths.sort();
                // Fork: upstream split Include on commas; OpenSSH (and now this) does not, so
                // a legacy `Include a.conf,b.conf` names one file that is not there. Say so.
                if (!includePaths.length && value.includes(',')) {
                    warn(`Include "${value}" matches no file. Include paths are separated by spaces, not commas — write each path separated by a space.`);
                }
                for (const p of includePaths) {
                    configs.push(await parseSSHConfigFromFile(p, includeDir, warn, visited));
                }
            }
            includedConfigs.push([i, configs]);
        } else if (isNestedSection(line)) {
            await resolveIncludes(line.config, includeDir, visited, warn);
        }
    }
    for (const [idx, includeConfigs] of includedConfigs.reverse()) {
        config.splice(idx, 1, ...includeConfigs.flat());
    }
}

async function parseSSHConfigFromFile(filePath: string, includeDir: string, warn: IncludeWarning, visited: Set<string> = new Set()): Promise<SSHConfig> {
    // Guard against Include cycles (self-include, mutual A<->B include) and
    // runaway include chains, both of which would otherwise hang the
    // resolver by recursing forever. `visited` tracks the ancestor chain for
    // this branch only, so a diamond-shaped Include (two branches pulling in
    // the same, non-cyclic file) is still expanded normally.
    const resolvedPath = path.resolve(filePath);
    if (visited.has(resolvedPath) || visited.size >= MAX_INCLUDE_DEPTH) {
        return SSHConfig.parse('');
    }

    let content = '';
    if (await fileExists(filePath)) {
        content = (await fs.promises.readFile(filePath, 'utf8')).trim();
    }
    const config = normalizeSSHConfig(SSHConfig.parse(content));

    const nestedVisited = new Set(visited);
    nestedVisited.add(resolvedPath);
    await resolveIncludes(config, includeDir, nestedVisited, warn);

    return config;
}

/** Fork: `config` as it reads when every `Match exec` command succeeds, or none does. */
function assumeCommands(config: SSHConfig, succeed: boolean): SSHConfig {
    return config.map((line) => {
        if (!isNestedSection(line)) {
            return line;
        }
        const section = { ...line, config: assumeCommands(line.config, succeed) };
        if (line.param === 'Host') {
            return section;
        }
        const words = typeof line.value === 'string' ? [line.value] : line.value.map(({ val }) => val);
        const assumed: string[] = [];
        for (let i = 0; i < words.length; i++) {
            const word = words[i];
            if (/^!?exec$/i.test(word)) {
                assumed.push(word.startsWith('!') === succeed ? '!all' : 'all');
                i++; // the command
            } else if (/^!?(all|canonical|final)$/i.test(word)) {
                assumed.push(word);
            } else {
                assumed.push(word, words[++i]);
            }
        }
        const { value, criteria } = SSHConfig.parse(`Match ${assumed.map((word) => `"${word.replace(/"/g, '\\"')}"`).join(' ')}`)[0] as Match;
        return { ...section, value, criteria };
    }) as SSHConfig;
}

/**
 * Fork: port of upstream #241 — the variables of `env` that `SendEnv` names: patterns with
 * `*` and `?`, already rid of what a `-pattern` took back. The server's `AcceptEnv` still
 * decides which it takes. The values may be secrets: never log them.
 */
export function sendEnvVariables(sendEnv: string | string[] | undefined, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const patterns = ([] as string[]).concat(sendEnv ?? []);
    const variables: Record<string, string> = {};
    for (const [name, value] of Object.entries(env)) {
        if (value !== undefined && patterns.some((pattern) => matchPattern(name, pattern))) {
            variables[name] = value;
        }
    }
    return variables;
}

export default class SSHConfiguration {

    // The system config is a parameter so a caller (a test) can pin it: the default reads the
    // host's real /etc/ssh/ssh_config, whose hosts differ machine to machine.
    // Fork: `warn` receives Include problems worth telling the user (see resolveIncludes); it
    // defaults to nothing, so the callers that only list hosts stay silent.
    static async loadFromFS(systemConfigPath: string = systemSSHConfig, warn: IncludeWarning = () => undefined): Promise<SSHConfiguration> {
        const config = await parseSSHConfigFromFile(getSSHConfigPath(), path.dirname(defaultSSHConfigPath), warn);
        config.push(...await parseSSHConfigFromFile(systemConfigPath, path.dirname(systemConfigPath), warn));

        return new SSHConfiguration(config);
    }

    constructor(private sshConfig: SSHConfig) {
        normalizeSSHConfig(sshConfig);
    }

    getAllConfiguredHosts(): string[] {
        const hosts = new Set<string>();
        // Fork: port of upstream #332/#340 — hosts from an `Include` below a `Host` or `Match`
        // line sit inside that block. All are listed, also those the block keeps from applying.
        const collect = (config: SSHConfig) => {
            for (const line of config) {
                if (isHostSection(line)) {
                    // `Host` accepts a space-separated list of patterns (e.g. `Host dev staging`);
                    // every name in the list is a distinct host, not just the first one.
                    const values = Array.isArray(line.value) ? line.value.map(v => v.val) : [line.value];
                    for (const value of values) {
                        const isPattern = /^!/.test(value) || /[?*]/.test(value);
                        if (!isPattern && !isSpecialHost(value)) {
                            hosts.add(value);
                        }
                    }
                }
                if (isNestedSection(line)) {
                    collect(line.config);
                }
            }
        };
        collect(this.sshConfig);

        return [...hosts.keys()];
    }

    /**
     * What the config says about connecting to `host`. Runs `Match exec` commands and
     * `CanonicalizeHostname` lookups, as ssh does.
     *
     * Fork: evaluated by `configEvaluator.ts`, not ssh-config's `compute()`. `user` is the one
     * the destination names (`user@host`), for `Match user`.
     */
    getHostConfiguration(host: string, user?: string): HostConfiguration {
        return evaluateSSHConfig(this.sshConfig, { host, user, runCommands: true }) as HostConfiguration;
    }

    /**
     * Fork: what versions up to 1.5.1 read about `host` in this config. Only for the names they
     * gave its terminal sessions, which an upgrade has to find again (`workspaceIdentity.ts`).
     * NEVER connect by it: ssh-config's `compute()` skips nested sections, lets `web?` match
     * `web`, and does not know the user the destination names.
     *
     * Unlike 1.5.1 it runs no `Match exec` command (it would be one more run per connect, for a
     * name). With such blocks there are two readings, for commands that succeed and that do not;
     * where some succeeded and others did not, 1.5.1's own can be neither.
     */
    getFormerNamingConfigurations(host: string): HostConfiguration[] {
        return [true, false].map((succeed) => assumeCommands(this.sshConfig, succeed).compute(host) as HostConfiguration);
    }

    /**
     * Fork: the host's configuration for display only (tree tooltip, quick pick). Never runs a
     * command and never looks the host up in DNS: listing hosts must not do either once per
     * host. A `Match exec` criterion counts as not matching.
     */
    getDisplayConfiguration(host: string): HostConfiguration {
        return evaluateSSHConfig(this.sshConfig, { host, runCommands: false }) as HostConfiguration;
    }
}
