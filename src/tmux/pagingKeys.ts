import { OWNED_NAME_GLOB } from './sessionName';

// PageUp and PageDown at a shell prompt scroll the terminal, as they do in any other VS Code
// terminal. tmux key tables belong to the whole server, so everything here is about binding them
// for our own sessions without touching what the user has.

/**
 * The `if-shell -F` predicate guarding the PageUp/PageDown bindings below: expands to
 * `1` when the pane's application must receive the key untouched, `0` when the pane is
 * a bare shell prompt of one of OUR sessions — the one situation where the key can only
 * mean "scroll".
 *
 * Every arm is load-bearing (each verified against a real tmux server, 2.6 … 3.8 on the rig):
 *  - the session name — key tables are server-global, so without it the binding also acted
 *    in the user's own sessions (`main`, attached from any terminal): PageUp at their
 *    prompt entered copy mode. Anything not named EXACTLY like ours keeps its keys — the
 *    same `code-<12 hex>-<slot>` shape as {@link OWNED_SESSION_RE}, spelled as three globs
 *    because 2.6 has no regex match: the hash and a digit are there; nothing but digits
 *    follows the hash; no leading zero. A looser `code-[0-9a-f]*-[0-9]*` also took the keys
 *    in a user's own `code-a-0` (verified 2.6, 3.0a, 3.4);
 *  - `alternate_on` — vim/htop/a pager draws on the alternate screen, which has no
 *    scrollback to page into. Note `seq 1 500 | less` reports
 *    `pane_current_command=bash` (tmux names the pipeline's leader), so this arm, not
 *    the command test, is what saves a piped pager;
 *  - `ssh` — its name ends in `sh` but it is not a prompt: a normal-screen program on the
 *    far side (Claude Code on a jump host) must get the key;
 *  - `#{m:*sh,#{pane_current_command}}` — a foreground command that is NOT a shell is a
 *    TUI on the NORMAL screen, which is exactly how Claude Code runs (`claude`, or
 *    `node` when installed through npm). Gating on `alternate_on` alone would steal
 *    PageUp from it. Nearly every shell name ends in `sh` (bash/zsh/fish/dash/ksh/tcsh),
 *    so the glob is the whole test; an exotic shell (`nu`, `xonsh`) simply keeps its keys.
 *
 * Only formats tmux 2.6 has: `?`, `==:` and `m:` (no `&&`/`||`, which came later).
 */
const PASS_KEYS_THROUGH = `#{?#{m:${OWNED_NAME_GLOB}[0-9]*,#{session_name}},`
    + `#{?#{m:${OWNED_NAME_GLOB}*[!0-9]*,#{session_name}},1,`
    + `#{?#{m:${OWNED_NAME_GLOB}0?*,#{session_name}},1,`
    + '#{?alternate_on,1,#{?#{==:#{pane_current_command},ssh},1,#{?#{m:*sh,#{pane_current_command}},0,1}}}'
    + '}},1}';

/** The predicate of the bindings releases up to 1.4.x made — no session guard, so it is
 * still acting in the user's own sessions on any server that has not restarted since. */
const PASS_KEYS_THROUGH_V1 = '#{?alternate_on,1,#{?#{m:*sh,#{pane_current_command}},0,1}}';

/** Every predicate a binding of OURS can carry: today's and each released one. */
const OUR_BINDING_PREDICATES = [PASS_KEYS_THROUGH, PASS_KEYS_THROUGH_V1];

/** The keys we bind in the root table. */
export type PagingKey = 'PPage' | 'NPage';

/** What `key` does once `predicate` says the key is ours to act on: PageUp enters copy mode
 * already paged up one screen (`-e`: it leaves by itself once PageDown reaches the bottom);
 * PageDown has nothing to do outside copy mode. */
function pagingActions(key: PagingKey): string[] {
    return key === 'PPage' ? [`send-keys ${key}`, 'copy-mode -eu'] : [`send-keys ${key}`];
}

/** Our binding of `key` as a `bind-key` command string (the `if-shell` else-branch). */
export function pagingBinding(key: PagingKey): string {
    return `bind-key -n ${key} if-shell -F '${PASS_KEYS_THROUGH}' ${pagingActions(key).map(action => `'${action}'`).join(' ')}`;
}

/**
 * The same binding's command as `list-keys` prints it back: each argument in double quotes,
 * the predicate verbatim. These bytes are identical on 2.6, 3.0a, 3.4, 3.5a and 3.8 (captured
 * on the rig); only the `bind-key … <key>` prefix ahead of them is padded differently.
 */
function printedPagingBinding(key: PagingKey, predicate: string): string {
    return `if-shell -F "${predicate}" ${pagingActions(key).map(action => `"${action}"`).join(' ')}`;
}

/**
 * `if-shell` test that succeeds when the USER has `key` bound in the root table: there is a
 * binding for it that is not, whole, one of ours. Unbound, or bound by an earlier attach of
 * ours (today's binding or a released one — {@link OUR_BINDING_PREDICATES}), fails the test
 * and the key is (re)bound.
 *
 * "Ours" is the COMPLETE binding, predicate and actions. Matching less overwrote the user's:
 * first any binding that began like ours, then any that reused our predicate with actions of
 * their own. So the `bind-key -T root <key>` prefix is cut off (its padding varies by
 * version) and what is left must EQUAL (`grep -Fx`) a binding we make. A prefix we never
 * print — `bind-key -r …`, the repeat flag — is not cut, so that line stays the user's.
 *
 * `list-keys -T root <key>` does not exist at 2.6, hence the first grep. It reads the key
 * from the binding's HEADER only (`bind-key [-r] -T root <key>`, anchored at the line start):
 * unanchored, another key whose command merely mentioned `-T root PPage` counted as a PageUp
 * binding of the user's, and ours was never made. The patterns are
 * fixed strings in single quotes (they contain none), with `#` doubled: tmux format-expands
 * the job before the shell sees it.
 */
export function rootKeyBound(tmux: string, key: PagingKey): string {
    const ours = OUR_BINDING_PREDICATES
        .map(predicate => `-e '${printedPagingBinding(key, predicate).replace(/#/g, '##')}'`)
        .join(' ');
    return `${tmux} list-keys -T root | grep -E '^bind-key +(-r +)?-T +root +${key} '`
        + ` | sed -E 's/^bind-key +-T +root +${key} +//' | grep -Fxqv ${ours}`;
}
