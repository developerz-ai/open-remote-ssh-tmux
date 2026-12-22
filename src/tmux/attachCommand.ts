import { escapeShellArg } from '../common/shellQuote';
import { pagingBinding, rootKeyBound } from './pagingKeys';
import { buildKillSessions } from './sessionCommands';
import { checkedOwner, FOLDER_OPTION, folderTag, OWNER_OPTION } from './sessionOptions';
import { REACH_SERVER } from './socketRecovery';
import { jobTmux, TMUX_BIN, tmuxLiteralPath } from './tmuxSyntax';

// Creating and attaching a session: the command chain a terminal launches, the claim that
// creates a new terminal's session ahead of it, and what differs between tmux releases. Whatever
// it changes on the user's server is either scoped to our session or a default nobody touched.

/** Default scrollback (lines) applied per session (`remote.SSH.tmux.historyLimit`). */
const DEFAULT_HISTORY_LIMIT = 50000;

/** Largest scrollback we pass to tmux. tmux itself accepts up to INT_MAX, but every line
 * of every pane is kept in server memory, so a typo like `1e10` must not become a
 * multi-gigabyte buffer; a million lines is far past any real use. */
const MAX_HISTORY_LIMIT = 1_000_000;

/** Server user option holding the user's own global `history-limit` while the legacy chain
 * borrows the global for our new pane (see {@link buildAttachOrCreateArgv}). It is left set
 * afterwards on purpose: `set-option -gu @…` on a user option CRASHES the tmux 2.6 server
 * (verified on the rig — every session on it is lost). */
const SAVED_HISTORY_OPTION = '@orst_saved_hl';

/** `escape-time` tmux shipped as its default before 3.5 (500 ms — Esc felt laggy in every
 * TUI) and the value 3.5 made the new default. Ours only replaces the old default. */
const LEGACY_ESCAPE_TIME = '500';
const ESCAPE_TIME = '10';

/**
 * Coerce `remote.SSH.tmux.historyLimit` into a value tmux accepts. tmux rejects a
 * fractional, negative or out-of-range `history-limit`, and that error aborted the whole
 * `;` chain before `new-session` — no terminal could open at all (reproduced on tmux 2.6 …
 * 3.8 with 1.5, -1 and 1e10). Integers are capped at {@link MAX_HISTORY_LIMIT}; anything
 * else that is not a non-negative integer (NaN, Infinity, a string from a hand-edited
 * settings.json) falls back to the default.
 */
export function clampHistoryLimit(value: unknown): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        return DEFAULT_HISTORY_LIMIT;
    }
    return Math.min(value, MAX_HISTORY_LIMIT);
}

/** The behaviour differences between tmux releases that the attach chain has to know
 * about. Everything else it uses was verified to behave the same on 2.6 (the floor),
 * 3.0a, 3.4, 3.5a and 3.8 by the real-tmux rig (`test/rig`). */
export interface TmuxFeatures {
    /** tmux ≥ 3.7 applies a changed `history-limit` to existing panes ("When
     * history-limit is changed, apply to existing panes", CHANGES 3.7; verified 3.5a no,
     * 3.8 yes). There a session-scoped value reaches our pane — and, conversely, touching
     * the GLOBAL would resize every pane on the user's server. */
    readonly liveHistoryLimit: boolean;
    /** The client's `-T` feature list (tmux ≥ 3.2; `hyperlinks` from 3.4), or `undefined`
     * where the flag does not exist — or the version is unknown, since an unknown FLAG is a
     * usage error and no terminal at all. See {@link CLIENT_FEATURES}. */
    readonly clientFeatures?: string;
    /** `new-session -e` exists (tmux ≥ 3.2), so the pane can be told `COLORTERM`. False for
     * an unknown version, for the same reason as `clientFeatures`. */
    readonly sessionEnvironment: boolean;
}

