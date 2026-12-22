import * as os from 'os';
import SSHConfig from 'ssh-config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isFatalResolveError, ProxyCommandRejectedError } from '../src/connectFailure';
import { ServerInstallError } from '../src/serverSetup';
import { expandKnownHostsFiles, expandTokens, identityTokens, KnownHostsConfigError, ProxyJumpLoopError, resolveAgentSocket, resolvePreferredAuthentications, resolveTarget } from '../src/ssh/connectTarget';
import { knownHostsFiles } from '../src/ssh/hostfile';
import SSHConfiguration from '../src/ssh/sshConfig';
import SSHDestination from '../src/ssh/sshDestination';

const target = { hostName: 'box.example.com', alias: 'box', port: 2222, user: 'me', jumpHost: '' };

// `IdentityFile ~/.ssh/id_%h` was looked up under that literal name (upstream #198).
describe('identityTokens', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('expands the tokens of ssh_config(5) with the values of the target', () => {
        const tokens = identityTokens(target);
        expect(expandTokens('%d/%n_%h_%p_%r', tokens)).toBe(`${os.homedir()}/box_box.example.com_2222_me`);
        expect(expandTokens('%L|%l|%u|%i', tokens)).toBe([os.hostname().split('.')[0], os.hostname(), os.userInfo().username, os.userInfo().uid].join('|'));
        expect(expandTokens('100%%_%x', tokens)).toBe('100%_%x');
    });

    it('takes %k from HostKeyAlias, else from the name as typed', () => {
        expect(identityTokens(target).k).toBe('box');
        expect(identityTokens({ ...target, hostKeyAlias: 'alias' }).k).toBe('alias');
    });

    // Vectors printed by OpenSSH 9.6p1 itself, not computed here: in a UTS namespace named
    // client.example.org, `ssh -F config -O check -o ControlPath='/x/%C' <host>` reports the
    // expanded path without connecting. The definition is the same in 10.0 (ssh.c, cinfo).
    describe('agrees with ssh', () => {
        beforeEach(() => {
            vi.mocked(os.hostname).mockReturnValue('client.example.org');
        });

        const ssh = { hostName: 'box.example.com', alias: 'box', port: 22, user: 'me', jumpHost: '' };

        it.each([
            ['no jump host', { ...ssh, hostName: 'Box.Example.COM', port: 2222 }, '487b25382dfda3e335582a7e7f867235aaf28e40'],
            ['ProxyJump none, or a ProxyCommand', ssh, '78ec65cc19c896cb93ee9b493eae78f8d2b487a1'],
            ['ProxyJump ops@bastion:2200', { ...ssh, jumpHost: 'bastion' }, '03f9fd5608fd2983e89a21d8982ed7c7baab87e7'],
            ['ProxyJump first,ops@Second:2200', { ...ssh, jumpHost: 'Second' }, '5d73512e68f62e17f8740d89516fca8f1e909e98'],
            ['ProxyJump ops@[::1]:2200', { ...ssh, jumpHost: '::1' }, '335c419c41f14b9dc7b570b52d1141c09332820d'],
            ['a jump host itself: -J me@earlier:2200', { ...ssh, hostName: 'hop.example.com', alias: 'hop', port: 2201, user: 'ops', jumpHost: 'earlier' }, 'd73c9c3ac97cf61a1c24a05937452f5580e2ce80'],
        ])('on %%C with %s', (_name, values, hash) => {
            expect(expandTokens('%C', identityTokens(values))).toBe(hash);
        });

        it('on the case of each name, and the two forms of the local one', () => {
            const tokens = identityTokens({ ...ssh, hostName: 'Box.Example.COM', alias: 'Plain', jumpHost: 'Second' });
            expect(expandTokens('%j|%h|%k|%n|%L|%l', tokens)).toBe('Second|box.example.com|Plain|Plain|client|client.example.org');
            expect(expandTokens('%k', identityTokens({ ...ssh, hostKeyAlias: 'Ali' }))).toBe('ali');
        });

        // ssh_config(5) TOKENS, for IdentityFile, IdentityAgent and UserKnownHostsFile.
        it.each([...'%Cdhijkl' + 'Lnpru'])('on knowing %%%s', (token) => {
            const tokens = identityTokens({ ...ssh, jumpHost: 'bastion' });
            expect(expandTokens(`/x/%${token}`, tokens)).not.toBe(`/x/%${token}`);
            expect(expandKnownHostsFiles(`/x/%${token}`, tokens)).toBe(expandTokens(`/x/%${token}`, tokens));
        });
    });

    it('needs the local user only for a config that names it', () => {
        vi.mock('os', async (importOriginal) => {
            const original = await importOriginal<typeof os>();
            return { ...original, userInfo: vi.fn(original.userInfo), hostname: vi.fn(original.hostname) };
        });
        vi.mocked(os.userInfo).mockImplementation(() => { throw new Error('no passwd entry'); });
        expect(expandTokens('%h', identityTokens(target))).toBe('box.example.com');
        expect(() => expandTokens('%u', identityTokens(target))).toThrow('no passwd entry');
    });
});

