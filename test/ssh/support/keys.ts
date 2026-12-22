import * as ssh2 from 'ssh2';

/**
 * An ed25519 key pair. ssh2's generator writes one its own parser rejects ("Malformed OpenSSH
 * private key") about three times in a thousand, so ask until it is a good one.
 */
export function newKeyPair(): { public: string; private: string } {
    for (;;) {
        const pair = ssh2.utils.generateKeyPairSync('ed25519');
        if (![pair.private, pair.public].some((key) => ssh2.utils.parseKey(key) instanceof Error)) {
            return pair;
        }
    }
}
