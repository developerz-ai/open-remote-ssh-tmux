import { escapeShellArg } from '../common/shellQuote';
import { isClientId } from './clientIdentity';
import type { RemoteExec } from './remoteExec';
import { canonicalWorkspaceKey, isOurSession, sessionSlot } from './sessionName';
import {
    CLOSED_OPTION,
    decodeFolderTag,
    FOLDER_OPTION,
    OWNER_OPTION,
    parseClosedMarker,
    RUNNING_OPTION,
    type CloseMarker,
} from './sessionOptions';
import { REACH_SERVER } from './socketRecovery';
import { BOOT_TAG, classifyTmuxFailure, NOW_TAG, taggedEpoch } from './tmuxAnswers';
import { TMUX_BIN } from './tmuxSyntax';

// Which persistent terminals run on this host right now, in WHICHEVER folder: the read side of
// "Go to Running Terminal..." and of the while-you-were-away notice (`awayNotice.ts`). Pure: one
// command line, its parser, and the recovery of a session's folder. No `vscode`, no `ssh2`.
//
// Separate from `buildListSessions`/`parseListSessions` (`sessionList.ts`) on purpose: that
// parser licenses kills and must stay small and strict. Nothing read here may ever decide one.
//
// How the signatures differ from the first design:
//   * `RunningTerminal.folder` is only ever a VERIFIED folder. A session name carries its folder
//     as a hash, and every other source (the recorded option, the pane's directory) can be stale
//     or forged, so `parseRunningTerminals` takes the host identities needed to check it
//     (`FolderContext`) and leaves `folder` out when nothing matches;
//   * `closedBy` carries when the window closed as well as whose it was;
//   * `now` is optional: a clock line that did not come back is "unknown", never a guess;
//   * `readRunningTerminals` reads a whole exec result, so "could not list" stays apart from
//     "nothing is running".

/** One persistent terminal on the host, as {@link parseRunningTerminals} reports it. All epochs
 * are the REMOTE's clock, in seconds. */
export interface RunningTerminal {
    /** The tmux session name (`code-<hash>-<slot>`). Never shown to the user. */
    readonly session: string;
    readonly slot: number;
    /** Name of the program in the foreground, never its arguments. Safe to show: control
     * characters are gone and the length is capped. */
    readonly program: string;
    /** The folder it was opened for, only when the hash in {@link session} proves it. */
    readonly folder?: string;
    readonly createdAt: number;
    readonly lastOutputAt: number;
    /** A client is on it, possibly one whose window is long gone (see {@link closedBy}). */
    readonly attached: boolean;
    /** When a client last typed into it or attached to it. Output does not count, nor does what
     * the terminal answers when tmux asks it on attaching; anything it sends unasked does
     * (verified 2.6 and 3.8). Absent: unknown. */
    readonly lastInputAt?: number;
    /** Client id (`clientIdentity.ts`) of the window that last attached. */
    readonly owner?: string;
    /** The window whose connection dropped while it owned this terminal, and when. It does not
     * mean that window is gone: ask {@link windowClosedAt}. */
    readonly closedBy?: CloseMarker;
    /** The program that was in the foreground when that window closed. */
    readonly programAtClose?: string;
}

/** Everything one {@link buildListRunningTerminals} run says. */
export interface RunningTerminalsSnapshot {
    /** The remote's clock; `undefined` when its line did not come back. */
    readonly now?: number;
    /** When the host booted. Linux only; in a container it is the container host's boot. */
    readonly bootedAt?: number;
    readonly terminals: readonly RunningTerminal[];
}

/** What it takes to prove which folder a session belongs to. */
export interface FolderContext {
    /** Host halves of the session identity: the canonical key (`canonicalHostKey`), then the
     * alias older versions used. */
    readonly hostKeys: readonly string[];
    /** Folders this machine remembers opening on this host (`RemoteLocationHistory`). */
    readonly knownFolders?: readonly string[];
}

