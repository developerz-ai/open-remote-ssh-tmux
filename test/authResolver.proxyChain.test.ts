import SSHConfig from 'ssh-config';
import { describe, expect, it } from 'vitest';
import { ProxyJumpLoopError, resolveProxyChain } from '../src/ssh/connectTarget';
import SSHConfiguration from '../src/ssh/sshConfig';
import SSHDestination from '../src/ssh/sshDestination';

// `target -> inner -> outer`: only the target's own ProxyJump was read, so `inner` was dialled
// directly and timed out, although `ssh target` worked (upstream #338).
describe('resolveProxyChain', () => {
    function chain(config: string, host: string) {
        const parsed = new SSHConfiguration(SSHConfig.parse(config));
        const configFor = (name: string, user?: string) => parsed.getHostConfiguration(name, user);
        const dest = SSHDestination.parse(host);
        const { hops, proxyCommand } = resolveProxyChain({ dest, config: configFor(dest.hostname, dest.user) }, configFor, () => 'local');
        return { hops: hops.map((hop) => hop.dest.toString()), proxyCommand };
    }

    it('is empty for a host without a proxy', () => {
        expect(chain('Host box\n    User me\n', 'box')).toEqual({ hops: [], proxyCommand: undefined });
    });

    it('keeps the order of a list', () => {
        expect(chain('Host box\n    ProxyJump a, me@b:2222 ,c\n', 'box').hops).toEqual(['a', 'me@b:2222', 'c']);
    });

    it('follows the ProxyJump of a jump host, to the end', () => {
        const config = 'Host box\n    ProxyJump inner\nHost inner\n    ProxyJump mid\nHost mid\n    ProxyJump outer\n';
        expect(chain(config, 'box').hops).toEqual(['outer', 'mid', 'inner']);
    });

    // OpenSSH runs `ssh -J a … b`, and -J overrides what `b` is configured with.
    it('takes an entry written as an ssh URI', () => {
        expect(chain('Host box\n    ProxyJump ssh://ops@bastion:2200,ssh://last\n', 'box').hops).toEqual(['ops@bastion:2200', 'last']);
        expect(chain('Host box\n    ProxyJump ssh://alice%40corp@gate\nMatch originalhost gate user alice@corp\n    ProxyJump outer\n', 'box').hops).toEqual(['outer', 'alice@corp@gate']);
    });

    it('follows only the first entry of a list', () => {
        const config = 'Host box\n    ProxyJump a,b\nHost a\n    ProxyJump outer\nHost b\n    ProxyJump ignored\n';
        expect(chain(config, 'box').hops).toEqual(['outer', 'a', 'b']);
    });

    it('evaluates a jump host for the user its entry names', () => {
        const config = 'Match originalhost inner user hop\n    ProxyJump outer\nHost box\n    ProxyJump hop@inner\nHost other\n    ProxyJump inner\n';
        expect(chain(config, 'box').hops).toEqual(['outer', 'hop@inner']);
        expect(chain(config, 'other').hops).toEqual(['inner']);
    });

    it('stops where a jump host says none', () => {
        const config = 'Host inner\n    ProxyJump none\nHost box\n    ProxyJump inner\nHost inner\n    ProxyJump outer\n';
        expect(chain(config, 'box').hops).toEqual(['inner']);
    });

    it('reports the ProxyCommand that reaches the first host', () => {
        const command = 'ProxyCommand cloudflared access ssh --hostname %h';
        expect(chain(`Host box\n    ${command}\n`, 'box')).toEqual({ hops: [], proxyCommand: 'cloudflared access ssh --hostname %h' });
        expect(chain(`Host box\n    ProxyJump inner\nHost inner\n    ${command}\n`, 'box')).toEqual({ hops: ['inner'], proxyCommand: 'cloudflared access ssh --hostname %h' });
    });

    describe('a host that jumps to itself', () => {
        it('is dialled directly: `Host *` covering the bastion is common, and connects today', () => {
            const config = 'Host *\n    ProxyJump bastion\n';
            expect(chain(config, 'box').hops).toEqual(['bastion']);
            expect(chain(config, 'bastion').hops).toEqual([]);
        });

        it('is recognised however the login is written', () => {
            expect(chain('Host *\n    User ops\n    ProxyJump ops@BASTION:22\n', 'bastion').hops).toEqual([]);
            expect(chain('Host *\n    ProxyJump local@bastion\n', 'bastion').hops).toEqual([]);
        });

        it('is not confused with another login or port on the same host', () => {
            expect(chain('Host box\n    ProxyJump gate@box:2222\n', 'box').hops).toEqual(['gate@box:2222']);
        });

        it('is still reached through the entries before it', () => {
            const config = 'Host *\n    ProxyJump a,b\n';
            expect(chain(config, 'box').hops).toEqual(['a', 'b']);
            expect(chain(config, 'b').hops).toEqual(['a']);
        });
    });

    it('reports a longer loop, naming it', () => {
        const config = 'Host box\n    ProxyJump a\nHost a\n    ProxyJump b\nHost b\n    ProxyJump a\n';
        expect(() => chain(config, 'box')).toThrow(ProxyJumpLoopError);
        expect(() => chain(config, 'box')).toThrow('ProxyJump loops: local@a:22 -> local@b:22 -> local@a:22');
    });

    it('does not take a host that is jumped through twice for a loop', () => {
        const config = 'Host box\n    ProxyJump a,b,a\n';
        expect(chain(config, 'box').hops).toEqual(['a', 'b', 'a']);
    });
});
