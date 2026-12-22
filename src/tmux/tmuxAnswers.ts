// Reading what tmux and the remote say, in the parts every parser shares. The rule throughout:
// only a complete, positive answer counts. "Could not ask" is never "not there".

/** What one tmux targeting command's outcome says about its session. Only `absent` is
 * proof the session is gone; `unreachable` (could not ask / unexplained failure) and
 * `incompatible` (client and server tmux disagree) say nothing about it. */
export type TmuxTargetVerdict = 'present' | 'absent' | 'unreachable' | 'incompatible';

/** tmux's "that session / that server is not there" messages. `error connecting … (No such
 * file or directory)` is how tmux 3.4 reports a missing socket (verified) — no server, so
 * nothing to find — and `Connection refused` a dead server's stale socket. Any other
 * `error connecting` (e.g. `Permission denied`) is a reachability problem, not absence, whatever
 * the path in it reads like. */
const ABSENT_RE = /^(?:can't find session|session not found|no server running|error connecting to .*\((?:No such file or directory|Connection refused)\)$)/m;

/** A client/server protocol skew (the tmux binary was upgraded under a running server). */
const INCOMPATIBLE_RE = /protocol version mismatch/;

/**
 * Classify a tmux targeting command (`has-session`, `kill-session`) by exit status and
 * message. Pure. Errs towards `unreachable`: a missing exit status, an empty message, or
 * an unrecognised error (tmux not on PATH, a shell error) never reads as `absent`, because
 * `absent` is what licenses dropping a mapping — dropping one wrongly strands a live session.
 */
export function classifyTmuxFailure(stderr: string, code: number | undefined): TmuxTargetVerdict {
    if (code === undefined) {
        return 'unreachable';
    }
    if (code === 0) {
        return 'present';
    }
    if (ABSENT_RE.test(stderr)) {
        return 'absent';
    }
    if (INCOMPATIBLE_RE.test(stderr)) {
        return 'incompatible';
    }
    return 'unreachable';
}

/** Tag on a line with the remote's clock. */
export const NOW_TAG = '__now';

/** Tag on a line with the time the remote booted. */
export const BOOT_TAG = '__boot';

/** The epoch on the first `<tag> <seconds>` line. */
export function taggedEpoch(stdout: string, tag: string): number | undefined {
    const match = new RegExp(`^${tag} (\\d+)\\s*$`, 'm').exec(stdout);
    return match ? parseInt(match[1], 10) : undefined;
}

/** Parse a token as a non-negative integer, or `undefined` if it is not one. */
export function toNonNegativeInt(token: string): number | undefined {
    if (!/^\d+$/.test(token)) {
        return undefined;
    }
    return parseInt(token, 10);
}
