import * as cp from 'child_process';
import * as os from 'os';
import SSHConfig, { Directive, Line, Section } from 'ssh-config';
import { asciiLowerCase, matchPattern, matchPatternList } from './patternMatch';

/**
 * What an ssh_config says about one host. ssh-config parses the file; its own `compute()` is
 * not used, because it skips a section inside a section — what an `Include` below a `Host`
 * or `Match` line brings in (upstream #332, #340) — and gives no say over its DNS lookups.
 * The rules are `readconf.c`'s; `ssh -G -F <file> <host>` shows what OpenSSH makes of a file.
 */

export type EvaluatedConfig = Record<string, string | string[]>;

export interface EvaluationTarget {
    /** The name to connect to, as given: what `Host` and `Match originalhost` compare. */
    readonly host: string;
    /** The user the destination names (`user@host`): beats `User`, and `Match user` sees it. */
    readonly user?: string;
    /** Run `Match exec` commands and `CanonicalizeHostname` lookups. Both block until done. */
    readonly runCommands: boolean;
}

/** Directives that add up over the whole file; of any other, the first value wins. */
const LIST_DIRECTIVES = new Set(['IdentityFile', 'CertificateFile', 'LocalForward', 'RemoteForward', 'DynamicForward']);

const MATCH_KEYWORDS_WITHOUT_ARGUMENT = new Set(['all', 'canonical', 'final']);

function isDirective(line: Line): line is Directive {
    return line.type === SSHConfig.DIRECTIVE;
}

function isSection(line: Line): line is Section {
    return isDirective(line) && !!(line as Section).config;
}

function words(value: Directive['value']): string[] {
    return typeof value === 'string' ? [value] : value.map(({ val }) => val);
}

/** A directive's value as callers read it. ProxyCommand is one command line, quotes included. */
function readValue({ param, value }: Directive): string | string[] {
    if (typeof value === 'string') {
        return value;
    }
    if (param !== 'ProxyCommand') {
        return words(value);
    }
    return value.map(({ val, separator, quoted }) => `${separator}${quoted ? `"${val.replace(/"/g, '\\"')}"` : val}`).join('').trim();
}

interface Criterion {
    readonly negated: boolean;
    readonly keyword: string;
    readonly argument: string;
}

function matchCriteria(section: Section): Criterion[] {
    const criteria: Criterion[] = [];
    const values = words(section.value);
    for (let i = 0; i < values.length; i++) {
        const negated = values[i].startsWith('!');
        const keyword = values[i].substring(negated ? 1 : 0).toLowerCase();
        criteria.push({ negated, keyword, argument: MATCH_KEYWORDS_WITHOUT_ARGUMENT.has(keyword) ? '' : values[++i] ?? '' });
    }
    return criteria;
}

/** Any `Match final` makes ssh read the file twice, also one in a block that does not apply. */
function wantsFinalPass(lines: SSHConfig): boolean {
    return lines.some((line) => isSection(line)
        && ((line.param !== 'Host' && matchCriteria(line).some(({ keyword }) => keyword === 'final')) || wantsFinalPass(line.config)));
}

function localUser(): string {
    try {
        return os.userInfo().username;
    } catch {
        // No passwd entry for this uid (containers).
        return process.env.USER || process.env.USERNAME || '';
    }
}

/** Whether `command` succeeds, or `undefined` when it could not be run or was killed. */
function commandSucceeds(command: string): boolean | undefined {
    const { status } = cp.spawnSync(command, { shell: true });
    return status === null ? undefined : status === 0;
}

function resolvesInDns(name: string): boolean {
    const { status, stderr } = cp.spawnSync('nslookup', [name]);
    return status === 0 && !/can't find/.test(stderr.toString());
}

/** `config` needs its directive names in canonical spelling (see `normalizeSSHConfig`). */
export function evaluateSSHConfig(config: SSHConfig, { host, user, runCommands }: EvaluationTarget): EvaluatedConfig {
    const result: EvaluatedConfig = user ? { User: user } : {};
    // The name `Host` compares: the one given, or in the final pass the one it resolved to.
    let currentHost = host;
    let finalPass = false;

    const text = (name: string): string | undefined => {
        const value = result[name];
        return Array.isArray(value) ? value[0] : value;
    };
    const targetHost = () => (text('HostName') ?? '%h').replace(/%[%h]/g, (token) => token === '%h' ? host : '%');

    const addTo = (name: string, values: string[]) => {
        result[name] = [...new Set([...([] as string[]).concat(result[name] ?? []), ...values])];
    };

    const apply = (directive: Directive) => {
        const { param } = directive;
        if (LIST_DIRECTIVES.has(param)) {
            addTo(param, words(directive.value));
        } else if (param === 'SendEnv') {
            // Fork: #241. `-pattern` takes back the names listed so far that match it.
            for (const word of words(directive.value)) {
                if (word.startsWith('-')) {
                    result[param] = ([] as string[]).concat(result[param] ?? []).filter((name) => !matchPattern(name, word.substring(1)));
                } else {
                    addTo(param, [word]);
                }
            }
        } else if (!Object.prototype.hasOwnProperty.call(result, param)) {
            result[param] = readValue(directive);
        }
    };

    /** `undefined` for a criterion we cannot evaluate: it never matches, negated or not. */
    const holds = (keyword: string, argument: string): boolean | undefined => {
        const hostMatches = (name: string) => matchPatternList(asciiLowerCase(name), asciiLowerCase(argument).split(','));
        switch (keyword) {
            case 'all':
                return true;
            case 'canonical':
            case 'final':
                return finalPass;
            case 'host':
                return hostMatches(targetHost());
            case 'originalhost':
                return hostMatches(host);
            case 'user':
                return matchPatternList(text('User') ?? localUser(), argument.split(','));
            case 'localuser':
                return matchPatternList(localUser(), argument.split(','));
            case 'exec':
                // The command is run as written: a %-token would put a host name, which can
                // come from a link, into a shell command.
                return runCommands ? commandSucceeds(argument) : undefined;
            default:
                return undefined;
        }
    };

    const matches = (section: Section): boolean => section.param === 'Host'
        ? matchPatternList(currentHost, words(section.value))
        // In order, stopping at the first that fails: `Match host x exec …` guards its command.
        : matchCriteria(section).every(({ negated, keyword, argument }) => holds(keyword, argument) === !negated);

    const walk = (lines: SSHConfig) => {
        for (const line of lines) {
            if (!isSection(line)) {
                if (isDirective(line)) {
                    apply(line);
                }
            } else if (matches(line)) {
                walk(line.config);
            }
        }
    };

    walk(config);
    if (runCommands && text('CanonicalizeHostname') === 'yes') {
        const canonicalHost = ([] as string[]).concat(result['CanonicalDomains'] ?? []).map((domain) => `${host}.${domain}`).find(resolvesInDns);
        if (canonicalHost) {
            currentHost = canonicalHost;
            walk(config);
        }
    }
    if (wantsFinalPass(config)) {
        finalPass = true;
        currentHost = targetHost();
        // Settled by now: a HostName in a `Match final` block comes too late.
        result['HostName'] = currentHost.replace(/%/g, '%%');
        walk(config);
    }
    return result;
}
