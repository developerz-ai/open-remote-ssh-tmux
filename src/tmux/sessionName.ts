import { createHash } from 'crypto';

// What a session of ours is called, and whose it is: the deterministic name for (host, folder,
// slot), its inverse, and the canonical spelling of the two halves. The name is the whole
// identity: re-opening a folder re-attaches the same session because it computes the same name,
// and the reaper may only touch names this module could have minted. Pure.

/** Namespace prefix for the sessions this extension owns. Reaping only ever
 * touches `code-*` sessions; the user's own sessions (e.g. `main`) are untouched. */
export const SESSION_PREFIX = 'code-';

/** Length of the workspace hash embedded in a session name (sha1 hex chars). */
const HASH_LENGTH = 12;

/** Session name shape this extension produces and is allowed to reap:
 * `code-<sha1_12>-<slot>`. Hex + digits only — no `.`/`:` (both forbidden by
 * tmux in session names). Matching this, not a bare `code-` prefix, keeps the
 * reaper conservative: a foreign `code`, `codex-x`, or `code-notes` is ignored.
 *
 * The hash length is pinned to exactly {@link HASH_LENGTH} and the slot may not carry
 * leading zeros, so this admits only names this extension could actually have MINTED.
 * A loose `[0-9a-f]+-\d+` also matched `code-a-0` and `code-<hash>-007` — shapes we
 * never produce, i.e. someone else's sessions — and this regex is the reaper's kill
 * permit (`shouldReap`). Erring wide there means killing a stranger's session; erring
 * narrow means leaving one corpse for the next connect. Only one of those is recoverable. */
const OWNED_SESSION_RE = new RegExp(`^${ownedSessionPattern()}$`);

/** The same shape as text, for a remote `grep -E` (`tmuxBootstrap.ts`). */
export function ownedSessionPattern(): string {
    return `${SESSION_PREFIX}[0-9a-f]{${HASH_LENGTH}}-(0|[1-9][0-9]{0,14})`; // a number up to 2^53, as `sessionSlot` requires
}

/** {@link OWNED_SESSION_RE} up to the slot, as a glob: what tmux 2.6 can match in a format. */
export const OWNED_NAME_GLOB = `${SESSION_PREFIX}${'[0-9a-f]'.repeat(HASH_LENGTH)}-`;

/**
 * Deterministic session name for a (host, workspace, terminal-slot) triple:
 * `code-<sha1_12(host + ' ' + workspacePath)>-<slot>`. Same inputs always yield
 * the same name, so re-opening a workspace re-attaches the SAME session instead
 * of spawning a duplicate (`tmux new-session -A`). The `code-` prefix is the
 * namespace the reaper is allowed to touch.
 */
export function sessionName(hostKey: string, workspaceKey: string, slot: number): string {
    if (!Number.isInteger(slot) || slot < 0) {
        throw new Error(`tmux session slot must be a non-negative integer, got: ${slot}`);
    }
    return `${SESSION_PREFIX}${workspaceHash(hostKey, workspaceKey)}-${slot}`;
}

/** The sha1-12 of `host + ' ' + workspacePath` embedded in every session name for
 * a (host, workspace). Shared by `sessionName` (build) and `sessionSlot` (parse)
 * so the two can never drift. */
function workspaceHash(hostKey: string, workspaceKey: string): string {
    return createHash('sha1').update(`${hostKey} ${workspaceKey}`).digest('hex').slice(0, HASH_LENGTH);
}

/**
 * The slot encoded in `name` iff it is one of THIS (host, workspace)'s sessions —
 * i.e. `name === sessionName(hostKey, workspaceKey, slot)`. Returns `undefined`
 * for anything else: a different workspace/host's session (hash mismatch), a
 * foreign session, or a malformed suffix. This maps a remote `list-sessions` row
 * back to a local slot by matching the full `code-<hash>-` prefix — never a bare
 * `code-`, so a sibling workspace on the same host can't collide with our slots.
 */
export function sessionSlot(name: string, hostKey: string, workspaceKey: string): number | undefined {
    const prefix = `${SESSION_PREFIX}${workspaceHash(hostKey, workspaceKey)}-`;
    if (!name.startsWith(prefix)) {
        return undefined;
    }
    const suffix = name.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) {
        return undefined;
    }
    const slot = parseInt(suffix, 10);
    // Enforce the round trip the doc comment promises, rather than trusting `\d+`.
    // `parseInt` is lossy in two ways that both break `name === sessionName(…, slot)`:
    // a zero-padded `007` decodes to 7, and a suffix past 2^53 (`9999…`) rounds to a
    // value that is still `Number.isInteger`, so it would sail straight through
    // `sessionName`. Either way the caller re-derives a DIFFERENT name from the slot —
    // `TmuxTerminalProvider` does exactly that when it adopts a remote session or claims
    // a restore — and attaches a brand-new empty session while the real one is left on
    // the remote with nothing pointing at it. That is the zombie this fork exists to
    // prevent, so a name we could not have minted is simply not ours.
    return String(slot) === suffix ? slot : undefined;
}

/** True iff the name matches the `code-<hash>-<slot>` namespace this extension owns. */
export function isOurSession(name: string): boolean {
    return OWNED_SESSION_RE.test(name);
}

/** The resolved SSH target a window connects to — what the session identity is keyed on. */
export interface SshTarget {
    /** `HostName` from the user's SSH config (tokens expanded), else the host as typed. */
    readonly hostName: string;
    readonly user: string;
    readonly port: number;
}

/**
 * The host half of the session identity: the target the connection actually reaches, not
 * the alias the user typed. Keyed on the alias, `myvps`, `203.0.113.7` and `myvps.lan` were
 * three identities for one machine, so a hand-off between a PC that uses the alias and a
 * laptop that uses the address silently never matched. The user and port are part of it:
 * a different account is a different tmux server, and a different port can be another
 * machine behind the same address. Host names are case-insensitive (DNS), so lower-cased.
 */
export function canonicalHostKey(target: SshTarget): string {
    return `${target.user}@${target.hostName.toLowerCase()}:${target.port}`;
}

/**
 * The workspace half of the session identity: the folder path with repeated slashes
 * collapsed and the trailing one stripped, so `/srv/proj`, `/srv/proj/` and `//srv/proj`
 * are one workspace. The root stays `/`. Symlinks are NOT resolved — that needs the remote
 * (`realpath`) and would move the identity of every session when a link is retargeted.
 */
export function canonicalWorkspaceKey(path: string): string {
    const collapsed = path.replace(/\/{2,}/g, '/');
    return collapsed.length > 1 ? collapsed.replace(/\/$/, '') : collapsed;
}
