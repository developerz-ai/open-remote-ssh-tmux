import * as ssh2 from 'ssh2';
import * as vscode from 'vscode';
import Log from './common/logger';
import type { ResolveAttempt } from './connectFailure';
import type { ConnectPrompts } from './connectPrompts';
import { refusesUnknownHosts } from './ssh/connectTarget';
import { hostKeyFingerprint, verifyKnownHost, knownHostsFiles, knownHostsLookupName, knownHostsNameWithoutPort, readKnownHostKeyTypes, serverHostKeyPreference, type HostKeyVerdict } from './ssh/hostfile';

/**
 * Fork: ssh2 connect config that asks a server first for the host-key types already on
 * file for it (`knownKeyTypes`, known_hosts field 2) — see `serverHostKeyPreference`.
 * It only reorders ssh2's default offer (take the preferred names out, put them back in
 * front); the RegExp form of `prepend` adds nothing ssh2 does not support, where a
 * plain name would throw. Empty when nothing is on file: ssh2 keeps its own order.
 */
export function hostKeyAlgorithms(knownKeyTypes: readonly string[]): Pick<ssh2.ConnectConfig, 'algorithms'> {
    const preferred = serverHostKeyPreference(knownKeyTypes);
    if (!preferred.length) {
        return {};
    }
    const serverHostKey = {
        remove: preferred,
        prepend: preferred.map((name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)),
    };
    // ssh2 accepts a RegExp in these lists (lib/utils.js `generateAlgorithmList`); its
    // typings declare algorithm names only, and require an `append` we have no use for.
    return { algorithms: { serverHostKey: serverHostKey as unknown as ssh2.AlgorithmList<ssh2.ServerHostKeyAlgorithm> } };
}

/** What the user and the log are told when a host key is refused. Message only —
 * there is deliberately no action/override field for a caller to wire a button to. */
export interface HostKeyRejectionNotice {
    readonly logMessage: string;
    readonly message: string;
}

/**
 * The operator-facing explanation for a refused host key, per verdict — the only
 * part of `buildHostVerifier`'s reaction that isn't already `verifyKnownHost`'s
 * (tested) decision, extracted so the wording itself is pinned by a test.
 *
 * `known` and `unknown` produce nothing: the first is a plain accept, the second
 * is handled by the first-connect consent prompt, not by an error.
 *
 * `mismatch` and `revoked` must never share wording. Mismatch means the key
 * changed — the honest remediation is "if that was legitimate, drop the stale
 * known_hosts entry and reconnect". Applying that advice to a `@revoked` record
 * (which `hostfile.ts` parses since it learned OpenSSH's markers — before that a
 * revoked key surfaced as `unknown` and the user was offered the ordinary
 * first-connect prompt for a key the admin had explicitly revoked) would be
 * telling the user to delete the revocation and then trust the revoked key.
 * OpenSSH hard-refuses a revoked key; so do we — no bypass, and no hint at one.
 */
export function hostKeyRejectionNotice(verdict: HostKeyVerdict, identity: string): HostKeyRejectionNotice | undefined {
    switch (verdict) {
        case 'mismatch':
            return {
                logMessage: `Host key verification failed for ${identity}: presented key does not match known_hosts`,
                message: `Host key verification failed for '${identity}': the key does not match the one recorded in known_hosts. This may indicate a man-in-the-middle attack, so the connection was refused. If the host key legitimately changed, remove the stale entry from your known_hosts file and reconnect.`,
            };
        case 'revoked':
            return {
                logMessage: `Host key verification failed for ${identity}: presented key is marked @revoked`,
                message: `The host key for '${identity}' has been revoked. Whoever administers this host marked the key as no longer valid, so the connection was refused. Ask them for the host's current key.`,
            };
        default:
            return undefined;
    }
}

/**
 * Fork: host-key verification for every connection of a window: ssh2's verifier, the questions
 * and refusals the user sees, and what they have already been told. The decision itself is the
 * pure `verifyKnownHost` (`ssh/hostfile.ts`).
 */
export class HostKeyVerifier {
    /** Fork: hosts whose unsaved key the user was told about — see reportUnsavedHostKey(). */
    private readonly unsavedHostKeys = new Set<string>();
    /** Fork: host keys whose refusal the user has already been shown, as `host fingerprint`. */
    private readonly refusedHostKeys = new Set<string>();

    constructor(private readonly logger: Log) {
    }

