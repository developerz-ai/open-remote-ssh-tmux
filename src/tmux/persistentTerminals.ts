import * as vscode from 'vscode';
import type { RemoteSSHResolver } from '../authResolver';
import type { ChannelOptions } from '../common/channelQueue';
import { disposeAll } from '../common/disposable';
import { errorText } from '../common/errorText';
import type Log from '../common/logger';
import type SSHConnection from '../ssh/sshConnection';
import { AwayCheck } from './awayCheck';
import type { AwayNotice } from './awayNotice';
import { resolveClientId } from './clientIdentity';
import { DefaultProfileWriter, TMUX_PROFILE_ID } from './defaultProfile';
import { FallbackTerminalProvider } from './fallbackTerminalProvider';
import { FocusRequests } from './focusRequest';
import { TmuxLayerController, type TmuxTerminalLayer } from './layerController';
import { LinkLoss } from './linkLoss';
import { maybeWarnTerminalLifetime, offerBackgroundCleanup, oncePerKey, showTmuxRequired } from './notifications';
import { TerminalProfileRegistration } from './profileRegistration';
import { createCloseWatch, WATCH_STOPPED_MARKER } from './remoteExec';
import { SessionReaper, type WorkspaceIdentity } from './sessionReaper';
import { watchTmuxLayerInputs } from './settingsWatcher';
import type { GoToResult } from './terminalProvider';
import { probeLifetimeRisk, type TmuxUnavailableReason } from './tmuxBootstrap';
import { tmuxExec } from './tmuxExec';
import { readTmuxSettings } from './tmuxSettings';
import { wireTmuxTerminalLayer, type WireDeps } from './wireLayer';
import { WorkspaceFileWindows } from './workspaceFileWindows';
import { currentTmuxIdentity, workspaceIdentities } from './workspaceIdentity';

/** This workspace's sessions, and what can close them. */
export interface ClosableSessions {
    readonly reaper: SessionReaper;
    readonly identities: readonly WorkspaceIdentity[];
}

/**
 * The persistent terminals of this window: puts the collaborators in this directory together,
 * over the resolver's current connection, and keeps them for as long as the window lives.
 * Nothing here decides anything; each part does that for itself.
 */
export class PersistentTerminals implements vscode.Disposable {
    // Single owner of the contributed "tmux" profile id. VS Code permits exactly one
    // provider per id and throws on a second register for the same id, so the fallback
    // and the real tmux provider must *swap* through this handle rather than both
    // calling registerTerminalProfileProvider (which is what silently killed the tmux
    // layer in v1.0.0 — see profileRegistration.ts).
    private readonly profileRegistration = new TerminalProfileRegistration(TMUX_PROFILE_ID);
    private readonly defaultProfile: DefaultProfileWriter;
    private readonly layers: TmuxLayerController;
    private readonly disposables: vscode.Disposable[] = [];
    private readonly link: LinkLoss;
    /** What windows of this machine ask each other to bring to the front. */
    readonly focusRequests: FocusRequests;
    /** The windows of this machine that have a workspace file open. */
    readonly workspaceFileWindows: WorkspaceFileWindows;

