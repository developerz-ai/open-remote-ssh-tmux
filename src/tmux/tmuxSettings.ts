import * as vscode from 'vscode';
import { toHandOffPolicy, type HandOffPolicy } from './slotState';
import { clampHistoryLimit, DEFAULT_ORPHAN_MAX_AGE_DAYS } from './tmuxSession';

/**
 * The three `remote.SSH.tmux.*` settings the terminal layer honours, read together from
 * the `remote.SSH` configuration section. Values and defaults mirror package.json's
 * `contributes.configuration`, so an unset key behaves exactly as documented there.
 */
export interface TmuxSettings {
    /** `remote.SSH.tmux.enabled`: `'auto'` (default) | `'off'` | `'on'`. */
    readonly enabled: string;
    /** `remote.SSH.tmux.historyLimit`: scrollback lines for new sessions (default 50000). */
    readonly historyLimit: number;
    /** `remote.SSH.tmux.reapOnConnect`: reap dead and abandoned sessions on (re)connect (default true). */
    readonly reapOnConnect: boolean;
    /** `remote.SSH.tmux.orphanMaxAgeDays`: days a detached session of ours may sit idle
     * before housekeeping closes it (default 14; 0 = never). */
    readonly orphanMaxAgeDays: number;
    /** `remote.SSH.tmux.handOff`: `'auto'` (default) | `'ask'` | `'never'` — what to do with
     * this workspace's sessions while another machine's client holds them (`slotState.ts`). */
    readonly handOff: HandOffPolicy;
    /** `remote.SSH.tmux.setDefaultProfile`: may the layer write
     * `terminal.integrated.defaultProfile.<platform>` at Workspace scope (default true)?
     * That write lands in `.vscode/settings.json` INSIDE the user's remote folder — a
     * tracked file in their repository, shared with everyone else who opens it, and left
     * behind pointing at an unregistered profile if this extension is uninstalled. It is
     * what makes a plain "New Terminal" persistent (the invisible-UX promise), so it stays
     * on by default; users who would rather keep their repo clean can turn it off and pick
     * "Persistent Shell" from the dropdown. */
    readonly setDefaultProfile: boolean;
    /** `remote.SSH.tmux.awayNotice`: say once per connect if a program finished or went quiet
     * while the user was away (default true). */
    readonly awayNotice: boolean;
}

/**
 * Read the three `remote.SSH.tmux.*` settings. The single read seam for the terminal
 * layer's settings — keeps the section path, key names, and defaults in one place (and
 * unit-testable) instead of scattered inline. Defaults match package.json, so a missing
 * value resolves to the documented default.
 */
export function readTmuxSettings(): TmuxSettings {
    const config = vscode.workspace.getConfiguration('remote.SSH');
    return {
        enabled: config.get<string>('tmux.enabled', 'auto'),
        // Read as `unknown`: a hand-edited settings.json can hold anything, and a value tmux
        // rejects would stop every terminal from opening (see clampHistoryLimit).
        historyLimit: clampHistoryLimit(config.get<unknown>('tmux.historyLimit', 50000)),
        reapOnConnect: config.get<boolean>('tmux.reapOnConnect', true),
        // Read as `unknown`: a hand-edited value that is not a non-negative integer must not
        // silently switch aging off (or on at a nonsense age) — it falls back to the default.
        orphanMaxAgeDays: toOrphanMaxAgeDays(config.get<unknown>('tmux.orphanMaxAgeDays', DEFAULT_ORPHAN_MAX_AGE_DAYS)),
        // Read as `unknown`: an unrecognised hand-edited value falls back to the default.
        handOff: toHandOffPolicy(config.get<unknown>('tmux.handOff', 'auto')),
        setDefaultProfile: config.get<boolean>('tmux.setDefaultProfile', true),
        awayNotice: config.get<boolean>('tmux.awayNotice', true),
    };
}

function toOrphanMaxAgeDays(value: unknown): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : DEFAULT_ORPHAN_MAX_AGE_DAYS;
}
