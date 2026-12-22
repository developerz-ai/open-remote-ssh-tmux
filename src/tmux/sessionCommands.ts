import { escapeShellArg, loginShellCommand } from '../common/shellQuote';
import { onTmuxServer, WATCH_STOPPED_MARKER } from './remoteExec';
import { isOurSession } from './sessionName';
import { checkedOwner, CLOSED_CLEARED, CLOSED_OPTION, OWNER_OPTION, RUNNING_OPTION } from './sessionOptions';
import { REACH_SERVER } from './socketRecovery';
import { classifyTmuxFailure } from './tmuxAnswers';
import { TMUX_BIN } from './tmuxSyntax';

// What is done to sessions that exist: asked for, tagged, renamed, marked closed, killed. Every
// target is exact (`=name`), and what must still be true at the moment of a kill or of a change
// of owner is checked inside tmux, in the command that does it.

/**
 * The close watch: one remote command per SSH connection of a window, started when the tmux
 * layer wires and left running. It reads its stdin — the ssh channel — until EOF. Had nothing
 * been written to it, the connection that started it is gone, and it marks every session this
 * window owns (`@orst_owner` = `owner`) as closed by it, at the remote clock. Anything written
 * means that it was told to stop (`createCloseWatch`): it says so and marks nothing.
 *
 * Why the remote has to do this: a closing window cannot. VS Code kills the extension host
 * ~4 ms after telling it to terminate (EDH, VSCodium 1.143), so a detach sent from the window
 * never arrives, while the window's tmux client lives on in VS Code's pty host for the
 * reconnection grace (3 h) and another machine sees the session as held. The connection
 * dropping is the one part of a close that reliably reaches the remote.
 *
 * It first ends the older watches of the same window ({@link endOlderWatches}): sshd may give up
 * on a dead connection many minutes after the window came back on another. That watch then
 * marked an open window's terminals as closed, and another machine took them without asking; or
 * it replaced what the real close had recorded.
 *
 * It only MARKS. A reload and a network blip drop the connection too, and a window that comes
 * back must find its terminals still attached; so nothing is detached here, and another machine
 * reads the marker only alongside the client's input time (`isClientStale`). The watch of the
 * window that is back withdraws it, on every session the window owns. It has to be this command
 * that does it, after it ended the older watches: sent separately, the withdrawal could get
 * there first and an older watch set the marker again. Every session, marked or not, because
 * the last `set-option` of a watch that was just ended may still be on its way to tmux.
 *
 * Next to the marker goes the program that is in the foreground at that moment
 * ({@link RUNNING_OPTION}), which is what "finished while you were away" is told from
 * (`awayNotice.ts`). It is the second command of the same tmux call: were it refused, the
 * marker would still be set. tmux fills the name in itself (`-F`, there since 2.6), so a
 * hostile program name never passes through a shell and is stored literally (verified 2.6 … 3.8).
 *
 * `tmpdir` is the connection's `TmuxCapability.tmpdir`: this command does not go through
 * `createRemoteExec`, so it has to be told which server the terminals are on.
 *
 * `trap '' HUP` and the redirections keep it alive and quiet once the channel is gone (the
 * marking runs after EOF, when nothing may be written to it). Under `sh -c`, one line, like
 * every other remote command here, so no login shell parses a byte of it.
 */