// The resolver dials this target, and the terminal layer names its sessions after it.
describe('resolveTarget', () => {
    const config = new SSHConfiguration(SSHConfig.parse('Match originalhost box user admin\n    HostName admin.lan\n    Port 2200\nHost box\n    HostName box.lan\n    User me\n'));
    const target = (dest: string) => resolveTarget(SSHDestination.parse(dest), config, () => 'local');

    it('evaluates the config for the user the destination names', () => {
        expect(target('admin@box')).toMatchObject({ hostName: 'admin.lan', user: 'admin', port: 2200 });
        expect(target('box')).toMatchObject({ hostName: 'box.lan', user: 'me', port: 22 });
    });

    it('lets the destination win over the config', () => {
        expect(target('admin@box:2300')).toMatchObject({ user: 'admin', port: 2300 });
        expect(target('elsewhere')).toMatchObject({ hostName: 'elsewhere', user: 'local', port: 22 });
    });
});

// `UserKnownHostsFile ~/.ssh/known_hosts.d/%k` was read, and written, under that literal name.
// Whatever goes wrong here must not read as "nothing on file": a changed key would then get
// the harmless first-connect prompt instead of a refusal.
describe('expandKnownHostsFiles', () => {
    const tokens = identityTokens(target);
    const env = { DIR: '/keys', EMPTY: '', NOTHING: 'none' };
    const expand = (value: string | string[] | undefined, from = tokens) => expandKnownHostsFiles(value, from, env);

    it('expands tokens and ${VAR}, in one file or several', () => {
        expect(expand('~/.ssh/known_hosts.d/%k')).toBe('~/.ssh/known_hosts.d/box');
        expect(expand(['${DIR}/%r@%h-%p', '/plain', '/100%%'])).toEqual(['/keys/me@box.example.com-2222', '/plain', '/100%']);
    });

    it('leaves unset, none and a bare $ as they are', () => {
        expect(expand(undefined)).toBeUndefined();
        expect(expand('none')).toBe('none');
        expect(expand('/cost$DIR')).toBe('/cost$DIR');
    });

    it('does not expand what a value contains', () => {
        expect(expand('/k/%r', identityTokens({ ...target, user: '${DIR}%h' }))).toBe('/k/${DIR}%h');
    });

    it.each([
        ['an unset variable', '${MISSING}/known_hosts'],
        ['a variable without an end', '${DIR/known_hosts'],
        ['nothing left', '${EMPTY}'],
        ['a value that would turn verification records off', '${NOTHING}'],
        ['an unknown token', '/keys/%x'],
        ['a token ssh takes only in other options', '/keys/%T'],
        ['a trailing %', '/keys/%'],
    ])('refuses the connection for %s, naming the entry', (_name, value) => {
        expect(() => expand(['/plain', value])).toThrow(KnownHostsConfigError);
        expect(() => expand(['/plain', value])).toThrow(value);
        expect(isFatalResolveError(new KnownHostsConfigError(value, 'x'), { hostKeyRefused: undefined, linkLost: false })).toBe(true);
    });

    it('takes a HostKeyAlias with a slash: it is the user\'s own', () => {
        expect(expand('/keys/kh.%k', identityTokens({ ...target, hostKeyAlias: 'team/box' }))).toBe('/keys/kh.team/box');
        expect(() => expand('/keys/kh.%k', identityTokens({ ...target, alias: 'team/box' }))).toThrow(KnownHostsConfigError);
    });

    // `admin@box` is a link anybody can send; it must not choose the file that vouches for them.
    it.each(['../../project/planted', '..', '.'])('refuses a user name that would lead to another file: %s', (user) => {
        expect(() => expand('/keys/%r', identityTokens({ ...target, user }))).toThrow(KnownHostsConfigError);
    });

    it('cannot end up as "no file"', () => {
        expect(knownHostsFiles(expand('${DIR}/%h'), 'none')).toEqual({ user: ['/keys/box.example.com'], global: [] });
    });

    it('needs the local user only for a config that names it', () => {
        vi.mocked(os.userInfo).mockImplementationOnce(() => { throw new Error('no passwd entry'); });
        expect(() => expand('/keys/%u')).toThrow(KnownHostsConfigError);
    });
});