const PANE_TAG = '__pane';
/** `<tag> <session> <path>`: directories the session's folder may be recovered from. */
const CWD_TAG = '__cwd';
const PATH_TAG = '__path';
const DIRECTORY_RE = /^(__cwd|__path) (\S+) ([^]*)$/;

/** One pane. Every field but the last is a single token (the options hold a client id, a
 * marker, base64 and a program name cut at its first space), so single spaces separate them. */
const PANE_FORMAT = `${PANE_TAG} #{session_name} #{session_created} #{window_activity} #{window_active}#{pane_active} `
    + `#{session_attached} i:#{session_activity} o:#{${OWNER_OPTION}} c:#{${CLOSED_OPTION}} f:#{${FOLDER_OPTION}} r:#{${RUNNING_OPTION}} #{pane_current_command}`;
const PANE_RE = /^__pane (\S+) (\d+) (\d+) ([01][01]) (\d+) i:(\S*) o:(\S*) c:(\S*) f:(\S*) r:(\S*) (.*)$/;

/** The remote command: one round trip, run through `RemoteExec`. `-u` because tmux otherwise
 * prints `_` for every non-ASCII byte under a C locale, and a folder `/srv/проект` would never
 * verify. The program is `#{pane_current_command}` only: titles, start commands and process
 * arguments can hold secrets. `#{session_path}` is empty before tmux 3.2. Like every list, it
 * first restores a lost server socket ({@link REACH_SERVER}). */
export function buildListRunningTerminals(tmuxPath = TMUX_BIN): string {
    const separator = escapeShellArg(';');
    return `${REACH_SERVER}; printf '${NOW_TAG} %s\\n' "$(date +%s)"; awk '/^btime /{print "${BOOT_TAG} " $2}' /proc/stat 2>/dev/null; `
        + `${escapeShellArg(tmuxPath)} -u list-panes -a -F ${escapeShellArg(PANE_FORMAT)} `
        + `${separator} list-panes -a -F ${escapeShellArg(`${CWD_TAG} #{session_name} #{pane_current_path}`)} `
        + `${separator} list-sessions -F ${escapeShellArg(`${PATH_TAG} #{session_name} #{session_path}`)}`;
}

/** Read {@link buildListRunningTerminals} output. Without `context` no `folder` is set. */
export function parseRunningTerminals(stdout: string, context?: FolderContext): RunningTerminalsSnapshot {
    const active = new Map<string, RegExpExecArray>();
    const lastOutput = new Map<string, number>();
    const directories = new Map<string, string[]>(); // by `<tag> <session>`
    for (const line of stdout.split('\n')) {
        const directory = DIRECTORY_RE.exec(line);
        if (directory) {
            const key = `${directory[1]} ${directory[2]}`;
            const known = directories.get(key) ?? [];
            known.push(directory[3]);
            directories.set(key, known);
        }
        const match = PANE_RE.exec(line);
        if (!match || !isOurSession(match[1])) {
            continue;
        }
        lastOutput.set(match[1], Math.max(Number(match[3]), lastOutput.get(match[1]) ?? 0));
        if (match[4] === '11') {
            active.set(match[1], match); // what the user sees: the active pane of the current window
        }
    }
    const terminals = [...active].map(([session, match]): RunningTerminal => {
        const [, , created, , , attached, input, owner, closed, folderTag, running, program] = match;
        // Where the folder may be read from, best first. All unverified.
        const candidates = [decodeFolderTag(folderTag), ...[PATH_TAG, CWD_TAG].flatMap(tag => directories.get(`${tag} ${session}`) ?? [])];
        const folder = context && recoverFolder(session, candidates, context);
        const closedBy = parseClosedMarker(closed);
        const programAtClose = cleanProgram(running);
        return {
            session,
            slot: Number(session.slice(session.lastIndexOf('-') + 1)),
            program: cleanProgram(program),
            createdAt: Number(created),
            lastOutputAt: lastOutput.get(session)!,
            attached: Number(attached) > 0,
            ...(/^\d+$/.test(input) ? { lastInputAt: Number(input) } : {}),
            ...(folder === undefined ? {} : { folder }),
            ...(isClientId(owner) ? { owner } : {}),
            ...(closedBy ? { closedBy } : {}),
            ...(programAtClose === '' ? {} : { programAtClose }),
        };
    });
    return { now: taggedEpoch(stdout, NOW_TAG), bootedAt: taggedEpoch(stdout, BOOT_TAG), terminals };
}

