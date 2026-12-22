# edh: alone=yes
# edh: seconds=100
# Row 24b — row 24 without the reload: tmux hangs (its server SIGSTOPped), New Terminal gives up
# waiting and opens a plain shell, tmux resumes. What the window had asked tmux for by then is still
# in its socket and is carried out now, so a session can appear that no terminal is coming for.
#   a) New Terminal while hung: a plain shell, as in row 24;
#   b) within a minute of the SIGCONT the original session is the only one left, untouched (same
#      creation time and client), and it stays that way;
#   c) New Terminal is persistent again.
readonly budget=13
connect "${EDH_PC}" || exit 1
new_terminal "${EDH_PC}"
wait_sessions_attached 1 || exit 1
name=$(session_names)
original=$(sessions)
client=$(client_pids "${name}")
server=$(rsh "tmux ls -F '#{pid}' | head -1")
note "tmux server pid ${server}"
rsh "kill -STOP ${server}"
trap 'rsh "kill -CONT ${server}" || true' EXIT

t0=$SECONDS
new_terminal "${EDH_PC}"
expect "a) plain shell while hung" 'wait_until "plain shell in the pty host" 60 "[[ \$(pty_plain_count) -ge 1 ]]"'
note "a) plain shell after $((SECONDS - t0))s"
expect "a) within ${budget}s" '[[ $((SECONDS - t0)) -le ${budget} ]]'

rsh "kill -CONT ${server}"
trap - EXIT
t1=$SECONDS
sleep 2 # stimulus: whatever was waiting in the socket is carried out
note "2 s after tmux resumed:"
dump_remote
expect "b) only the original session within a minute" 'wait_until "no other session" 58 "[[ \$(session_names) == \"${name}\" ]]"'
note "b) $((SECONDS - t1))s after tmux resumed"
sleep 15 # a session created or adopted late would show up
dump_remote
expect "b) and 15 s later: same session, same client" \
  '[[ "$(sessions)" == "${original}" && "$(client_pids "${name}")" == "${client}" ]]'
capture "${EDH_PC}" b-resumed

new_terminal "${EDH_PC}"
expect "c) New Terminal is persistent again" 'wait_until "a second persistent terminal" 40 "[[ \$(pty_tmux_count) -eq 2 ]]"'
expect "c) and the original keeps its client" '[[ "$(client_pids "${name}")" == "${client}" ]]'