/** What VS Code's terminal (xterm.js) can do that tmux does not assume of a bare
 * `xterm-256color`: 24-bit colour, and — where tmux knows the feature — synchronized output
 * (its own repaints on attach and resize arrive as one frame) and OSC 8 hyperlinks. Without
 * them tmux quantised every RGB colour to the 256 palette and dropped hyperlinks outright
 * (both reproduced on 3.4). Passed with the client's `-T`, so it describes THIS client only:
 * nothing is written to the server and the user's own clients are not re-described. */
const CLIENT_FEATURES = 'RGB,sync';
const CLIENT_FEATURES_WITH_HYPERLINKS = 'RGB,hyperlinks,sync';

/** Below tmux 3.2 there is no `-T`; the only way to get 24-bit colour through is the `Tc`
 * terminal override, and that is a SERVER option matched on the client's `TERM`. It is
 * appended once, and only to a server that says nothing about `Tc` yet (see
 * {@link truecolorOverridden}); it adds the one capability to `xterm*` clients — the user's
 * own included. */
const TRUECOLOR_OVERRIDE = 'xterm*:Tc';

/** What the pane is told about colour where `new-session -e` exists. The pane's environment
 * is the tmux server's, not VS Code's, so without it programs that look at `COLORTERM`
 * (as VS Code's own terminals set it) fall back to 256 colours. */
const PANE_COLORTERM = 'COLORTERM=truecolor';

/**
 * Feature table for a probed tmux version token (`3.4`, `3.0a`, `next-3.7`). An
 * unparseable or missing version (an exotic `tmux master` build) is treated as modern for
 * the history chain — it never touches the user's global, so on an old tmux the worst case
 * is our scrollback setting not applying, never a changed server — and as OLD for every
 * flag an old tmux would refuse (`-T`, `new-session -e`): a refused flag is no terminal.
 */
export function tmuxFeatures(version: string | undefined): TmuxFeatures {
    const match = version === undefined ? null : /(\d+)\.(\d+)/.exec(version);
    if (!match) {
        return { liveHistoryLimit: true, sessionEnvironment: false };
    }
    const major = parseInt(match[1], 10);
    const minor = parseInt(match[2], 10);
    const atLeast = (wantMajor: number, wantMinor: number): boolean =>
        major > wantMajor || (major === wantMajor && minor >= wantMinor);
    if (!atLeast(3, 2)) {
        return { liveHistoryLimit: false, sessionEnvironment: false };
    }
    return {
        liveHistoryLimit: atLeast(3, 7),
        clientFeatures: atLeast(3, 4) ? CLIENT_FEATURES_WITH_HYPERLINKS : CLIENT_FEATURES,
        sessionEnvironment: true,
    };
}

/** How long a claim may take ({@link buildClaimSessionCommand}). Well under the deadline its window
 * gives it (`TMUX_EXEC_DEADLINE_MS`), so that the two agree on whether it came in time. */
const CLAIM_GOOD_FOR_SECONDS = 5;

/** Per-session options applied at create time. */
export interface AttachOrCreateOptions {
    /** Emit `-D`, which alongside `-A` makes tmux behave like `attach-session -d`: evict
     * whatever client is already attached, then attach this one. Set ONLY when reclaiming
     * a slot this client owns whose pty VS Code kept alive past the window close (its
     * reconnection grace is 3h by default), never for a session another machine holds —
     * see `slotState.ts` for the ownership rule that gates it. Verified on a real tmux
     * 3.4 server: the stale client is dropped and the pane's process is untouched.
     * Default false. */
    readonly takeOver?: boolean;
    /** Scrollback lines for the session's pane. Clamped by {@link clampHistoryLimit};
     * default 50000. */
    readonly historyLimit?: number;
    /** The tmux binary the pty launches (the probe's absolute path). The chain's own shell
     * jobs run it too, so they talk to the same build. Default {@link TMUX_BIN}. */
    readonly tmuxPath?: string;
    /** The probed tmux version; selects the chain variant via {@link tmuxFeatures}.
     * Unknown → the modern chain. */
    readonly tmuxVersion?: string;
    /** This window's client id, written into the session as {@link OWNER_OPTION}. Must have
     * {@link isClientId}'s shape — it is a tmux argv element, so anything else is refused. */
    readonly owner?: string;
    /** Create detached and fail if the name exists (`new-session -d`, no `-A`): the claim
     * form ({@link buildClaimSessionCommand}). Default false (attach-or-create). */
    readonly detached?: boolean;
}

