import * as vscode from 'vscode';
import { disposeAll } from '../common/disposable';
import { errorText } from '../common/errorText';
import type Log from '../common/logger';
import type { AwayLook } from './awayCheck';
import { resolveClientId } from './clientIdentity';
import type { DefaultProfileWriter } from './defaultProfile';
import { decideTmuxWiring } from './enablement';
import { FallbackTerminalProvider } from './fallbackTerminalProvider';
import { FOCUS_REQUEST_LAG_MS } from './focusRequest';
import type { TmuxTerminalLayer, WireAttempt } from './layerController';
import { offerHandOff } from './notifications';
import type { TerminalProfileRegistration } from './profileRegistration';
import { TmuxTerminalProvider, type OpenTerminal } from './terminalProvider';
import type { WorkspaceIdentity } from './sessionReaper';
import type { TmuxUnavailableReason } from './tmuxBootstrap';
import { buildCloseWatchCommand } from './tmuxSession';
import { tmuxExec, type TmuxRemote } from './tmuxExec';
import { readTmuxSettings } from './tmuxSettings';
import { currentTmuxIdentity, workspaceIdentities, type ConnectedTo } from './workspaceIdentity';

/** What a wiring attempt works with. One set per window, shared by every attempt. */
export interface WireDeps {
    readonly remote: TmuxRemote & ConnectedTo;
    readonly workspaceState: vscode.Memento;
    readonly profileRegistration: TerminalProfileRegistration;
    readonly defaultProfile: DefaultProfileWriter;
    readonly log: Log;
    /** Start the close watch on the current connection, unless it has one (`createCloseWatch`). */
    watchClose(command: string): void;
    /** The user required persistent terminals and this remote cannot have them. Called on every
     * (re)connect that finds so; saying it only once is up to the implementation. */
    reportRequired(reason: TmuxUnavailableReason | undefined): void;
    /** Look, off the connect path, whether the host ends its users' processes at logout. */
    checkLifetime(hostKey: string): void;
    /** Start looking at what the terminals did without this window (`AwayCheck.look`). */
    lookWhileAway(): AwayLook | undefined;
    /** The session another window asked this one to bring to the front (`FocusRequests.take`). */
    takeFocusRequest(identities: readonly WorkspaceIdentity[]): Promise<string | undefined>;
}

/**
 * Wire the tmux terminal provider after remote resolution succeeds. Gated on the capability
 * probe (tmux available) + `remote.SSH.tmux.enabled`. Constructs and registers
 * TmuxTerminalProvider with injected Log, exec and state; the listeners it subscribes belong
 * to the returned layer, which releases them on `dispose` (settings → off, folder change).
 *
 * Called by {@link TmuxLayerController}. Resolves the {@link TmuxTerminalLayer} handle whose
 * `refresh()` a later resolve (reconnect) calls instead of wiring again, or `undefined` when a
 * gate is unmet (capability unavailable / setting off / no folder), the attempt was superseded
 * (see {@link WireAttempt}), or wiring throws — so the controller retries wiring on the next
 * resolve.
 */
