import * as vscode from 'vscode';
import type { RemoteSSHResolver } from './authResolver';
import type Log from './common/logger';
import { buildDiagnostics, type DiagnosticsFacts } from './diagnostics';
import { defaultProfileSettingKey, TMUX_PROFILE_TITLE } from './tmux/defaultProfile';
import type { PersistentTerminals } from './tmux/persistentTerminals';
import { listRunningTerminals } from './tmux/runningTerminals';
import { tmuxExec } from './tmux/tmuxExec';
import { readTmuxSettings } from './tmux/tmuxSettings';
import { toOpenInWindow } from './windowTarget';

export const DIAGNOSTICS_COPIED_MESSAGE = 'Diagnostics copied. They contain no host names, user names or folder paths.';
export const SHOW_DIAGNOSTICS = 'Show';

/** Where "Copy Diagnostics" gets its facts. */
export interface DiagnosticsWindow {
    readonly context: vscode.ExtensionContext;
    readonly resolver: Pick<RemoteSSHResolver, 'getSSHConnection' | 'getTmuxCapability' | 'getRemotePlatform'>;
    readonly terminals: Pick<PersistentTerminals, 'layer'>;
    readonly logger: Log;
}

/** The "Copy Diagnostics" command. What may be in the text is `diagnostics.ts`'s business alone. */
export async function copyDiagnostics(window: DiagnosticsWindow): Promise<void> {
    const content = buildDiagnostics(await collectFacts(window));
    await vscode.env.clipboard.writeText(content);
    if (await vscode.window.showInformationMessage(DIAGNOSTICS_COPIED_MESSAGE, SHOW_DIAGNOSTICS) === SHOW_DIAGNOSTICS) {
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content }));
    }
}

async function collectFacts({ context, resolver, terminals, logger }: DiagnosticsWindow): Promise<DiagnosticsFacts> {
    const { layer } = terminals;
    const capability = resolver.getTmuxCapability();
    const remotePlatform = resolver.getRemotePlatform();
    const asked = capability?.available ? await askHost(resolver) : undefined;
    const manifest = context.extension.packageJSON as { version?: unknown };
    return {
        versions: {
            extension: String(manifest.version),
            editorName: vscode.env.appName,
            editor: vscode.version,
            platform: process.platform,
            arch: process.arch,
        },
        connected: resolver.getSSHConnection() !== undefined && capability !== undefined,
        remotePlatform,
        capability,
        layerWired: layer !== undefined,
        terminals: asked && { mapped: layer?.mappedSessions().length ?? 0, open: layer?.openSessions().size ?? 0, ...asked },
        settings: {
            ...readTmuxSettings(),
            openInWindow: toOpenInWindow(vscode.workspace.getConfiguration('remote.SSH').get('openInWindow')),
        },
        defaultProfile: defaultProfileOwner(remotePlatform),
        // Last, so it includes what the look at the host just logged.
        log: logger.recent(),
        now: Date.now(),
    };
}

/** How many persistent terminals the host has and how long it took to say so. */
async function askHost(resolver: DiagnosticsWindow['resolver']): Promise<{ onHost: number | undefined; roundTripMs: number | undefined }> {
    const started = Date.now();
    const snapshot = await listRunningTerminals(tmuxExec(resolver), resolver.getTmuxCapability()?.path).catch(() => undefined);
    return { onHost: snapshot?.terminals.length, roundTripMs: snapshot && Date.now() - started };
}

function defaultProfileOwner(remotePlatform: string | undefined): DiagnosticsFacts['defaultProfile'] {
    const title = vscode.workspace.getConfiguration('terminal.integrated').get<string | null>(defaultProfileSettingKey(remotePlatform));
    if (!title) {
        return 'unset';
    }
    return title === TMUX_PROFILE_TITLE ? 'ours' : 'other';
}