/**
 * `if-shell` test that succeeds when the server's `terminal-overrides` already say anything
 * about `Tc` — the user's own config or an earlier attach of ours — so the append below
 * happens once per server, never once per attach, and never against the user's wishes.
 *
 * ANY mention counts, removal (`Tc@`) included and whatever the pattern: looking only for our
 * own `xterm*:Tc` missed a user's `xterm-256color:Tc@`, and the append — later entries win —
 * switched back on the 24-bit colour they had switched off. The price of asking no more than
 * "is Tc mentioned" is that a server whose only mention is for an unrelated terminal stays at
 * 256 colours here; that is the safe side of a setting that is the user's. The pattern takes
 * `Tc` as a whole capability (`:Tc`, then `@`, `:`, the closing quote 2.6 prints, or the end).
 *
 * Check and append are two steps with a shell job between them, so two FIRST attaches racing
 * on a fresh server can both append. That is left as it is: the entry is identical, tmux
 * applies overrides in order and the second sets the same capability again, and the race
 * closes for good once either lands. A check inside the server is not available — an array
 * option expands to nothing in a format (`#{terminal-overrides}` is empty on 2.6, 3.0a and
 * 3.4), and a marker option would stop recognising an override the user already has.
 */
function truecolorOverridden(tmux: string): string {
    return `${tmux} show-options -s terminal-overrides | grep -Eq ':Tc(@|:|"|$)'`;
}

/**
 * The argv form for attach-or-create — the array a VS Code terminal profile
 * carries as `shellArgs` (with `shellPath` the probed tmux). The pty host hands argv to
 * `execve` **directly, with no intervening shell**, so elements are not shell-escaped and
 * the tmux command separator is a bare `;` element. tmux itself still interprets parts of
 * it (formats in `-c` and in shell jobs, a trailing `;`), which {@link tmuxLiteralPath}
 * and {@link jobTmux} neutralise.
 *
 * Every write here is either scoped to OUR session (`-t =<name>:`) or applied only while
 * the user's server still holds tmux's default, so a setting the user configured is never
 * overwritten. The one global we borrow, `history-limit` on tmux < 3.7, is put back to
 * the user's exact value before anything that can fail.
 *
 * It opens with the tmux CLIENT's own flags, before the first command: `-u` always, and
 * `-T <features>` where it exists. `-u` because tmux decides per client, from
 * `LC_ALL`/`LC_CTYPE`/`LANG`, whether the terminal is UTF-8, and under `LC_ALL=C` (common
 * in container images) it replaced every non-ASCII glyph with `_` — in a terminal that
 * renders UTF-8 whatever the locale says (reproduced on 3.4).
 */
