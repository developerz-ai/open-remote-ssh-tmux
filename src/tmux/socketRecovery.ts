// Reaching a tmux server whose socket file is gone. A script, not a command of its own: it opens
// the capability probe and, as {@link REACH_SERVER}, every command that lists sessions or can start a server, so it costs no
// round trip, and as good as nothing (`id` and one `test`) while the socket is there.

/** Printed by {@link RESTORE_SOCKET} when it restored a socket. */
export const SOCKET_RECOVERED_MARKER = 'orst-socket-recovered';

/**
 * Restore the socket of a tmux server that lost it, before anything else asks tmux.
 * A server whose socket file (or its whole `tmux-<uid>` directory) was deleted keeps every
 * session alive but unreachable: `tmux ls` then says "no server", the reconcile prunes the
 * window's sessions as dead and the next terminal starts a SECOND server — the user's live
 * terminals orphaned, which reads exactly like "it killed them" (seen on a real host).
 * tmux's documented recovery is SIGUSR1: the server recreates its socket.
 *
 * Only when the default socket is missing, and only to the ONE `tmux: server` that
 *  - runs as this user, in this mount namespace. A container on the host's network shows its
 *    sockets in the host's `/proc/net/unix` under paths of its OWN `/tmp`; without the
 *    namespace check a dev container's server was signalled on every connect, and each connect
 *    waited two seconds for a socket that appears elsewhere (reproduced);
 *  - listens on exactly the missing path: an unlinked socket keeps its path and inode in
 *    `/proc/net/unix`, matched against the server's own fds. The whole path is compared, every
 *    space kept, with repeated slashes collapsed (tmux 3.0a binds `/tmp//tmux-<uid>/default`),
 *    and read through `ENVIRON` because `-v` would decode backslash escapes.
 * Never a server of another `-L`/`-S` socket, and nothing at all when two servers claim the
 * path (each was started after an earlier deletion; which one the user wants is not ours to
 * guess). The socket is re-checked just before the signal, so a server another window started in
 * between is not displaced (what is left is a window of microseconds, not a round-trip).
 *
 * The directory is created (0700) only when missing and never chmod-ed; a concurrent probe that
 * loses that race still re-checks and waits. It must be OURS (`-O`): in `/tmp` anyone can
 * create `tmux-<uid>`, and a server that puts its socket there hands it to them. tmux itself
 * refuses such a directory anyway. Prints a marker only once the socket is back. Linux only by
 * design (`/proc`); elsewhere it finds no server and does nothing. */
export const RESTORE_SOCKET = 'd="${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"; s="$d/default"; [ -S "$s" ] || { p=; r=; n=0; '
    + 'm=$(readlink /proc/self/ns/mnt 2>/dev/null); '
    + `for i in $(S="$s" awk 'BEGIN { s = ENVIRON["S"]; gsub("/+", "/", s) } `
    + `NF >= 8 && $4 == "00010000" { p = $0; sub("^[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ ", "", p); gsub("/+", "/", p); if (p == s) print $7 }' /proc/net/unix 2>/dev/null); do `
    + 'for q in $(pgrep -U "$(id -u)" -x "tmux: server" 2>/dev/null); do '
    + '[ "$(readlink "/proc/$q/ns/mnt" 2>/dev/null)" = "$m" ] && ls -l "/proc/$q/fd" 2>/dev/null | grep -q "socket:\\[$i\\]" && p=$q && n=$((n+1)); done; done; '
    + '[ "$n" = 1 ] && { [ -d "$d" ] || mkdir -m 700 "$d" || [ -d "$d" ]; } && [ -O "$d" ] && { [ -S "$s" ] || { kill -USR1 "$p" && r=1; }; } && k=0 '
    + '&& until [ -S "$s" ] || [ $k -ge 20 ]; do sleep 0.1; k=$((k+1)); done; '
    + `[ "$r" = 1 ] && [ -S "$s" ] && echo ${SOCKET_RECOVERED_MARKER}; }`;

/**
 * {@link RESTORE_SOCKET} for a command that needs the server: when the one server it asked has not
 * brought its socket back in time (it is suspended, or the host is too busy), nothing after this
 * runs and the exit status is missing, i.e. "could not ask". Going on would list no sessions, or
 * start a second server, which the first then cuts off when it does get to its socket.
 */
export const REACH_SERVER = `${RESTORE_SOCKET}; [ "$r" != 1 ] || [ -S "$s" ] || exit 1`;