export function buildCloseWatchCommand(owner: string, tmuxPath = TMUX_BIN, tmpdir?: string): string {
    const id = escapeShellArg(checkedOwner(owner));
    const tmux = escapeShellArg(tmuxPath);
    const onEachOfOurs = (command: string): string =>
        `${tmux} list-sessions -F '#{${OWNER_OPTION}} #{session_name}' </dev/null | while read -r o n; do [ "$o" = ${id} ] && ${tmux} ${command}; done`;
    const withdraw = onEachOfOurs(`set-option -t "=$n:" ${CLOSED_OPTION} ${CLOSED_CLEARED}`);
    const mark = onEachOfOurs(`set-option -t "=$n:" ${CLOSED_OPTION} "${checkedOwner(owner)}:$now" `
        + `${escapeShellArg(';')} set-option -F -t "=$n:" ${RUNNING_OPTION} ${escapeShellArg('#{pane_current_command}')}`);
    const script = `trap '' HUP; ${endOlderWatches(owner)}{ ${withdraw}; } >/dev/null 2>&1; `
        + `said=$(cat); if [ -n "$said" ]; then echo ${WATCH_STOPPED_MARKER}; exit 0; fi; exec >/dev/null 2>&1; now=$(date +%s); ${mark}`;
    return loginShellCommand(onTmuxServer(script, { tmpdir }));
}

/**
 * Shell code that ends every other close watch of `owner` on this host. A watch is recognised by
 * its own text around the client id, which no other process has: 1.5.1's reads the same there.
 * Being asked by the newer one, it needs no clock and leaves nothing behind.
 *
 * `/proc` first, because some images have no `pgrep` (as in `server-setup.sh`); macOS and the
 * BSDs have no such `/proc`, and BusyBox `grep` cannot search it. A host with neither keeps the
 * older watch. `[P]` keeps the search from finding itself, and a login shell that stays around
 * its command does not match either, because there the quotes are escaped. The signal ends the
 * watch at once: it is waiting for `cat`, and ignores only HUP.
 */
function endOlderWatches(owner: string): string {
    const watch = escapeShellArg(`trap .. HU[P]; .* = .${checkedOwner(owner)}. . && .*${CLOSED_OPTION}`);
    return `for p in $(grep -lE ${watch} /proc/[0-9]*/cmdline || pgrep -f ${watch}); do `
        + 'p=${p#/proc/}; p=${p%/*}; [ "$p" = $$ ] || kill "$p"; done 2>/dev/null; ';
}

/**
 * Make `owner` the owner of session `name`: the window that has recognised one of its tabs, the
 * tmux client `clientPid`, as a client of it.
 *
 * Only while that is still true. Another machine can take the session over in between, and it
 * may be the very one the tag already names, so an unchanged tag proves nothing. Hence, in this
 * order: read the tag and when a client last attached; see that our client is still there; and
 * let tmux write only if neither value has changed, in the one command that also writes.
 *
 * `#{session_last_attached}` counts whole seconds: a take-over in the second in which our own
 * client attached would leave it unchanged. So the look at our client waits until that second
 * is over. A take-over before the look has evicted our client; one after it carries a later time.
 * With a clock that was set back meanwhile nothing is written: a tag that stays foreign only
 * means that this window asks before it takes the session back.
 */
export function buildSetOwnerCommand(name: string, owner: string, clientPid: number, tmuxPath = TMUX_BIN): string {
    if (!isOurSession(name)) {
        throw new Error(`refusing to tag a foreign session: ${JSON.stringify(name)}`);
    }
    if (!Number.isSafeInteger(clientPid) || clientPid <= 0) {
        throw new Error(`not a process id: ${clientPid}`);
    }
    const tmux = escapeShellArg(tmuxPath);
    const state = `#{${OWNER_OPTION}} #{session_last_attached}`;
    const secondIsOver = '[ "${seen##* }" -lt "$(date +%s)" ]';
    // `$seen` goes back into a tmux format, so it may hold nothing but a tag and a number.
    return `seen=$(${tmux} display-message -p -t "=${name}:" ${escapeShellArg(state)}) `
        + `&& case "$seen" in *[!0-9a-f\\ -]*|*" ") false;; esac `
        + `&& { ${secondIsOver} || { sleep 1; ${secondIsOver}; }; } `
        + `&& ${tmux} list-clients -t "=${name}" -F ${escapeShellArg('#{client_pid}')} | grep -qx ${clientPid} `
        + `&& ${tmux} if-shell -F -t "=${name}:" "#{==:${state},$seen}" "set-option -t =${name}: ${OWNER_OPTION} ${checkedOwner(owner)}"`;
}

