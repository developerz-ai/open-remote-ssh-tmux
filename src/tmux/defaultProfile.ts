import * as vscode from 'vscode';
import { DeadlineError, withDeadline } from '../common/deadline';
import { errorText } from '../common/errorText';
import type Log from '../common/logger';
import { readTmuxSettings } from './tmuxSettings';

// The contributed "Persistent Shell" profile as VS Code's default one: the rule, and the one
// settings write the terminal layer makes.

/** Title of the contributed profile (`package.json` contributes.terminal.profiles) —
 * the value `terminal.integrated.defaultProfile.linux` must reference to select it.
 * Exported so tests pin the exact string the reconcile writes/cleans up. */
export const TMUX_PROFILE_TITLE = 'Persistent Shell';

/** Id of the contributed profile (`package.json` contributes.terminal.profiles[].id) — the
 * single terminal-profile id this extension owns, shared by the fallback and the real tmux
 * provider via {@link TerminalProfileRegistration}. Exported so the manifest-drift test pins
 * the contributed id and the code that registers against it to the same string. */
export const TMUX_PROFILE_ID = 'tmux';

/**
 * The `terminal.integrated.defaultProfile.<suffix>` key for a given REMOTE platform.
 *
 * VS Code resolves that suffix from the remote agent's operating system — `windows`, `osx`
 * or `linux` — not from the client's, and not from "is this a Unix host". This layer used to
 * hardcode `.linux`, which is wrong for macOS remotes: those ARE wired (the tmux probe gates
 * off only an explicit `'windows'` platform, and `macos` is a supported `remote.SSH.remotePlatform`
 * value), so the write landed on a key VS Code never consults. The provider registered, the
 * profile appeared in the dropdown, and "New Terminal" still opened a plain non-persistent
 * shell — the invisible-UX promise failing silently on exactly one platform. The `'clear'`
 * cleanup and the "has the user already chosen a default?" inspection were equally inert there.
 *
 * An unknown/absent platform maps to `linux`, matching how the rest of this codebase treats an
 * unlabelled remote as Unix (see `probeTmux`'s gate).
 */
export function defaultProfileSettingKey(remotePlatform?: string): string {
    switch (remotePlatform) {
        case 'windows':
            return 'defaultProfile.windows';
        case 'macos':
        case 'darwin':
            return 'defaultProfile.osx';
        default:
            return 'defaultProfile.linux';
    }
}

/**
 * The `inspect()` scopes a user's own `terminal.integrated.defaultProfile.linux` choice
 * can live in. Any of these being set means the user (or their User/Remote settings) owns
 * the default, so the terminal layer must not clobber it with a Workspace-scope write. In a
 * remote window `globalValue` already reflects the remote user settings for this
 * machine-overridable setting, so it also covers a remote-scope default. A structural subset
 * of VS Code's `inspect()` result — the full object is assignable to it.
 */
export interface DefaultProfileScopes {
    readonly globalValue?: string;
    readonly workspaceValue?: string;
    readonly workspaceFolderValue?: string;
}

/** What {@link decideDefaultProfile} resolves to — the action to take on the *Workspace*-scope
 * `defaultProfile.linux` value: `'set'` our tmux profile, `'clear'` a stale write of ours, or
 * `'none'` (leave settings untouched). */
export type DefaultProfileAction = 'set' | 'clear' | 'none';

/**
 * Pure decision for the workspace default-profile write, from what `inspect()` reports and
 * whether the tmux layer is being wired this connect:
 *  - wiring, and no default set at ANY scope → `'set'` (make tmux the default);
 *  - wiring, but a default already exists at any scope → `'none'` (never override the user's —
 *    or our own prior — choice; a Workspace write silently beats a User/Remote default);
 *  - not wiring, and the Workspace value is our own prior write → `'clear'` (remove it, else the
 *    default points at a profile we never registered and "New Terminal" errors);
 *  - not wiring otherwise → `'none'` (nothing of ours to clean; never touch a user's value).
 * Pure + exported so the matrix is unit-tested without the VS Code terminal surface.
 */