    /**
     * Build the ssh2 `hostVerifier` for a target (the destination or a ProxyJump
     * hop). Upstream shipped none, so every host key was accepted silently — any
     * MITM went through. We verify the presented key against known_hosts: a known
     * key connects, an unseen host prompts for first-connect consent (then records
     * it), and a changed key hard-fails with no click-through. All decision/record
     * logic is the pure, unit-tested `verifyKnownHost`; this only adds the vscode
     * UI and bridges ssh2's key argument (see below).
     */
    buildHostVerifier(
        host: string,
        port: number,
        // Fork: the known-hosts files and HostKeyAlias OpenSSH would use for this host.
        hostConfig: { UserKnownHostsFile?: string | string[]; GlobalKnownHostsFile?: string | string[]; HostKeyAlias?: string },
        attempt: ResolveAttempt,
        prompts: ConnectPrompts
    ): ssh2.HostVerifier {
        const identity = knownHostsLookupName(host, port, hostConfig.HostKeyAlias);
        const files = knownHostsFiles(hostConfig.UserKnownHostsFile, hostConfig.GlobalKnownHostsFile);
        const hostWithoutPort = knownHostsNameWithoutPort(host, port, hostConfig.HostKeyAlias);
        const strict = refusesUnknownHosts(hostConfig);
        // We never set `hostHash`, so ssh2 hands us the raw wire-format host-key Buffer.
        // known_hosts stores that blob base64-encoded, which is what verifyKnownHost
        // compares against.
        return (key, callback) => {
            void verifyKnownHost({
                host: identity,
                hostWithoutPort,
                key,
                promptForUnknownHost: async (id, fingerprint) => strict
                    ? this.refuseNewHostKey(id, fingerprint)
                    : prompts.ask(() => this.promptNewHostKey(id, fingerprint)),
            }, files).then(
                ({ verdict, verified, recordError }) => {
                    // A refusal is otherwise silent — ssh2 just fails the connect and the
                    // user sees "Could not establish connection" with no reason. Each
                    // refusing verdict gets its own wording; see hostKeyRejectionNotice().
                    const notice = hostKeyRejectionNotice(verdict, identity);
                    if (notice) {
                        this.logger.error(notice.logMessage);
                        // Fork: once per key and window — a reconnect meets the same key again and again.
                        const refused = `${identity} ${hostKeyFingerprint(key)}`;
                        if (!this.refusedHostKeys.has(refused)) {
                            this.refusedHostKeys.add(refused);
                            void vscode.window.showErrorMessage(notice.message, { modal: true });
                        }
                    }
                    if (!verified) {
                        attempt.hostKeyRefused = verdict === 'mismatch' && attempt.isReconnect ? 'for now' : 'for good';
                    }
                    if (recordError !== undefined) {
                        this.reportUnsavedHostKey(identity, files.user[0], recordError);
                    }
                    callback(verified);
                },
                (err) => {
                    // Read/record failure (e.g. EACCES) — fail closed, never accept.
                    this.logger.error(`Host key verification errored for ${identity}`, err);
                    callback(false);
                },
            );
        };
    }

    /**
     * Fork: the host-key algorithm order for a target, from the key types its
     * known-hosts files (the same ones {@link buildHostVerifier} reads) hold for it. When
     * they hold none, the types under the host's name without the port, which it accepts too.
     */
    async preferredHostKeyAlgorithms(
        host: string,
        port: number,
        hostConfig: { UserKnownHostsFile?: string | string[]; GlobalKnownHostsFile?: string | string[]; HostKeyAlias?: string }
    ): Promise<Pick<ssh2.ConnectConfig, 'algorithms'>> {
        const identity = knownHostsLookupName(host, port, hostConfig.HostKeyAlias);
        const files = knownHostsFiles(hostConfig.UserKnownHostsFile, hostConfig.GlobalKnownHostsFile);
        const keyTypes = await readKnownHostKeyTypes(identity, files);
        const hostWithoutPort = knownHostsNameWithoutPort(host, port, hostConfig.HostKeyAlias);
        return hostKeyAlgorithms(keyTypes.length || hostWithoutPort === undefined ? keyTypes : await readKnownHostKeyTypes(hostWithoutPort, files));
    }

    /**
     * First-connect consent prompt for an unknown host key (OpenSSH-style wording,
     * fingerprint shown). Cancelling or dismissing the modal rejects the key.
     */
    private async promptNewHostKey(identity: string, fingerprint: string): Promise<boolean> {
        const cont = 'Continue';
        const answer = await vscode.window.showWarningMessage(
            `The authenticity of host '${identity}' can't be established.\nKey fingerprint is ${fingerprint}.\n\nAre you sure you want to continue connecting? The key will be added to your known_hosts file.`,
            { modal: true },
            cont,
        );
        return answer === cont;
    }

    /**
     * Fork: an unknown host under `StrictHostKeyChecking yes` — see refusesUnknownHosts(). ssh
     * may trust the key all the same, by a host certificate, KnownHostsCommand or DNS. We can
     * check none of them, and a click in a dialog is not a check, so the user has to record it.
     */
    private refuseNewHostKey(identity: string, fingerprint: string): false {
        this.logger.error(`Host key verification failed for ${identity}: no key on file, and StrictHostKeyChecking is on`);
        void vscode.window.showErrorMessage(
            `No host key is on file for '${identity}', and your SSH config sets StrictHostKeyChecking to yes, so the connection was refused. Host certificates and other sources of host keys (KnownHostsCommand, VerifyHostKeyDNS) are not supported here. The host presented ${fingerprint}; if that is right, add the host's own key to your known_hosts file and reconnect.`,
            { modal: true }
        );
        return false;
    }

    /**
     * Fork: the user accepted a key we could not write down (a read-only known_hosts). We
     * connect, as ssh does, but say so: being asked again next time must not come as a
     * surprise, or the question stops meaning anything. Once per host and window — every
     * reconnect asks, and fails to save, again.
     */
    private reportUnsavedHostKey(identity: string, file: string, err: unknown): void {
        this.logger.error(`Could not save the host key of ${identity} to ${file}`, err);
        if (!this.unsavedHostKeys.has(identity)) {
            this.unsavedHostKeys.add(identity);
            void vscode.window.showWarningMessage(`The host key for ${identity} was accepted but could not be saved to ${file}. You will be asked again next time.`);
        }
    }
}