export async function wireTmuxTerminalLayer(deps: WireDeps, attempt: WireAttempt): Promise<TmuxTerminalLayer | undefined> {
    const { remote, profileRegistration, defaultProfile, log, watchClose } = deps;
    // Disposables this attempt has registered but not yet handed to the layer. Declared
    // out here so the catch can roll them back — see where it is filled below for why a
    // retried attempt must not inherit the previous one's.
    const wired: vscode.Disposable[] = [];
    let terminalProvider: TmuxTerminalProvider | undefined;
    // Undo a half-built attempt (a throw, or superseded mid-way). The id goes back to the
    // fallback only if this attempt's provider still owns it — a newer layer may hold it.
    // Idempotent: a superseded attempt is rolled back by the controller at once and may
    // reach its own stale check afterwards. `disposeAll` rethrows the first failing
    // dispose; that must not escape the caller.
    const rollback = (): void => {
        if (terminalProvider) {
            terminalProvider.dispose();
            profileRegistration.release(terminalProvider, new FallbackTerminalProvider());
        }
        try {
            disposeAll(wired);
        } catch (rollbackErr) {
            log.trace(`Tmux wiring rollback failed: ${errorText(rollbackErr)}`);
        }
    };
    try {
        // Read the remote.SSH.tmux.* settings up front. `enabled` is read BEFORE the
        // capability probe so an explicit `'on'` ("require tmux") can surface a
        // user-visible error when the remote can't provide tmux, instead of silently
        // skipping like `'auto'` does — see decideTmuxWiring. Turning the feature off while
        // this attempt is in flight makes it stale.
        const { enabled } = readTmuxSettings();

        // Decide whether to wire from (enabled setting × tmux availability). `'off'` → skip;
        // unavailable under `'on'` → user error; unavailable under `'auto'` → silent skip;
        // available (and not `'off'`) → wire.
        const capability = remote.getTmuxCapability();
        const decision = decideTmuxWiring(enabled, capability);
        if (decision === 'retry') {
            // Transient: the probe could not reach the remote in time. Not wiring returns
            // undefined, so the controller re-wires on the next resolve (which probes
            // again). The default-profile setting is deliberately left alone — the
            // fallback provider answers it with a plain shell meanwhile, and clearing then
            // re-writing the user's settings file over a blip would be pure churn.
            log.info('Persistent terminals: the remote did not answer the capability check — plain shells for now, retrying on reconnect');
            return undefined;
        }
        if (decision === 'require-error') {
            // The one path that reaches the user: they required tmux but it isn't there.
            // Best-effort notification; the connection has already succeeded.
            deps.reportRequired(capability?.reason);
            // Not wiring → remove any stale tmux default we wrote on a prior (tmux-capable)
            // connect, so "New Terminal" falls back to the base shell instead of a profile
            // we never registered.
            void defaultProfile.reconcile(false);
            return undefined;
        }
        if (decision !== 'wire' || !capability?.available) {
            // `'skip'` (disabled, or unavailable under `'auto'`). The `!capability?.available`
            // clause is redundant given `decision === 'wire'` implies availability — it is
            // there only to re-narrow `capability` to non-undefined for the compiler below.
            void defaultProfile.reconcile(false); // clean up a stale tmux default, as above
            return undefined;
        }

        // Sent now, alongside the local work below: it has to reach the remote before the
        // restore changes anything there, and nothing here waits for it. Without a folder there
        // are no terminals of this window to look at.
        const away = vscode.workspace.workspaceFolders?.length ? deps.lookWhileAway() : undefined;

        // Session identity (canonical host + workspace, plus the legacy one to adopt from) —
        // shared with the kill command so both name this workspace's sessions identically.
        const identity = await currentTmuxIdentity(log, remote.getTarget());
        if (!attempt.stillCurrent()) {
            // Switched off or rewired while the SSH config was read: register nothing — a
            // stale provider registered now would replace the newer layer's.
            log.trace('Tmux wiring superseded before it registered anything');
            return undefined;
        }
        if (!identity) {
            // No resolved remote SSH workspace folder to key sessions to (an empty remote
            // window, or a non-ssh-remote folder) — there is no stable host+workspace
            // identity, so wire nothing rather than fabricate one. Still reconcile the
            // default toward cleanup, since we are not wiring the layer here.
            void defaultProfile.reconcile(false);
            return undefined;
        }

        // exec resolves the resolver's *current* SSH connection at call time (see
        // lazyExec) — never captured — so a reconnect's fresh connection is picked up
        // automatically and post-reconnect terminals hit the live channel instead of the
        // dead pre-reconnect one (headline #3). Deadline-bounded, so a half-dead link can
        // never leave "New Terminal" waiting forever.
        const exec = tmuxExec(remote);
        const openTerminal: OpenTerminal = (options) => vscode.window.createTerminal(options);
        // Who this window is on the remote: a hash of the machine id plus a per-window
        // nonce (never the raw machineId), tagged onto every session it attaches.
        const clientId = resolveClientId(vscode.env.machineId, deps.workspaceState);

        // Read here, not with `enabled`: the restore below goes by them. A later change is held by
        // the controller and applied to the layer when it lands.
        const { historyLimit, handOff } = readTmuxSettings();

        const provider = new TmuxTerminalProvider({
            ctx: identity,
            exec,
            state: deps.workspaceState,
            openTerminal,
            // Terminals VS Code has already revived from its own persistence (which is what
            // restores split layout — see buildOptions). Reconcile reads this so it does not
            // re-attach a session that is already on screen.
            listTerminals: () => vscode.window.terminals,
            // ...and a tab dragged to another window stays in that list (see `tabPresence.ts`).
            activeTab: {
                current: () => vscode.window.activeTerminal,
                focus: () => vscode.commands.executeCommand('workbench.action.terminal.focus'),
            },
            log,
            // Launch tmux by the absolute path the probe resolved (`command -v tmux`),
            // so nix / `~/.local/bin` installs off the non-login PATH still work —
            // undefined falls back to a bare `tmux` on PATH.
            tmuxPath: capability.path,
            // And on the tmux server our own commands talk to, wherever a login profile points.
            tmuxTmpdir: () => remote.getTmuxCapability()?.tmpdir,
            // Picks the attach chain variant for this tmux (see tmuxFeatures).
            tmuxVersion: capability.version,
            // Scrollback lines for new sessions (remote.SSH.tmux.historyLimit); the
            // provider caps its `new-session` history buffer to this.
            historyLimit,
            clientId,
            handOff,
            offerTakeOver: offerHandOff,
        });
        terminalProvider = provider;
        // From here on this attempt holds things a switch-off must take down the moment it
        // happens — the provider on the profile id and its terminal listeners — not when
        // the default-profile write below settles (seconds; up to 15 s). Until then
        // "Persistent Shell" would keep starting tmux sessions after the user disabled it.
        attempt.onSuperseded(rollback);

        // These go into `wired`, and are handed to the layer only once every fallible step
        // below has succeeded. This function is *retried*: the controller re-wires on the
        // next resolve whenever this one resolves undefined, and the catch turns any throw
        // past this point into exactly that. Listeners left behind by a failed attempt
        // would stack a SECOND pair pointing at a SECOND provider — two providers
        // allocating slots against the same workspaceState and both reacting to every
        // open/close, i.e. duplicated tabs and a kill-session for a slot the surviving
        // provider still holds. The rollback in the catch releases them instead.
        //
        // Subscribe BEFORE initialize(). VS Code revives its persisted terminals around the
        // same moment reconcile runs (both wait on the server connection), and a revived
        // terminal that lands while reconcile is still awaiting a probe would otherwise go
        // unseen — leaving two tabs attached to one session. Subscribed first, it is caught
        // either by the reconcile-time sweep or by the duplicate guard in the handler.
        wired.push(vscode.window.onDidOpenTerminal(t => provider.handleTerminalOpened(t)));
        // Free a terminal's slot when it actually closes — the counterpart to
        // provideTerminalProfile()/reopen() allocating one. Without this a slot is
        // never released within a live window: every "New Terminal" after a close
        // mints a brand-new, ever-growing remote session instead of reattaching the
        // one just detached (found live in the 09 acceptance matrix's churn row).
        wired.push(vscode.window.onDidCloseTerminal(t => provider.handleTerminalClosed(t)));

        const identities = workspaceIdentities(identity);
        void away?.report(identities);

        // A closing window cannot detach its tmux clients itself (VS Code kills this
        // extension host within milliseconds); the close watch makes the remote notice the
        // connection drop instead, so another machine can take the sessions at once rather
        // than wait out VS Code's 3 h pty grace. One per connection: a reconnect starts its own,
        // on the tmux it found. It belongs to the connection and outlives this layer.
        //
        // It also withdraws the marks of the last close, so it waits until the look at what
        // changed meanwhile has read them.
        const watchThisConnection = (look: AwayLook | undefined): void => {
            const start = (): void => {
                const tmux = remote.getTmuxCapability();
                watchClose(buildCloseWatchCommand(clientId, tmux?.path, tmux?.tmpdir));
            };
            if (look) {
                void look.answered.then(start);
            } else {
                start();
            }
        };
        watchThisConnection(away);

        // Initialize the provider (adopt legacy-named sessions, restore + adopt sessions
        // from previous clients).
        provider.initialize()
            .catch((err) => {
                log.trace(`Failed to initialize tmux provider: ${errorText(err)}`);
            });

        // Take over the contributed "tmux" profile id from the plain-shell fallback
        // activate() seeded it with. This is a *swap*, not a second registration: VS Code
        // permits one provider per id and throws "already registered" otherwise — which is
        // precisely how v1.0.0 shipped, silently degrading every "Persistent Shell" to a
        // plain bash terminal (see profileRegistration.ts). The id must match the
        // contributed profile in package.json's contributes.terminal.profiles — owning an
        // id with no matching contribution is a silent no-op (no entry in the profile
        // picker, provider never invoked). See docs/idea/tmux-approach.md.
        profileRegistration.use(provider);

        // The restore is under way, so a terminal still on its way back is known to be coming and
        // shown when it arrives. What becomes of the request is nobody's concern any more.
        const showRequested = (): void => {
            deps.takeFocusRequest(identities)
                .then(async session => session === undefined ? undefined : provider.goTo(session))
                .catch((err: unknown) => log.trace(`Could not bring the requested terminal to the front: ${errorText(err)}`));
        };
        showRequested();
        // The terminal may also be picked elsewhere while this window is open: then VS Code brings
        // the window to the front, and the rest is up to us.
        let focused: ReturnType<typeof setTimeout> | undefined;
        wired.push({ dispose: () => clearTimeout(focused) });
        wired.push(vscode.window.onDidChangeWindowState(state => {
            if (state.focused) {
                clearTimeout(focused);
                focused = setTimeout(showRequested, FOCUS_REQUEST_LAG_MS);
            }
        }));

        // Make tmux the default so a plain "New Terminal" already lands on it — the whole
        // point of "invisible UX" (tmux-approach.md:33: "the default terminal on a resolved
        // Unix host"). Contributed profiles carry no manifest-level default flag (the
        // terminal extension point is only id/title/icon), so this is the one settings write
        // the terminal layer makes — Workspace scope only, and only when the user hasn't set
        // a default at ANY scope (a Workspace write silently overrides a User/Remote one).
        // The mirror case (not wiring → remove a stale write of ours) is reconciled on the
        // skip returns above, so the default never points at an unregistered profile.
        //
        // Awaited (bounded, never rejects) before the layer counts as wired: the write lands in
        // the remote's settings file seconds after it is issued, and a terminal opened in that
        // gap on a first connect was a plain shell — "wired" was logged ~2 s too early (EDH
        // row 01b). The provider is already registered above, so the moment VS Code sees the
        // default, it is ours that answers.
        await defaultProfile.reconcile(true, () => attempt.stillCurrent());
        if (!attempt.stillCurrent()) {
            // Switched off or rewired during the write: already rolled back (above), so
            // start no lifetime probe for a layer nobody owns. The write itself is the
            // turn-off cleanup's to remove: it waits for this attempt to land.
            log.trace('Tmux wiring superseded during the default profile write');
            return undefined;
        }

        // Every fallible step is behind us, so this attempt is the one that keeps the
        // listeners: they now belong to the layer, released by its `dispose`.
        const listeners = wired.splice(0);
        // Advisory and off the connect path: does this host end the terminals at logout?
        deps.checkLifetime(identity.hostKey);

        log.trace('Tmux terminal layer wired successfully');

        return {
            identity,
            stillFits: () => {
                const now = remote.getTmuxCapability();
                if (now?.available) {
                    return now.path === capability.path && now.version === capability.version;
                }
                // The check says "none" as well when tmux is there and did not run, in the middle of
                // a package upgrade say. This window's terminals run there, so it is not believed.
                if (now && now.reason !== 'unreachable') {
                    log.info(`Persistent terminals: the host no longer seems to support them (${now.reason}) — the open ones stay as they are`);
                }
                return true;
            },
            // A reconnect, not a reload: same window, same tabs, so VS Code revives nothing
            // and never calls the profile provider. Restore therefore has no reason to hold
            // its queue open waiting to be claimed — see `initialize`. The provider and its
            // lazy `exec` survive the reconnect, so nothing is re-registered.
            refresh: () => {
                const look = deps.lookWhileAway();
                void look?.report(identities);
                watchThisConnection(look);
                void defaultProfile.retryMissed();
                provider.initialize({ awaitRevive: false })
                    .catch((err) => log.trace(`Tmux provider refresh failed: ${errorText(err)}`));
            },
            reconfigure: next => {
                provider.configure({ historyLimit: next.historyLimit, handOff: next.handOff });
                provider.initialize({ awaitRevive: false })
                    .catch((err) => log.trace(`Tmux provider reconfigure failed: ${errorText(err)}`));
                void defaultProfile.reconcile(true);
            },
            protectedSessions: async () => {
                await provider.initialized.catch(() => undefined);
                return provider.mappedSessionNames();
            },
            mappedSessions: () => provider.mappedSessionNames(),
            openSessions: () => provider.openSessionNames(),
            goTo: session => provider.goTo(session),
            dispose: () => {
                provider.dispose();
                profileRegistration.release(provider, new FallbackTerminalProvider());
                disposeAll(listeners);
            },
        };
    } catch (err) {
        // Wiring failure must never break the connection; log and continue. No layer
        // is returned, so the controller retries wiring on the next resolve — which is
        // exactly why anything this attempt registered has to go first. `wired` is empty
        // on the success path (handed to the layer above), so this only ever releases a
        // half-built layer.
        rollback();
        // Info, not trace: this is why the window has plain shells, and trace is off by default.
        log.info(`Tmux wiring failed: ${errorText(err)}`);
        return undefined;
    }
}