export function decideDefaultProfile(inspected: DefaultProfileScopes | undefined, wiring: boolean): DefaultProfileAction {
    const workspaceValue = inspected?.workspaceValue;
    if (wiring) {
        const anyScopeSet = inspected?.globalValue !== undefined
            || workspaceValue !== undefined
            || inspected?.workspaceFolderValue !== undefined;
        return anyScopeSet ? 'none' : 'set';
    }
    // Not wiring: only undo *our* stale Workspace write; never remove a user's own value.
    return workspaceValue === TMUX_PROFILE_TITLE ? 'clear' : 'none';
}

/** How long wiring waits for the default-profile write to land, and before that for the look at
 * the remote's own settings ({@link DefaultProfileWriter}). Both go to the remote, so a hung
 * one must not hold the layer unwired: past this the layer wires anyway. 15 s, not 5: on a
 * real-latency link the first write to a folder's settings took ~6 s (plan 101 field replay),
 * and a shorter cap wired before tmux was the default terminal. */
export const DEFAULT_PROFILE_WRITE_DEADLINE_MS = 15000;

/**
 * Sole writer of `terminal.integrated.defaultProfile.<platform>`, one per window. Workspace
 * scope only; see {@link decideDefaultProfile} for the rule. When wiring, makes the tmux profile
 * the default ("default terminal on a resolved Unix host") but only if the user hasn't chosen
 * one at *any* scope, since a Workspace write silently overrides those. When *not* wiring,
 * removes a stale prior write of ours so the default never points at an unregistered profile.
 * Never touches User/Global or the remote's own ~/.tmux.conf.
 *
 * Reconciles run strictly one after another. A write takes seconds to land, and one decided
 * while another is under way still reads the old value: off and on again in quick succession
 * found our profile "already set", and then the removal landed. A look at a slow remote's settings
 * outlives its deadline without holding up the ones behind it: the write follows when it is in.
 */
export class DefaultProfileWriter {
    private last: Promise<void> = Promise.resolve();
    /** Counts the reconciles asked for: a late answer to one that is not the latest is dropped. */
    private asked = 0;
    /** The latest `reconcile(true)` failed: the default may still be unset. */
    private missed = false;

    constructor(private readonly log: Pick<Log, 'trace'>, private readonly remotePlatform: () => string | undefined) {
    }

    /**
     * Settles once the write has landed, or there is nothing to do. Never rejects: a failure
     * here must not break the (already-succeeded) connection, so it only logs. `stillWanted` is
     * asked right before writing — the layer may have been switched off or on meanwhile.
     */
    reconcile(wiring: boolean, stillWanted: () => boolean = () => true): Promise<void> {
        const turn = ++this.asked;
        return this.enqueue(wiring, () => this.apply(wiring, stillWanted, () => turn === this.asked));
    }

    private enqueue(wiring: boolean, step: () => Promise<void>): Promise<void> {
        this.last = this.last
            .then(() => {
                this.missed = false;
                return step();
            })
            .catch((err: unknown) => {
                this.missed = wiring;
                this.log.trace(`Could not ${wiring ? 'set' : 'clear'} default tmux terminal profile: ${errorText(err)}`);
            });
        return this.last;
    }

    /** After a reconnect: set the default if the link dropped before that could be done. */
    async retryMissed(): Promise<void> {
        await this.last;
        if (this.missed) {
            await this.reconcile(true);
        }
    }

