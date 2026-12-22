import type SSHConfiguration from '../../src/ssh/sshConfig';

type Config = Record<string, string>;

/** An SSH config that says `now` about every host, and said `before` to versions up to 1.5.1. */
export function sshConfigSaying(now: Config | ((host: string, user?: string) => Config), before: Config = typeof now === 'function' ? {} : now): SSHConfiguration {
    return {
        getHostConfiguration: typeof now === 'function' ? now : () => now,
        getFormerNamingConfigurations: () => [before],
    } as unknown as SSHConfiguration;
}