// `-t <name>` is prefix/fuzzy target matching in tmux — `has-session -t code-<h>-0`
// would report `code-<h>-01` as present, and `kill-session -t code-<h>-0` would kill
// that neighbour (a live session). `=` forces an exact-name target. It sits OUTSIDE
// the quotes so the shell concatenates it onto the still-escaped name; the argv form
// (`buildAttachOrCreateArgv`) prepends it to the inert element instead. Every builder
// that takes a `-t` target uses `=`; `new-session -s` is exempt (it names the new
// session, exact by construction).

/** `tmux has-session -t =<name>`. */
export function buildHasSession(name: string, tmuxPath = TMUX_BIN): string {
    return `${escapeShellArg(tmuxPath)} has-session -t =${escapeShellArg(name)}`;
}

/** `tmux rename-session -t =<from> <to>` — moves a session of the legacy (alias-keyed)
 * identity to its canonical name. The process inside and any attached client are untouched.
 * `to` must be a name this extension mints; anything else is a programming error. */
export function buildRenameSession(from: string, to: string, tmuxPath = TMUX_BIN): string {
    if (!isOurSession(to)) {
        throw new Error(`refusing to rename to a foreign session name: ${JSON.stringify(to)}`);
    }
    return `${escapeShellArg(tmuxPath)} rename-session -t =${escapeShellArg(from)} ${escapeShellArg(to)}`;
}

/** Tag on each answer line of {@link buildHasSessionsCommand}. */
const HAS_TAG = '__has';

/**
 * One remote round-trip that asks `has-session` for every name — reconcile used to pay one
 * sequential round-trip per mapped slot (~400 ms each in the field). Each name is probed
 * with {@link buildHasSession} (exact `=name` target, escaped), its output captured, and its
 * exit status and message printed on one line tagged with the name's INDEX, so the answer
 * never depends on echoing a name back. Joined with `; ` rather than newlines: the whole
 * line travels inside a single-quoted `sh -c` argument, and a csh login shell rejects a
 * newline inside quotes. Parse with {@link parseHasSessions}.
 *
 * It starts like the lists do ({@link REACH_SERVER}): "no server" from one that has only lost its
 * socket would let the window forget terminals that run.
 */
export function buildHasSessionsCommand(names: readonly string[], tmuxPath = TMUX_BIN): string {
    return [
        REACH_SERVER,
        ...names.map((name, index) => `r=$(${buildHasSession(name, tmuxPath)} 2>&1); printf '${HAS_TAG} %s %s %s\\n' ${index} "$?" "$r"`),
    ].join('; ');
}

/** One name's answer from {@link buildHasSessionsCommand}: tmux's exit status (`undefined`
 * when no line came back for it) and its first line of output (empty on success). */
export interface HasSessionAnswer {
    readonly code: number | undefined;
    readonly message: string;
}

/** Read {@link buildHasSessionsCommand} output back into one answer per name, in the order
 * the names were given. Untagged lines (login banners, a multi-line error's tail) and
 * out-of-range indexes are ignored; a name with no line reads as `code: undefined`. */
export function parseHasSessions(stdout: string, count: number): HasSessionAnswer[] {
    const answers: HasSessionAnswer[] = Array.from({ length: count }, () => ({ code: undefined, message: '' }));
    const lineRe = new RegExp(`^${HAS_TAG} (\\d+) (\\d+) ?(.*)$`);
    for (const line of stdout.split('\n')) {
        const match = lineRe.exec(line);
        if (!match) {
            continue;
        }
        const index = parseInt(match[1], 10);
        if (index < count) {
            answers[index] = { code: parseInt(match[2], 10), message: match[3].trim() };
        }
    }
    return answers;
}