    private async apply(wiring: boolean, stillWanted: () => boolean, latest: () => boolean): Promise<void> {
        const key = defaultProfileSettingKey(this.remotePlatform());
        const action = this.decide(key, wiring);
        if (action === 'set') {
            // Opting out blocks only the WRITE. A `'clear'` must still run, otherwise turning the
            // setting off would strand a previous write of ours in the user's repo pointing at a
            // profile we may no longer register — the opposite of what opting out is asking for.
            if (!readTmuxSettings().setDefaultProfile) {
                this.log.trace('Skipping default terminal profile write (remote.SSH.tmux.setDefaultProfile is false)');
                return;
            }
            const look = workspaceFileSets(`terminal.integrated.${key}`);
            let alreadySet: boolean;
            try {
                alreadySet = await withDeadline(look, DEFAULT_PROFILE_WRITE_DEADLINE_MS, 'reading the workspace settings');
            } catch (err) {
                if (err instanceof DeadlineError) {
                    look.then(async set => {
                        if (!set && latest()) {
                            await this.enqueue(true, () => this.write(key, 'set', () => latest() && stillWanted()));
                        }
                    }).catch((late: unknown) => this.log.trace(`Could not read the workspace settings: ${errorText(late)}`));
                }
                throw err;
            }
            if (alreadySet) {
                return;
            }
        }
        await this.write(key, action, stillWanted);
    }

    private decide(key: string, wiring: boolean): DefaultProfileAction {
        return decideDefaultProfile(vscode.workspace.getConfiguration('terminal.integrated').inspect<string>(key), wiring);
    }

    /** Carry out `action`, if it is still what is called for. */
    private async write(key: string, action: DefaultProfileAction, stillWanted: () => boolean): Promise<void> {
        if (action === 'none' || this.decide(key, action === 'set') !== action || !stillWanted()) {
            return;
        }
        await withDeadline(
            Promise.resolve(vscode.workspace.getConfiguration('terminal.integrated')
                .update(key, action === 'set' ? TMUX_PROFILE_TITLE : undefined, vscode.ConfigurationTarget.Workspace)),
            DEFAULT_PROFILE_WRITE_DEADLINE_MS, 'the default terminal profile write');
    }
}

/**
 * Whether the settings file a Workspace-scope write goes to already sets `key`, read from the
 * remote itself. `inspect()` cannot be trusted for this right after a connect: VS Code answers
 * from this machine's cache until it has loaded the remote's settings, and on the first open of
 * a folder that cache is empty — so a default committed in the repository read as "not set" and
 * was replaced. (Nor does it report the value while the workspace is untrusted.)
 *
 * The `stat` first costs one more round-trip on purpose: VS Code loads the remote's user
 * settings as soon as the remote is reachable, and by the time both answers are here
 * `inspect()` normally knows those too. Rejects when the remote could not be asked.
 */
async function workspaceFileSets(key: string): Promise<boolean> {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const file = vscode.workspace.workspaceFile ?? (folder && vscode.Uri.joinPath(folder, '.vscode', 'settings.json'));
    if (!folder || file?.scheme !== 'vscode-remote') {
        return false; // a local settings file: inspect() has already read it
    }
    await vscode.workspace.fs.stat(folder);
    let content: Uint8Array;
    try {
        content = await vscode.workspace.fs.readFile(file);
    } catch (err) {
        if ((err as { code?: unknown } | undefined)?.code === 'FileNotFound') {
            return false;
        }
        throw err;
    }
    return settingsTextSets(new TextDecoder().decode(content), key);
}

/** A string, or a comment, in JSON with comments. */
const JSONC_STRING_OR_COMMENT = /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

/** Whether settings text (JSON with comments, possibly malformed) sets `key`. Only a string
 * followed by `:` counts, so the key inside a comment or another setting's value does not. */
export function settingsTextSets(text: string, key: string): boolean {
    const uncommented = text.replace(JSONC_STRING_OR_COMMENT, token => token.startsWith('"') ? token : ' ');
    for (const match of uncommented.matchAll(JSONC_STRING_OR_COMMENT)) {
        if (match[0] === JSON.stringify(key) && /^\s*:/.test(uncommented.slice(match.index + match[0].length))) {
            return true;
        }
    }
    return false;
}
