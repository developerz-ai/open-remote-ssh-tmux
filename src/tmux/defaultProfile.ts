import * as vscode from 'vscode';
import { withDeadline } from '../common/deadline';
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

/** How long wiring waits for the default profile to be settled ({@link DefaultProfileWriter}): a
 * look at the remote's own settings, and the write. Both go to the remote, so a hung one must not
 * hold the layer unwired: past this the layer wires anyway. 15 s, not 5: on a real-latency link the
 * first write to a folder's settings took ~6 s (plan 101 field replay), and a shorter cap wired
 * before tmux was the default terminal. */
export const DEFAULT_PROFILE_WRITE_DEADLINE_MS = 15000;

/** How long the look may take before it is given up, and the next attempt gets its turn. Longer than
 * the wait above: a slow remote answers after it, and the default is then still set. */
const SETTINGS_LOOK_DEADLINE_MS = 60_000;

/**
 * Sole writer of `terminal.integrated.defaultProfile.<platform>`, one per window. Workspace
 * scope only; see {@link decideDefaultProfile} for the rule. When wiring, makes the tmux profile
 * the default ("default terminal on a resolved Unix host") but only if the user hasn't chosen
 * one at *any* scope, since a Workspace write silently overrides those. When *not* wiring,
 * removes a stale prior write of ours so the default never points at an unregistered profile.
 * Never touches User/Global or the remote's own ~/.tmux.conf.
 *
 * Reconciles run strictly one after another, however long a write takes; only its caller stops
 * waiting. A write takes seconds to land, and one decided while another is under way still reads
 * the old value: off and on again in quick succession found our profile "already set", and then
 * the removal landed. Of several waiting only the latest does anything.
 */
export class DefaultProfileWriter {
    private last: Promise<void> = Promise.resolve();
    /** Counts the reconciles asked for: one that is not the latest any more writes nothing. */
    private asked = 0;
    /** The latest `reconcile(true)` failed: the default may still be unset. */
    private missed = false;

    constructor(private readonly log: Pick<Log, 'trace'>, private readonly remotePlatform: () => string | undefined) {
    }

    /**
     * Settles once the write has landed, there is nothing to do, or it has taken
     * {@link DEFAULT_PROFILE_WRITE_DEADLINE_MS}. Never rejects: a failure here must not break the
     * (already-succeeded) connection, so it only logs. `stillWanted` is asked right before
     * writing: the layer may have been switched off or on meanwhile.
     */
    reconcile(wiring: boolean, stillWanted: () => boolean = () => true): Promise<void> {
        const turn = ++this.asked;
        const failed = (err: unknown): void =>
            this.log.trace(`Could not ${wiring ? 'set' : 'clear'} default tmux terminal profile: ${errorText(err)}`);
        this.last = this.last
            .then(() => {
                this.missed = false;
                return this.apply(wiring, () => turn === this.asked && stillWanted());
            })
            .catch((err: unknown) => {
                this.missed = wiring;
                failed(err);
            });
        return withDeadline(this.last, DEFAULT_PROFILE_WRITE_DEADLINE_MS, 'the default terminal profile write').catch(failed);
    }

    /** After a reconnect: set the default if the link dropped before that could be done. */
    async retryMissed(): Promise<void> {
        await this.last;
        if (this.missed) {
            await this.reconcile(true);
        }
    }

    private async apply(wiring: boolean, stillWanted: () => boolean): Promise<void> {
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
            if (await withDeadline(workspaceFileSets(`terminal.integrated.${key}`), SETTINGS_LOOK_DEADLINE_MS, 'reading the workspace settings')) {
                return;
            }
        }
        if (action === 'none' || this.decide(key, wiring) !== action || !stillWanted()) {
            return;
        }
        await vscode.workspace.getConfiguration('terminal.integrated')
            .update(key, action === 'set' ? TMUX_PROFILE_TITLE : undefined, vscode.ConfigurationTarget.Workspace);
    }

    private decide(key: string, wiring: boolean): DefaultProfileAction {
        return decideDefaultProfile(vscode.workspace.getConfiguration('terminal.integrated').inspect<string>(key), wiring);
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
    // In a workspace file the settings are one of several entries.
    return settingsTextSets(new TextDecoder().decode(content), key, file === vscode.workspace.workspaceFile ? 'settings' : undefined);
}

/** A string, or a comment, in JSON with comments. */
const JSONC_STRING_OR_COMMENT = /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

/** A string or a bracket in JSON. */
const JSON_STRING_OR_BRACKET = /"(?:\\.|[^"\\])*"|[{}[\]]/g;

/** Whether settings text (JSON with comments, possibly malformed) sets `key`, at the top or in the
 * object that is the top's `under`. Only a string followed by `:` counts, so the key inside a
 * comment, or inside another setting (a pattern of `files.associations`), does not. */
export function settingsTextSets(text: string, key: string, under?: string): boolean {
    const uncommented = text.replace(JSONC_STRING_OR_COMMENT, token => token.startsWith('"') ? token : ' ');
    const wanted = under === undefined ? [] : [JSON.stringify(under)];
    /** What each object or array around this place is the value of, from the outermost. */
    const around: string[] = [];
    let name = '';
    for (const { 0: token, index } of uncommented.matchAll(JSON_STRING_OR_BRACKET)) {
        if (token === '{' || token === '[') {
            around.push(name);
            name = '';
        } else if (token === '}' || token === ']') {
            around.pop();
        } else if (/^\s*:/.test(uncommented.slice(index + token.length))) {
            name = token;
            if (name === JSON.stringify(key) && around.slice(1).join() === wanted.join()) {
                return true;
            }
        }
    }
    return false;
}