/** Printed instead of a kill for a session that met a condition of its caller. */
const SPARED_ANSWER = '__spared';

/** One session to kill. */
export interface KillTarget {
    readonly name: string;
    /** `#{session_created}` of the very session that is meant. A slot's name is used again, and a
     * kill can arrive late: it must not end the next session by that name. `undefined`: not known,
     * which only a kill of a session nobody ever used ({@link KillOptions.onlyNeverAttached}) may
     * leave open. */
    readonly created: number | undefined;
}

/** What must still hold at the moment of the kill; see {@link buildKillSessions}. */
export interface KillOptions {
    /** Spare a session any client is attached to. */
    readonly spareAttached?: boolean;
    /** Spare a session that does not carry this client id as its owner. */
    readonly onlyOwner?: string;
    /** Spare a session a client has ever been attached to. Tmux's word for "never" is an empty
     * `#{session_last_attached}`; anything else in it, a 0 included, spares the session. */
    readonly onlyNeverAttached?: boolean;
    readonly tmuxPath?: string;
}

/**
 * Kill every session of `targets` in ONE round trip, each by exact name, answering in the lines of
 * {@link buildHasSessionsCommand}. Read with {@link parseKillSessions}.
 *
 * The caller decided from a list. By the time the kill arrives another machine may have attached,
 * or taken the session over, or a new session may have its name. tmux itself looks again, in the
 * same command that kills. The test names the session because `if-shell -t` falls back to some
 * other one when its target is gone; the kill is by exact name in any case.
 */
export function buildKillSessions(targets: readonly KillTarget[], opts: KillOptions = {}): string {
    const foreign = targets.find(({ name }) => !isOurSession(name));
    if (foreign !== undefined) {
        throw new Error(`refusing to kill a foreign session: ${JSON.stringify(foreign.name)}`);
    }
    // Each is true for a session to spare. Nested below because tmux 2.6 has no `||` in formats.
    const unless = (condition: string): string => `#{?${condition},0,1}`;
    const reasons = [
        unless('#{?#{==:$c,any},1,#{==:#{session_created},$c}}'),
        ...opts.spareAttached ? ['#{session_attached}'] : [],
        ...opts.onlyOwner === undefined ? [] : [unless(`#{==:#{${OWNER_OPTION}},${checkedOwner(opts.onlyOwner)}}`)],
        ...opts.onlyNeverAttached ? [unless('#{==:#{session_last_attached},}')] : [],
    ];
    const spare = reasons.reduceRight((others, reason) => `#{?${reason},1,${others}}`, '0');
    const words = targets.map(({ name, created }) => `${name}/${created ?? 'any'}`).join(' ');
    return `i=0; for s in ${words}; do n=\${s%/*}; c=\${s#*/}; `
        + `r=$(${escapeShellArg(opts.tmuxPath ?? TMUX_BIN)} if-shell -F -t "=$n:" "#{?#{==:#{session_name},$n},${spare},0}" `
        + `'display-message -p ${SPARED_ANSWER}' "kill-session -t =$n" 2>&1); `
        + `printf '${HAS_TAG} %s %s %s\\n' "$i" "$?" "$r"; i=$((i+1)); done`;
}

/** One session's fate: `gone` only on tmux's word (killed, or not there any more), `spared` when
 * a condition no longer held, `unconfirmed` for anything else. */
export type KillVerdict = 'gone' | 'spared' | 'unconfirmed';

/** Read {@link buildKillSessions} output into one verdict per name, in the order given. */
export function parseKillSessions(stdout: string, count: number): KillVerdict[] {
    return parseHasSessions(stdout, count).map(({ code, message }) => {
        if (code === 0) {
            return message === SPARED_ANSWER ? 'spared' : 'gone';
        }
        return classifyTmuxFailure(message, code) === 'absent' ? 'gone' : 'unconfirmed';
    });
}