    /**
     * @param closeSessions close a workspace's sessions and tell the user what happened — the
     *   kill command's own path (`commands.ts`), injected because this layer sits below it.
     * @param showTerminal bring one of this window's terminals to the front, or let the user pick
     *   from all on the host; says so when that fails. Injected for the same reason.
     */
    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly resolver: RemoteSSHResolver,
        private readonly log: Log,
        private readonly closeSessions: (sessions: ClosableSessions) => Promise<void>,
        private readonly showTerminal: (session?: string) => Promise<void>,
    ) {
        this.defaultProfile = new DefaultProfileWriter(log, () => resolver.getRemotePlatform());
        // Once per host per window: every reconnect finds the same thing again, and a flaky link
        // must not turn one missing package into a toast per reconnect.
        const reportRequired = oncePerKey((_authority, reason: TmuxUnavailableReason | undefined) => showTmuxRequired(reason));
        this.link = new LinkLoss({ state: context.workspaceState, openSessions: () => this.layer?.openSessions() ?? new Set() });
        const away = new AwayCheck({
            remote: resolver,
            takeLoss: () => this.link.take(),
            enabled: () => readTmuxSettings().awayNotice,
            show: (message, ...items) => vscode.window.showInformationMessage(message, ...items),
            reveal: notice => this.reveal(notice),
            log,
        });
        this.focusRequests = new FocusRequests(context.globalState);
        this.workspaceFileWindows = new WorkspaceFileWindows(context.globalState);
        const wireDeps: WireDeps = {
            remote: resolver,
            workspaceState: context.workspaceState,
            profileRegistration: this.profileRegistration,
            defaultProfile: this.defaultProfile,
            log,
            // One close watch per SSH connection for the life of this window, however often the
            // layer is rebuilt on that connection.
            watchClose: createCloseWatch({
                current: () => resolver.getSSHConnection(),
                run: (connection, command, options) => this.runUntilLost(connection, command, options),
                log,
            }),
            reportRequired: reason => reportRequired(resolver.getAuthority() ?? '', reason),
            checkLifetime: oncePerKey(hostKey => this.checkLifetime(hostKey)),
            lookWhileAway: () => away.look(),
            takeFocusRequest: identities => this.focusRequests.take(identities),
        };
        this.layers = new TmuxLayerController(attempt => wireTmuxTerminalLayer(wireDeps, attempt));
    }

    /** The wired layer, if there is one right now. */
    get layer(): TmuxTerminalLayer | undefined {
        return this.layers.current;
    }

    /**
     * Bring a terminal of this window's folder to the front. Never rejects. On a folder's first
     * connect the layer takes seconds to land (`DefaultProfileWriter`) while its terminals are
     * already coming back, so a request made meanwhile waits for it.
     */
    async goTo(session: string): Promise<GoToResult> {
        if (!this.layer) {
            await this.layers.idle();
        }
        return this.layer ? this.layer.goTo(session) : 'unreachable';
    }

    /** Claim the terminal profile and start following settings and folder changes. */
    start(): void {
        // Seeded with the plain-shell fallback so "Persistent Shell" is always in the picker,
        // even when tmux is unavailable or disabled; wiring swaps in the real provider. The
        // register can throw — ids are shared by every extension in the host — and must not
        // take the rest down.
        this.disposables.push(this.profileRegistration);
        try {
            this.profileRegistration.use(new FallbackTerminalProvider());
        } catch (err) {
            this.log.error('Could not set up the terminal profile', err);
        }
        // Released before the registration it swaps the fallback back into.
        this.disposables.push({ dispose: () => this.layers.unwire() });
        this.disposables.push(this.link.start());
        this.disposables.push(watchTmuxLayerInputs({
            onDidChangeConfiguration: listener => vscode.workspace.onDidChangeConfiguration(listener),
            onDidChangeWorkspaceFolders: listener => vscode.workspace.onDidChangeWorkspaceFolders(listener),
        }, {
            controller: this.layers,
            readSettings: readTmuxSettings,
            // The capability, not the connection object: that one exists from the start of the
            // first connect, when nothing has been asked of the remote yet. Rewiring then read
            // "no answer" as "no tmux" and told the user to install it.
            connected: () => this.resolver.getTmuxCapability() !== undefined,
            currentIdentity: () => currentTmuxIdentity(this.log, this.resolver.getTarget()),
            clearDefaultProfile: () => void this.defaultProfile.reconcile(false, () => !this.layers.wired),
            offerCleanup: (identity, stillOff) => {
                const sessions = { reaper: this.newReaper(), identities: workspaceIdentities(identity) };
                return offerBackgroundCleanup({
                    count: () => sessions.reaper.countWorkspaceSessions(sessions.identities),
                    close: () => this.closeSessions(sessions),
                    ask: (message, ...items) => vscode.window.showInformationMessage(message, ...items),
                    stillOff,
                });
            },
            log: this.log,
        }));
    }

    /**
     * A connect succeeded — *every* one, reconnects included: the controller wires the layer
     * once and as a rule only refreshes it thereafter, since re-swapping the profile provider per
     * reconnect would needlessly churn the registration and orphan the live one. Returns at
     * once; the resolver calls this on the connect path.
     */
    resolved(): void {
        if (vscode.workspace.workspaceFile) {
            this.workspaceFileWindows.note(resolveClientId(vscode.env.machineId, this.context.workspaceState));
        }
        this.layers.resolved()
            .then(layer => this.runHousekeeping(layer))
            .catch(err => this.log.trace(`Persistent terminal housekeeping failed: ${errorText(err)}`));
    }

    /**
     * What the kill command acts on: a fresh {@link SessionReaper} over the live connection plus
     * this workspace's identities (the wired layer's, else computed). Resolves `undefined` when
     * there is no remote SSH workspace folder or the remote has no tmux (Windows included), so the
     * command says there is nothing to kill instead of asking for a confirmation and then
     * failing. Not when the connection is down: the sessions are still there, and the command has
     * to report that it could not reach them.
     */
    async sessionsToClose(): Promise<ClosableSessions | undefined> {
        const reason = this.resolver.getTmuxCapability()?.reason;
        if (reason === 'windows' || reason === 'not-installed') {
            return undefined;
        }
        const identity = this.layers.current?.identity ?? await currentTmuxIdentity(this.log, this.resolver.getTarget());
        return identity ? { reaper: this.newReaper(), identities: workspaceIdentities(identity) } : undefined;
    }

    dispose(): void {
        disposeAll(this.disposables);
    }

    /**
     * Connect-time housekeeping (`remote.SSH.tmux.reapOnConnect`, re-read on every resolve):
     * kill this extension's dead and long-abandoned sessions on the remote. It runs whenever
     * the remote has tmux — also with persistent terminals switched off, because that is exactly
     * when sessions left from before would otherwise run unseen forever. The sessions this
     * window is about to restore (its mapping, once reconcile has planned) are protected.
     */
    private async runHousekeeping(layer: TmuxTerminalLayer | undefined): Promise<void> {
        const settings = readTmuxSettings();
        if (!settings.reapOnConnect || !this.resolver.getTmuxCapability()?.available) {
            return;
        }
        const protect = layer ? await layer.protectedSessions() : [];
        await this.newReaper(settings.orphanMaxAgeDays).reap({ protect });
    }

    /** A {@link SessionReaper} over the live connection, for housekeeping and the kill paths. */
    private newReaper(orphanMaxAgeDays?: number): SessionReaper {
        return new SessionReaper({
            exec: tmuxExec(this.resolver),
            now: () => Math.floor(Date.now() / 1000),
            log: this.log,
            tmuxPath: this.resolver.getTmuxCapability()?.path,
            orphanMaxAgeDays,
        });
    }

    /** "Show" on the away notice: the one terminal it is about, or the list when it is several. */
    private reveal(notice: AwayNotice): void {
        if (notice.kind === 'changed') {
            this.showTerminal(notice.changes.length === 1 ? notice.changes[0].session : undefined)
                .catch((err: unknown) => this.log.trace(`Could not show the terminal: ${errorText(err)}`));
        }
    }

    /** Run the close watch. It ends with its connection, and that is how this window learns when
     * it lost its host. Unless it was told to stop: then nothing was lost, and with nobody
     * watching it stays unknown when that happens. */
    private async runUntilLost(connection: SSHConnection, command: string, options: ChannelOptions): Promise<void> {
        const { stdout } = await connection.exec(command, undefined, options);
        if (stdout.includes(WATCH_STOPPED_MARKER)) {
            this.log.trace('Persistent terminals: the server runs one command at a time, so nothing watches for this window closing');
            return;
        }
        const current = this.resolver.getSSHConnection();
        // Not when this window has a newer connection: the old one ending is no loss.
        if (current === undefined || current === connection) {
            this.link.lost();
        }
    }

    private checkLifetime(hostKey: string): void {
        maybeWarnTerminalLifetime(hostKey, {
            probe: () => probeLifetimeRisk(tmuxExec(this.resolver)),
            state: this.context.globalState,
            show: (message, ...items) => vscode.window.showWarningMessage(message, ...items),
            openDocs: url => void vscode.env.openExternal(vscode.Uri.parse(url)),
            log: this.log,
        }).catch(err => this.log.trace(`Terminal lifetime check failed: ${errorText(err)}`));
    }
}