describe('resolveAgentSocket', () => {
    const tokens = identityTokens(target);
    const env = { SSH_AUTH_SOCK: '/env/agent', OTHER: '/other/agent' };
    const resolve = (value: string | undefined, windows = false, from: Record<string, string> = env) => resolveAgentSocket(value, tokens, from, windows);

    it('is the agent of the environment when unset', () => {
        expect(resolve(undefined)).toBe('/env/agent');
        expect(resolve(undefined, false, {})).toBeUndefined();
        expect(resolve(undefined, true, {})).toBe('\\\\.\\pipe\\openssh-ssh-agent');
    });

    it('is a path, with ~ and % expanded', () => {
        expect(resolve('~/.agent/%h.sock')).toBe(`${os.homedir()}/.agent/box.example.com.sock`);
    });

    it('is no agent for none, on Windows too', () => {
        expect(resolve('none')).toBeUndefined();
        expect(resolve('none', true)).toBeUndefined();
    });

    it('is an environment variable for SSH_AUTH_SOCK and $NAME', () => {
        expect(resolve('SSH_AUTH_SOCK')).toBe('/env/agent');
        expect(resolve('$OTHER')).toBe('/other/agent');
        expect(resolve('${OTHER}')).toBe('/other/agent');
        expect(resolve('$MISSING')).toBeUndefined();
    });

    it('is a path with ${NAME} in it, and none when that is not set', () => {
        const from = { RUNTIME: '/run/%h', DIR: 'a' };
        expect(resolve('${RUNTIME}/${DIR}/%n.sock', false, from)).toBe('/run/%h/a/box.sock');
        expect(resolve('${MISSING}/agent.sock')).toBeUndefined();
    });
});

describe('resolvePreferredAuthentications', () => {
    it('keeps the order written, or uses ours', () => {
        expect(resolvePreferredAuthentications('keyboard-interactive, password')).toEqual(['keyboard-interactive', 'password']);
        expect(resolvePreferredAuthentications(undefined)).toEqual(['publickey', 'password', 'keyboard-interactive']);
    });
});

// NotAvailable makes VS Code give up ("Cannot reconnect. Please reload the window"), so it is
// for what a retry cannot change; anything the network can cause must stay retryable.
describe('isFatalResolveError', () => {
    const attempt = { hostKeyRefused: undefined, linkLost: false };

    it.each([
        ['a failed install', new ServerInstallError('no')],
        ['a refused ProxyCommand', new ProxyCommandRejectedError('no')],
        ['a ProxyJump loop', new ProxyJumpLoopError(['a', 'b', 'a'])],
        ['an invalid configuration (rejected with a string)', 'Invalid SSH connection configuration'],
    ])('gives up on %s', (_name, error) => {
        expect(isFatalResolveError(error, attempt)).toBe(true);
    });

    it('gives up on a refused host key, whatever error the connection ended with', () => {
        const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        expect(isFatalResolveError(reset, attempt)).toBe(false);
        expect(isFatalResolveError(reset, { ...attempt, hostKeyRefused: 'for good' })).toBe(true);
    });

    it('waits out a key that changed on a reconnect, whatever error the connection ended with', () => {
        expect(isFatalResolveError(new ServerInstallError('x'), { ...attempt, hostKeyRefused: 'for now' })).toBe(false);
    });

    it('retries an install that a dropped link cut short', () => {
        expect(isFatalResolveError(new ServerInstallError('Failed parsing'), { ...attempt, linkLost: true })).toBe(false);
    });

    it('retries a failed login: an agent may be unlocked by then', () => {
        expect(isFatalResolveError(new Error('All configured authentication methods failed'), attempt)).toBe(false);
    });
});