/** {@link parseRunningTerminals} for a whole exec result: `undefined` when the host could not be
 * asked, an empty list when it has no terminals. */
export function readRunningTerminals(
    result: { readonly stdout: string; readonly stderr: string; readonly code: number | undefined },
    context?: FolderContext,
): RunningTerminalsSnapshot | undefined {
    const answered = result.code === 0 || classifyTmuxFailure(result.stderr, result.code) === 'absent';
    return answered ? parseRunningTerminals(result.stdout, context) : undefined;
}

/** Ask the host which persistent terminals run on it: {@link readRunningTerminals} over one round
 * trip. Rejects when the host did not answer at all. */
export async function listRunningTerminals(exec: RemoteExec, tmuxPath: string | undefined, context?: FolderContext): Promise<RunningTerminalsSnapshot | undefined> {
    return readRunningTerminals(await exec(buildListRunningTerminals(tmuxPath)), context);
}

/**
 * When the window that has this terminal went away; `undefined` when it did not, `'unknown'` when
 * that cannot be told. The terminal then runs in the background even if `attached`: the closed
 * window's client lingers for hours.
 *
 * The close marker alone does not say so. The host sets it when a connection ENDS there, and after
 * a change of network that is minutes after the window has reconnected: the marker then names a
 * window that is there. Input after the marker proves that (as in `isClientStale`). Somebody who
 * only watches leaves no trace on the host, so their terminal still reads as left behind.
 */
export function windowClosedAt({ closedBy, owner, lastInputAt }: RunningTerminal): number | 'unknown' | undefined {
    if (closedBy === undefined || closedBy.client !== owner) {
        return undefined;
    }
    if (lastInputAt === undefined) {
        return 'unknown';
    }
    return lastInputAt > closedBy.at ? undefined : closedBy.at;
}

/** The first of `candidates` (then of the remembered folders) that `session`'s name proves to be
 * its folder, or `undefined`. Each is tried in the canonical spelling and, for sessions named by
 * older versions, as typed with and without a trailing slash; the spelling that verified is
 * returned, because opening that one is what finds the session again. */
export function recoverFolder(session: string, candidates: readonly string[], context: FolderContext): string | undefined {
    for (const folder of [...candidates, ...(context.knownFolders ?? [])].flatMap(withParents)) {
        const canonical = canonicalWorkspaceKey(folder);
        const spelling = [canonical, folder, `${canonical}/`].find(key =>
            context.hostKeys.some(hostKey => sessionSlot(session, hostKey, key) !== undefined));
        if (spelling !== undefined) {
            return spelling;
        }
    }
    return undefined;
}

/** `path` and every directory above it, nearest first; nothing for a path that is not absolute. */
function withParents(path: string): string[] {
    if (!path.startsWith('/')) {
        return [];
    }
    const paths = [path];
    for (let parent = canonicalWorkspaceKey(path); parent !== '/';) {
        parent = parent.slice(0, parent.lastIndexOf('/')) || '/';
        paths.push(parent);
    }
    return paths;
}

/** Longest program name shown. */
const MAX_PROGRAM_LENGTH = 40;

/** A program name fit for a label: the first word only (never an argument), without control and
 * text-direction characters, without the `$(` that VS Code would draw as an icon. */
function cleanProgram(raw: string): string {
    return raw.split(' ')[0].replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\$\(/g, '').slice(0, MAX_PROGRAM_LENGTH);
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'mksh', 'csh', 'tcsh', 'nu', 'xonsh', 'elvish', 'pwsh']);

/** Whether `name` is a command shell, i.e. the terminal sits at a prompt. */
export function isShellName(name: string): boolean {
    return SHELLS.has(name.replace(/^-/, ''));
}