export function buildAttachOrCreateArgv(
    name: string,
    cwd: string,
    shell?: string,
    opts: AttachOrCreateOptions = {},
): string[] {
    const historyLimit = String(clampHistoryLimit(opts.historyLimit ?? DEFAULT_HISTORY_LIMIT));
    const tmux = jobTmux(opts.tmuxPath ?? TMUX_BIN);
    // `-D` must sit with the other `new-session` flags, before `-s`: it is a flag of the
    // attach behaviour `-A` selects, not a standalone command.
    const mode = opts.detached ? ['-d'] : opts.takeOver ? ['-A', '-D'] : ['-A'];
    const features = tmuxFeatures(opts.tmuxVersion);
    const create = ['new-session', ...mode, '-s', name, '-c', tmuxLiteralPath(cwd)];
    if (opts.detached) {
        // The claim answers with which session it created ({@link parseClaimedSession}).
        create.push('-P', '-F', '#{session_created}');
    }
    if (features.sessionEnvironment) {
        // Read only when the session is created; an attach to an existing one ignores it.
        create.push('-e', PANE_COLORTERM);
    }
    if (shell !== undefined) {
        create.push(shell);
    }
    // Before 3.7, `history-limit` is read only when a PANE is created, and `new-session`
    // creates the session's one pane before any chained command runs, so a session-scoped
    // value set afterwards never reached it (pane stayed at 2000 while `show-options` said
    // 50000). The global is the only lever there: save the user's value, set ours, create,
    // put theirs back. The save is a shell job reading `show-options -gv`, because a
    // `#{history-limit}` format resolves through the most recent session and would pick up a
    // session-local value as if it were the global (verified on the rig). The old restore,
    // `set-option -gu`, reset the global to tmux's built-in 2000 instead of the user's value.
    // `run-shell` blocks the chain until the job is done, and nothing between the save and
    // the restore yields, so a concurrent attach cannot observe our value.
    const borrowGlobal = !features.liveHistoryLimit;
    const head = borrowGlobal
        ? [
            'run-shell', `${tmux} set-option -g ${SAVED_HISTORY_OPTION} "$(${tmux} show-options -gv history-limit)"`,
            ';', 'set-option', '-g', 'history-limit', historyLimit,
            ';', ...create,
            ';', 'set-option', '-gF', 'history-limit', `#{${SAVED_HISTORY_OPTION}}`,
        ]
        : create;
    // `set-option`'s `-t` is target-WINDOW syntax (unlike `set-window-option`'s,
    // which accepts a bare `=<name>` exact-match session target fine): confirmed
    // against a real tmux 3.4 server that a bare `=<name>` there is NOT resolved
    // as "exact-match session, default window" and fails with "no such session"
    // — `status`/`history-limit` silently never applied. `=<name>:` (trailing colon =
    // exact session, empty/default window) is the form `set-option` actually accepts.
    const session = `=${name}:`;
    // Right after the create, before anything later in the chain can fail: a session without
    // our tag reads as "owner unknown" to every other machine, i.e. never ours to reclaim.
    const tag = opts.owner === undefined ? [] : [';', 'set-option', '-t', session, OWNER_OPTION, checkedOwner(opts.owner)];
    const folder = folderTag(cwd);
    // 24-bit colour for this client. With `-T` it is the client's own property; without, the
    // `Tc` override has to be on the server BEFORE `new-session` opens the client's terminal,
    // so it leads the chain — appended only if no such override is there yet. `-as` in one
    // string, never a bare `-s` element: `terminalProvider` finds the session name after the
    // first `-s` of this array.
    const client = features.clientFeatures === undefined
        ? ['-u', 'if-shell', truecolorOverridden(tmux), '', `set-option -as terminal-overrides ",${TRUECOLOR_OVERRIDE}"`, ';']
        : ['-u', '-T', features.clientFeatures];
    return [
        ...client,
        ...head,
        ...tag,
        // Two session options a user may have changed globally, each of which breaks a
        // terminal outright (both reproduced 2.6 … 3.8). `destroy-unattached on` kills the
        // session, and the work in it, with its last client, i.e. on every disconnect.
        // `detach-on-destroy off` moves the client to another session when ours ends, so
        // `exit` left a tab mirroring another terminal or the user's own `main`.
        ';', 'set-option', '-t', session, 'destroy-unattached', 'off',
        ';', 'set-option', '-t', session, 'detach-on-destroy', 'on',
        ';', 'set-window-option', '-t', `=${name}`, 'remain-on-exit', 'off',
        ';', 'set-option', '-t', session, 'status', 'off',
        // On ≥ 3.7 this is what sizes the pane; before that it only covers windows created
        // later, and is harmless.
        ';', 'set-option', '-t', session, 'history-limit', historyLimit,
        // Invisible UX, not a nicety: tmux defaults `mouse` to off, which leaves mouse
        // reporting disabled, so the scroll wheel emits arrow keys straight into the
        // shell — the wheel "scrolls commands" (bash history) instead of the screen.
        // Trade-off (accepted deliberately): with mouse reporting on, drag-selection
        // belongs to tmux rather than VS Code (it reaches the local clipboard as OSC 52).
        // Alt+drag remains the escape hatch to VS Code's own selection.
        ';', 'set-option', '-t', session, 'mouse', 'on',
        // No tmux prefix in our sessions: C-b was swallowed as tmux's prefix on every
        // version (Claude Code uses it), and a prefix is tmux UI the user never asked for.
        // Session-scoped, so the user's own sessions keep theirs. `None` verified at 2.6.
        ';', 'set-option', '-t', session, 'prefix', 'None',
        ';', 'set-option', '-t', session, 'prefix2', 'None',
        // A lone Esc is held for `escape-time` to tell it from an Alt- sequence: 500 ms by
        // default before 3.5, which makes Esc lag in every TUI. It is a SERVER option, so
        // lower it only while it still holds that old default — a value the user chose
        // stays. (3.5+ defaults to 10 already, so this is a no-op there.)
        ';', 'if-shell', '-F', `#{==:#{escape-time},${LEGACY_ESCAPE_TIME}}`, `set-option -s escape-time ${ESCAPE_TIME}`,
        // A program in the terminal may set the LOCAL clipboard (OSC 52), as it may in the
        // editor's own terminal: that is how a remote tool copies. tmux's default, `external`,
        // drops that; its own copy mode, i.e. a drag-select, reaches the clipboard with either
        // (measured on 2.6, 3.4 and 3.8). `set-clipboard` is a SERVER option (a
        // session-targeted write is silently promoted, verified on 3.4), so this holds for the
        // user's own sessions on this server too. It is changed only from the default: a user
        // who set `off` keeps it. (An explicit `external` is indistinguishable from the default.)
        ';', 'if-shell', '-F', '#{==:#{set-clipboard},external}', 'set-option -s set-clipboard on',
        // The keyboard half of the same Invisible-UX problem `mouse on` fixes for the
        // wheel. tmux binds nothing to PageUp in the root table, so the key reaches the
        // shell as bytes — and readline's stock `/etc/inputrc` (plus most zsh setups)
        // maps it to history-search-backward, so PageUp "scrolls" to the COMMAND above
        // instead of the screen. `copy-mode -u` enters copy mode already paged up one
        // screen; `-e` makes it exit by itself once PageDown reaches the bottom.
        //
        // The inner `if-shell -F` is a format test (no shell per keypress) against
        // `PASS_KEYS_THROUGH` (`pagingKeys.ts`): the binding takes the key ONLY at a bare shell prompt, so
        // vim/less/htop and normal-screen TUIs like Claude Code keep their own keys.
        // PageDown deliberately has no else-branch: outside copy mode there is nothing
        // below the live screen.
        //
        // Key tables are SERVER-global (tmux has no per-session bindings), so each key is
        // bound only when the user has nothing of their own on it: their PageUp binding
        // wins; ours from an earlier attach is replaced (it may predate the session-name
        // guard). That test needs a shell job (no format can see bindings): one short
        // `list-keys | grep` per key, per attach. The then-branch is empty — "the user
        // bound it, leave it". The predicate confines the binding to our own sessions.
        ';', 'if-shell', rootKeyBound(tmux, 'PPage'), '',
        pagingBinding('PPage'),
        ';', 'if-shell', rootKeyBound(tmux, 'NPage'), '',
        pagingBinding('NPage'),
        // Last, so that a tmux that refused it would have done everything else already. Every
        // attach writes it, which also labels the sessions older versions created.
        ...(folder === undefined ? [] : [';', 'set-option', '-t', session, FOLDER_OPTION, folder]),
    ];
}

