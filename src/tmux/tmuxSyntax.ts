import { escapeShellArg } from '../common/shellQuote';

// How to say a thing to tmux without it reading more into it: tmux format-expands several of its
// arguments, and treats a trailing `;` as a separator, although no shell is involved. Quoting for
// a shell is `escapeShellArg`; quoting for the login shell is `loginShellCommand`.

/** The tmux binary a command line runs when the probe resolved no absolute path — a bare
 * `tmux` on PATH. Shared with `terminalProvider.ts`'s `shellPath` fallback. */
export const TMUX_BIN = 'tmux';

/** A user option nothing ever sets, so it expands to nothing. See {@link tmuxLiteral}. */
const UNSET_OPTION = '@orst_none';

/** `text` with tmux's format expansion neutralised: `##` is its literal `#`. Except before a
 * `[`, where tmux >= 3.2 keeps the whole run of `#` as a style marker and a folder `x#[b]`
 * became `x##[b]` (reproduced on 3.4, 3.5a and 3.8, not on 2.6 and 3.0a). An expansion to
 * nothing between the two reads the same on every version. */
function tmuxLiteral(text: string): string {
    return text.replace(/#/g, '##').replace(/#\[/g, `##{${UNSET_OPTION}}[`);
}

/**
 * `cwd` as tmux must receive it to land in exactly that directory. Two parts of tmux read
 * an argv element even though no shell does (both verified on 2.6 … 3.8 by the rig):
 *  - `new-session -c` is FORMAT-EXPANDED: a directory named `x#(touch $HOME/pwned)` ran
 *    that command, and `x#S` became the session name. See {@link tmuxLiteral}.
 *  - an element ending in `;` is a command separator: `x;` was split off and the shell
 *    started in $HOME. `\;` is the literal; tmux drops just that one backslash, so a path
 *    already ending in `\;` becomes `\\;` and survives too.
 */
export function tmuxLiteralPath(path: string): string {
    const escaped = tmuxLiteral(path);
    return escaped.endsWith(';') ? `${escaped.slice(0, -1)}\\;` : escaped;
}

/** The tmux binary as a word inside a tmux shell job (`run-shell` / `if-shell`): shell-quoted,
 * and literal to tmux, which format-expands the job's command before the shell sees it. */
export function jobTmux(tmuxPath: string): string {
    return tmuxLiteral(escapeShellArg(tmuxPath));
}
