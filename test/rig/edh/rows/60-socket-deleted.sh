# Field bug (2026-12-18, five remotes restored after the PC was closed) — the tmux server's
# socket directory was deleted while the server ran on. Its sessions stayed alive but nothing
# could reach them: the reopened window pruned its terminals as dead and started a SECOND
# server, so the user's running Claude Code looked killed. The connect's probe now restores
# the socket (SIGUSR1), and the window re-attaches to the very same session and server.
connect "${EDH_PC}" || exit 1
new_terminal "${EDH_PC}"
wait_sessions_attached 1 || exit 1
read -r name _ created < <(sessions)
wait_prompt "${name}" || exit 1
type_line "${EDH_PC}" 'sleep 9999 & echo $! > /tmp/edh-r60.pid; echo MARKER-R60'
wait_until "sleep pid recorded" 20 'rsh "test -s /tmp/edh-r60.pid"' || exit 1
pid=$(rsh 'cat /tmp/edh-r60.pid')
server=$(rsh "pgrep -U \$(id -u) -x 'tmux: server'")

close_window "${EDH_PC}"
wait_until "VSCodium exited" 30 '! codium_running "${EDH_PC}"' || exit 1
rsh 'rm -rf "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"'
expect "the session is unreachable once its socket is gone" '[[ $(session_count) -eq 0 ]]'

connect "${EDH_PC}" 2 || exit 1
wait_sessions_attached 1 60 || exit 1
wait_stable 5 60 || exit 1
dump_remote
expect "the connect restored the socket" '[[ $(log_count "${EDH_PC}" "restored the tmux server socket") -ge 1 ]]'
expect "same session after reopen" '[[ "$(sessions | awk "{print \$1, \$3}")" == "${name} ${created}" ]]'
expect "same tmux server, and only one" '[[ "$(rsh "pgrep -U \$(id -u) -x \"tmux: server\"")" == "${server}" ]]'
expect "sleep ${pid} still alive" 'rsh "kill -0 ${pid}"'
expect "marker in scrollback" 'pane_has "${name}" MARKER-R60'
expect "nothing pruned" '[[ $(log_count "${EDH_PC}" "[1-9][0-9]* pruned") -eq 0 ]]'
expect "pty host: 1 tmux, 0 plain" '[[ $(pty_tmux_count) -eq 1 && $(pty_plain_count) -eq 0 ]]'
capture "${EDH_PC}" after-reopen
