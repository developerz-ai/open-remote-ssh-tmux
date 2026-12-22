import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import * as ssh2 from 'ssh2';
import type { ParsedKey } from 'ssh2';
import { untildify } from '../common/files';
import Log from '../common/logger';
import { withDeadline } from '../common/deadline';

/** Fork: listing agent identities is a local round-trip; a hung agent must not hang the connect. */
const AGENT_LOOKUP_DEADLINE_MS = 10_000;

const homeDir = os.homedir();
const PATH_SSH_CLIENT_ID_DSA = path.join(homeDir, '.ssh', '/id_dsa');
const PATH_SSH_CLIENT_ID_ECDSA = path.join(homeDir, '.ssh', '/id_ecdsa');
const PATH_SSH_CLIENT_ID_RSA = path.join(homeDir, '.ssh', '/id_rsa');
const PATH_SSH_CLIENT_ID_ED25519 = path.join(homeDir, '.ssh', '/id_ed25519');
const PATH_SSH_CLIENT_ID_XMSS = path.join(homeDir, '.ssh', '/id_xmss');
const PATH_SSH_CLIENT_ID_ECDSA_SK = path.join(homeDir, '.ssh', '/id_ecdsa_sk');
const PATH_SSH_CLIENT_ID_ED25519_SK = path.join(homeDir, '.ssh', '/id_ed25519_sk');

const DEFAULT_IDENTITY_FILES: string[] = [
    PATH_SSH_CLIENT_ID_RSA,
    PATH_SSH_CLIENT_ID_ECDSA,
    PATH_SSH_CLIENT_ID_ECDSA_SK,
    PATH_SSH_CLIENT_ID_ED25519,
    PATH_SSH_CLIENT_ID_ED25519_SK,
    PATH_SSH_CLIENT_ID_XMSS,
    PATH_SSH_CLIENT_ID_DSA,
];

export interface SSHKey {
    filename: string;
    // Absent for an encrypted private key kept via the `isPrivate` branch below —
    // we can't derive a parsedKey/fingerprint without the passphrase yet.
    parsedKey?: ParsedKey;
    fingerprint?: string;
    agentSupport?: boolean;
    isPrivate?: boolean;
}

/**
 * Fork: is this `ssh2.utils.parseKey` result "encrypted, and no passphrase given"? ssh2
 * words it per key format (new OpenSSH, legacy PEM, PPK); upstream compared against the
 * first wording only, so the other two formats were never offered a passphrase prompt.
 */
export function isPassphraseRequired(parseResult: unknown): boolean {
    return parseResult instanceof Error && /^Encrypted .* detected, but no passphrase given$/.test(parseResult.message);
}

/** Fork: OpenSSH's fingerprint of a public key blob, without its `SHA256:` prefix. */
function fingerprintOf(publicKey: Buffer): string {
    return crypto.createHash('sha256').update(publicKey).digest('base64');
}

/**
 * Fork: the content of `<keyPath>.pub`, or `undefined` when there is none we can use. Port of
 * upstream #268: an empty `.pub`, or one that holds something else (a PGP key of the same
 * name), dropped the identity, though the private key next to it was fine.
 */
async function readPublicKeyFile(keyPath: string): Promise<Buffer | undefined> {
    try {
        const contents = await fs.promises.readFile(`${keyPath}.pub`);
        return ssh2.utils.parseKey(contents) instanceof Error ? undefined : contents;
    } catch {
        return undefined;
    }
}

/**
 * Fork: the fingerprint of an OpenSSH private key whose passphrase we do not have. The file
 * carries its public key unencrypted (openssh-portable PROTOCOL.key): "openssh-key-v1\0",
 * strings ciphername, kdfname and kdfoptions, uint32 number of keys, string public key.
 */
function encryptedKeyFingerprint(contents: Buffer): string | undefined {
    const armoured = /-----BEGIN OPENSSH PRIVATE KEY-----([\w+/=\s]+)-----END OPENSSH PRIVATE KEY-----/.exec(contents.toString('latin1'));
    const blob = Buffer.from(armoured?.[1] ?? '', 'base64');
    let offset = 'openssh-key-v1\0'.length;
    const readString = (): Buffer | undefined => {
        if (blob.length < offset + 4) {
            return undefined;
        }
        const end = offset + 4 + blob.readUInt32BE(offset);
        const value = blob.subarray(offset + 4, end);
        offset = end;
        return end <= blob.length ? value : undefined;
    };
    if (!readString() || !readString() || !readString()) {
        return undefined;
    }
    offset += 4;
    const publicKey = readString();
    return publicKey && fingerprintOf(publicKey);
}