/**
 * Claim a brand-new slot ON THE REMOTE before handing it to a terminal: the attach chain of
 * {@link buildAttachOrCreateArgv} with a detached create (`new-session -d`, no `-A`), run
 * through a shell. tmux runs one client's command list without interleaving another's, so
 * of two machines claiming the same name at once exactly one creates it and the other gets
 * `duplicate session` (see {@link isDuplicateSession}) and moves on to the next slot. The
 * terminal's own argv then attaches the session that now exists. Without it, both machines
 * read "slot 0 is free", both returned `new-session -A -s <slot 0>`, and the second spawn
 * attached to the first's brand-new session: one shell, two machines, mirrored (reproduced on
 * the rig).
 *
 * It starts by restoring a lost server socket ({@link REACH_SERVER}): `new-session` would
 * otherwise start a second server and leave the terminals of the first out of reach. With a server
 * that does not answer the claim fails, and the terminal is a plain shell this once.
 *
 * Below 3.7 the chain borrows the GLOBAL `history-limit` around the create; a refused create
 * aborts the chain before its restore, so the restore is repeated here on failure (the saved
 * value is the one this chain just stored).
 *
 * A claim that took longer than {@link CLAIM_GOOD_FOR_SECONDS} takes itself back: it ends the
 * session it has just created, as nobody waits for it any more, and fails. While tmux hangs, a
 * command waits on the host, and it is carried out when tmux goes on, long after its window has
 * opened a plain shell instead, or was reloaded. No look at the list can be relied on to find such a
 * session: the chain's `run-shell` lets a list that was sent later answer first (every time, on
 * 2.6, 3.4 and 3.8).
 */
