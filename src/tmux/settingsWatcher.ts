import type * as vscode from 'vscode';
import { disposeAll } from '../common/disposable';
import { errorText } from '../common/errorText';
import type { TmuxLayerController } from './layerController';
import type { TmuxSessionContext } from './terminalProvider';
import type { TmuxSettings } from './tmuxSettings';

// What a change to `remote.SSH.tmux.*`, or to the open folders, means for a window that is
// already connected. Before this, the settings were read once at wiring, so a change did nothing
// until a reload — and turning the feature off left this workspace's sessions running where
// nothing would ever list them again. The decision is pure (old settings, new settings, is the
// layer wired) so every row of it is unit-tested; `watchTmuxLayerInputs` carries it out through
// injected reactions.

/**
 * What to do about a settings change:
 *  - `rewire` — (re)build the layer from scratch: persistent terminals were turned (back) on,
 *    or `on` ↔ `auto` changed while unwired (`on` must say now that tmux is missing);
 *  - `refresh` — the wired layer (or, while it is still wiring, the layer once it lands) takes
 *    the new values as they are: new terminals get the new scrollback, the next reconcile the
 *    new hand-off policy, and the default profile is written if none is set yet (turning
 *    `setDefaultProfile` off does not remove an earlier write — see the README);
 *  - `offer-cleanup` — turned off while wired: unwire, and offer to close this workspace's
 *    sessions that are still running (they would otherwise run unseen);
 *  - `none` — nothing to do now. `reapOnConnect`, `orphanMaxAgeDays` and `awayNotice` are read
 *    at every (re)connect.
 */
export type SettingsChangeAction = 'rewire' | 'refresh' | 'offer-cleanup' | 'none';

export function decideSettingsChange(
    previous: TmuxSettings,
    next: TmuxSettings,
    wired: boolean,
): SettingsChangeAction {
    if (next.enabled === 'off') {
        return wired ? 'offer-cleanup' : 'none';
    }
    if (!wired) {
        return previous.enabled !== next.enabled ? 'rewire' : 'none';
    }
    const liveChange = previous.historyLimit !== next.historyLimit
        || previous.handOff !== next.handOff
        || previous.setDefaultProfile !== next.setDefaultProfile;
    return liveChange ? 'refresh' : 'none';
}

/** The VS Code events {@link watchTmuxLayerInputs} listens to (injected for tests). */
export interface TmuxLayerEvents {
    onDidChangeConfiguration(listener: (e: { affectsConfiguration(section: string): boolean }) => void): vscode.Disposable;
    onDidChangeWorkspaceFolders(listener: () => void): vscode.Disposable;
}

/** What the reactions to those events need — injected so they are unit-tested. */
export interface TmuxLayerReactions {
    readonly controller: TmuxLayerController;
    readSettings(): TmuxSettings;
    /** A resolved connection exists (before it, the first resolve wires anyway). */
    connected(): boolean;
    currentIdentity(): Promise<TmuxSessionContext | undefined>;
    /** Remove a default-profile write of ours (the layer is going away). */
    clearDefaultProfile(): void;
    /** `stillOff` turns false once persistent terminals are back on: the offer no longer applies. */
    offerCleanup(identity: TmuxSessionContext, stillOff: () => boolean): Promise<void>;
    readonly log: { trace(message: string): void };
}

/**
 * React to `remote.SSH.tmux.*` and workspace-folder changes without a reload. Settings: the
 * pure {@link decideSettingsChange} picks the action. Folders: the identity is recomputed
 * (still the first folder, by design) and the layer rebuilt onto it when it moved, or dropped
 * when no folder is left — never left serving a stale identity. (VS Code restarts the
 * extension host when the FIRST folder changes, so in practice only additions/removals of
 * other folders reach this, and they leave the identity as it is.)
 */
export function watchTmuxLayerInputs(events: TmuxLayerEvents, reactions: TmuxLayerReactions): vscode.Disposable {
    let settings = reactions.readSettings();
    const subscriptions = [
        events.onDidChangeConfiguration(e => {
            if (!e.affectsConfiguration('remote.SSH.tmux')) {
                return;
            }
            const next = reactions.readSettings();
            const action = decideSettingsChange(settings, next, reactions.controller.wired);
            settings = next;
            reactions.log.trace(`Persistent terminal settings changed -> ${action}`);
            applySettingsAction(action, next, reactions);
        }),
        events.onDidChangeWorkspaceFolders(() => {
            recheckIdentity(reactions)
                .catch(err => reactions.log.trace(`Persistent terminals: folder change failed: ${errorText(err)}`));
        }),
    ];
    return { dispose: () => disposeAll(subscriptions) };
}

function applySettingsAction(action: SettingsChangeAction, next: TmuxSettings, reactions: TmuxLayerReactions): void {
    switch (action) {
        case 'offer-cleanup':
            cleanUpAfterTurnOff(reactions.controller.unwire(), reactions)
                .catch(err => reactions.log.trace(`Persistent terminals: cleanup offer failed: ${errorText(err)}`));
            break;
        case 'rewire':
            if (reactions.connected()) {
                void reactions.controller.rewire();
            }
            break;
        case 'refresh':
            reactions.controller.reconfigure(next);
            break;
        case 'none':
            break;
    }
}

/**
 * After persistent terminals were switched off: remove our default-profile write and offer to
 * close what still runs. Waits for any wiring that was in flight first — it may still be
 * writing the default profile, and clearing before that write lands would find nothing and
 * leave the write behind. Such a wiring never landed a layer, so the offer is made for the
 * current folder's identity. Turned back on meanwhile → the new layer owns both; do neither.
 */
async function cleanUpAfterTurnOff(dropped: TmuxSessionContext | undefined, reactions: TmuxLayerReactions): Promise<void> {
    // The setting, not whether something is wired: turned back on, a host without tmux wires nothing.
    const stillOff = (): boolean => reactions.readSettings().enabled === 'off';
    await reactions.controller.idle();
    if (!stillOff()) {
        return;
    }
    reactions.clearDefaultProfile();
    const identity = dropped ?? await reactions.currentIdentity();
    if (identity) {
        await reactions.offerCleanup(identity, stillOff);
    }
}

async function recheckIdentity(reactions: TmuxLayerReactions): Promise<void> {
    const layer = reactions.controller.current;
    if (!layer) {
        return; // nothing wired: the next resolve or settings change wires against the folders as they are
    }
    const next = await reactions.currentIdentity();
    if (reactions.controller.current !== layer) {
        return; // rewired or dropped meanwhile
    }
    if (!next) {
        reactions.controller.unwire();
        reactions.clearDefaultProfile();
        return;
    }
    if (next.hostKey !== layer.identity.hostKey || next.workspaceKey !== layer.identity.workspaceKey) {
        await reactions.controller.rewire();
    }
}