// From https://github.com/openssh/openssh-portable/blob/acb2059febaddd71ee06c2ebf63dcf211d9ab9f2/sshconnect2.c#L1689-L1690
export async function gatherIdentityFiles(identityFiles: string[], sshAgentSock: string | undefined, identitiesOnly: boolean, logger: Log, agentDeadlineMs: number = AGENT_LOOKUP_DEADLINE_MS) {
    const configured = identityFiles.length > 0;
    // Fork: `none` is no file, and not the defaults either. A file named twice is one identity:
    // each offer counts against the server's MaxAuthTries.
    identityFiles = [...new Set(identityFiles.filter(i => i.toLowerCase() !== 'none').map(untildify).map(i => i.replace(/\.pub$/, '')))];
    if (!configured) {
        identityFiles.push(...DEFAULT_IDENTITY_FILES);
    }

    const identityFileContentsResult = await Promise.allSettled(identityFiles.map(async keyPath => {
        // Fork: see readPublicKeyFile().
        const publicKey = await readPublicKeyFile(keyPath);
        return { contents: publicKey ?? await fs.promises.readFile(keyPath), usingPublicKey: !!publicKey };
    }));
    // Fork: fingerprints of the encrypted keys below, to find them in the agent.
    const encryptedFingerprints = new Map<SSHKey, string | undefined>();
    const fileKeys: SSHKey[] = identityFileContentsResult.map((result, i) => {
        if (result.status === 'rejected') {
            // Fork: the defaults are only candidates; a file the config names should be there.
            if (configured) {
                logger.info(`Skipping identity file ${identityFiles[i]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
            }
            return undefined;
        }

        const { contents, usingPublicKey } = result.value;
        const parsedResult = ssh2.utils.parseKey(contents);
        if (parsedResult instanceof Error || !parsedResult) {
            // An encrypted private key with no `.pub` sibling fails to parse here
            // because we don't have its passphrase yet — that's expected, not a
            // real error. Keep the entry (flagged `isPrivate`, no parsedKey/
            // fingerprint yet) instead of silently dropping the identity, so the
            // SSH auth handler gets a chance to prompt for the passphrase.
            if (!usingPublicKey && isPassphraseRequired(parsedResult)) {
                const encryptedKey: SSHKey = {
                    filename: identityFiles[i],
                    isPrivate: true
                };
                encryptedFingerprints.set(encryptedKey, encryptedKeyFingerprint(contents));
                return encryptedKey;
            }

            logger.error(`Error while parsing SSH public key ${identityFiles[i]}:`, parsedResult);
            return undefined;
        }

        const parsedKey = Array.isArray(parsedResult) ? parsedResult[0] : parsedResult;
        const fingerprint = fingerprintOf(parsedKey.getPublicSSH());

        return {
            filename: identityFiles[i],
            parsedKey,
            fingerprint
        };
    }).filter(<T>(v: T | undefined): v is T => !!v);

    let sshAgentParsedKeys: ParsedKey[] = [];
    try {
        if (!sshAgentSock) {
            throw new Error(`SSH_AUTH_SOCK environment variable not defined`);
        }

        sshAgentParsedKeys = await withDeadline(new Promise<ParsedKey[]>((resolve, reject) => {
            const sshAgent = new ssh2.OpenSSHAgent(sshAgentSock);
            sshAgent.getIdentities((err, publicKeys) => {
                if (err) {
                    reject(err);
                } else {
                    // Fork: the callback is typed to also carry `{ pubKey }` entries; the
                    // OpenSSH agent yields parsed keys, and only those are usable here.
                    resolve((publicKeys || []).filter((key): key is ParsedKey => !('pubKey' in key)));
                }
            });
        }), agentDeadlineMs, 'ssh-agent identity lookup');
    } catch (e) {
        // Fork: Info, one line — auth carries on with the file identities, so this is
        // not an error (field logs showed ECONNRESET at Error before a good connect).
        logger.info(`Couldn't get identities from OpenSSH agent: ${e instanceof Error ? e.message : String(e)}`);
    }

    const sshAgentKeys: SSHKey[] = sshAgentParsedKeys.map(parsedKey => {
        const fingerprint = fingerprintOf(parsedKey.getPublicSSH());
        return {
            filename: parsedKey.comment,
            parsedKey,
            fingerprint,
            agentSupport: true
        };
    });

    const agentKeys: SSHKey[] = [];
    const preferredIdentityKeys: SSHKey[] = [];
    for (const agentKey of sshAgentKeys) {
        // Fork: an encrypted key the agent holds needs no passphrase.
        const encryptedIdx = fileKeys.findIndex(k => encryptedFingerprints.get(k) === agentKey.fingerprint);
        if (encryptedIdx >= 0) {
            const [{ filename }] = fileKeys.splice(encryptedIdx, 1);
            preferredIdentityKeys.push({ ...agentKey, filename });
            continue;
        }
        const foundIdx = fileKeys.findIndex(k => agentKey.parsedKey && k.parsedKey && agentKey.parsedKey.type === k.parsedKey.type && agentKey.fingerprint === k.fingerprint);
        if (foundIdx >= 0) {
            preferredIdentityKeys.push({ ...fileKeys[foundIdx], agentSupport: true });
            fileKeys.splice(foundIdx, 1);
        } else if (!identitiesOnly) {
            agentKeys.push(agentKey);
        }
    }
    preferredIdentityKeys.push(...agentKeys);
    preferredIdentityKeys.push(...fileKeys);

    logger.trace(`Identity keys:`, preferredIdentityKeys.length ? preferredIdentityKeys.map(k => k.parsedKey ? `${k.filename} ${k.parsedKey.type} SHA256:${k.fingerprint}` : `${k.filename} (encrypted, passphrase required)`).join('\n') : 'None');

    return preferredIdentityKeys;
}