export function buildClaimSessionCommand(name: string, cwd: string, opts: Omit<AttachOrCreateOptions, 'takeOver' | 'detached'> = {}): string {
    const tmux = escapeShellArg(opts.tmuxPath ?? TMUX_BIN);
    const argv = buildAttachOrCreateArgv(name, cwd, undefined, { ...opts, detached: true });
    const giveBack = tmuxFeatures(opts.tmuxVersion).liveHistoryLimit
        ? ''
        : ` || { rc=$?; ${tmux} set-option -gF history-limit ${escapeShellArg(`#{${SAVED_HISTORY_OPTION}}`)}; (exit $rc); }`;
    const takeBack = buildKillSessions([{ name, created: undefined }], {
        spareAttached: true, onlyOwner: opts.owner, onlyNeverAttached: true, tmuxPath: opts.tmuxPath,
    });
    // The answer goes through the shell: nobody may be there to read it any more, and tmux failing
    // to print it must not look like a refused create.
    return `${REACH_SERVER}; t=$(date +%s); c=$(${tmux} ${argv.map(escapeShellArg).join(' ')}${giveBack}) `
        + `&& if [ $(($(date +%s)-t)) -le ${CLAIM_GOOD_FOR_SECONDS} ]; then echo "$c"; else { ${takeBack}; } >/dev/null; false; fi`;
}

/** When the session a {@link buildClaimSessionCommand} run created was created (epoch seconds, the
 * remote's clock), as every list reports it from then on. `undefined` when the answer does not say:
 * that is no sign that the claim failed. */
export function parseClaimedSession(stdout: string): number | undefined {
    const created = /^\d+$/.exec(stdout.trim());
    return created ? parseInt(created[0], 10) : undefined;
}

/** tmux's refusal to create a session whose name already exists. */
export function isDuplicateSession(stderr: string): boolean {
    return /duplicate session/.test(stderr);
}
