# edh: machines=2
# edh: seconds=480
# Row 64 — "while you were away" (remote.SSH.tmux.awayNotice): one notification when a program
# ended while its window was closed for 5 minutes or more (MIN_AWAY_SECONDS). The time is really
# spent: the notice compares tmux's own clock with the host's, and there is no honest way to move
# both.
#   a) the PC's link drops for 30 s, with a program ending meanwhile: nothing (nobody was away);
#   b) then the PC closes its window, the program in front ends on the host, and 5 minutes later the
#      folder is opened again: exactly one notice, "sleep finished while you were away.";
#   c) a reload right after: nothing;
#   d) the plain case, over the same 5 minutes: the laptop, on another folder, just closes its
#      window. One notice as well, about its own folder.
# b) comes after a) on purpose. A host can take minutes to notice that a connection has died, by
# when the window may have reconnected and closed for good, and the program ended. What the host
# writes down then, about the first connection, must not replace what it wrote at the close. So
# that it is always the later one here, the first connection's sshd is frozen from the drop until
# after the close: to everybody else that is a host that has not noticed yet.
OTHER=/home/wedh/edh-other
rsh "mkdir -p ${OTHER}" || exit 1
A=${EDH_PC} B=${EDH_LAPTOP}
program() { rsh "tmux display-message -p -t '=$1:' '#{pane_current_command}'"; }
# In the terminal in front on client $1, which shows session $2: a program that runs until ended.
run_program() {
  wait_prompt "$2" && type_line "$1" "sleep $3" && wait_until "sleep $3 in the foreground" 20 "[[ \$(program $2) == sleep ]]"
}
end_program() { rsh "pkill -f '^sleep $2\$'" && wait_until "$1 back at its prompt" 20 "[[ \$(program $1) == bash ]]"; }
# Close client $1's window and wait until the host has noted that for session $2; prints when.
close_and_note() {
  local marker
  close_window "$1"
  wait_until "VSCodium exited" 30 "! codium_running $1" || return 1
  wait_until "the close is marked" 60 "[[ \$(closed_marker $2) == *:* ]]" || return 1
  marker=$(closed_marker "$2")
  echo "${marker##*:}"
}
away_notices() { grep -ciE 'while you were away|has been quiet|host restarted' <<<"$1" || true; }
one_notice() { [[ $(away_notices "$1") -eq 1 && $(grep -c 'sleep finished while you were away' <<<"$1") -eq 1 ]]; }

EDH_CONNECT_WS=${OTHER}
connect "${B}" || exit 1
new_terminal "${B}"
wait_sessions_attached 1 || exit 1
theirs=$(session_names)
run_program "${B}" "${theirs}" 66666 || exit 1
close_and_note "${B}" "${theirs}" >/dev/null || exit 1
end_program "${theirs}" 66666 || exit 1

EDH_CONNECT_WS=${EDH_WS}
connect "${A}" || exit 1
new_terminal "${A}"
wait_until "the PC's terminal" 40 '[[ $(session_count) -eq 2 ]]' || exit 1
name=$(session_names | grep -vxF "${theirs}")
run_program "${A}" "${name}" 77777 || exit 1
ssh_logins() { rroot "pgrep -f '^sshd: wedh' | sort" | tr '\n' ' '; }
before=$(ssh_logins)
relogged() { local p; for p in $(ssh_logins); do [[ " ${before}" == *" ${p} "* ]] || return 0; done; return 1; }
timeout 30 docker network disconnect --force "${EDH_NET}" "${A}" || exit 1
rroot "kill -STOP ${before}"
sleep 15 # stimulus: the link is down, …
end_program "${name}" 77777 || exit 1 # … the program ends, …
sleep 15
timeout 30 docker network connect "${EDH_NET}" "${A}" || exit 1
wait_until "reconnected" 180 relogged || exit 1
sleep 5 # the look at the host has 1.5 s to answer
shown=$(notifications "${A}") || exit 1
expect "a) no notice after a short link drop" '[[ $(away_notices "${shown}") -eq 0 ]]'

focus_terminal "${A}"
run_program "${A}" "${name}" 88888 || exit 1
closed_at=$(close_and_note "${A}" "${name}") || exit 1
note "closed at ${closed_at}"
end_program "${name}" 88888 || exit 1
rroot "kill -CONT ${before}"
wait_until "the host noticed the end of the first connection" 280 '! rroot "kill -0 ${before}"' || exit 1
wait_until "5 minutes away" 330 '[[ $(($(rsh "date +%s") - closed_at)) -ge 305 ]]' || exit 1
note "before the reopen: $(rsh "date +%s; tmux list-sessions -F '#{session_name} activity=#{session_activity} closed=#{@orst_closed} running=#{@orst_running}'" | tr '\n' ' ')"

connect "${A}" 2 || exit 1
wait_dom "${A}" "a notification" .notification-toast 20 || true
capture "${A}" b-notice
wait_until "the terminal is back" 60 '[[ $(client_count "${name}") -eq 1 ]]' || true
wait_stable 5 40 || true
shown=$(notifications "${A}") || exit 1
note "b) notifications: ${shown//$'\n'/ | }"
expect "b) one notice: sleep finished while you were away" 'one_notice "${shown}"'
expect "b) the terminal is back, once" '[[ $(session_count) -eq 2 && $(client_count "${name}") -eq 1 ]]'

reload_window "${A}"
wait_wired "${A}" 3 || exit 1
wait_stable 5 40 || true
sleep 5
shown=$(notifications "${A}") || exit 1
expect "c) no notice after a reload" '[[ $(away_notices "${shown}") -eq 0 ]]'
capture "${A}" c-after-reload

EDH_CONNECT_WS=${OTHER}
connect "${B}" 2 || exit 1
wait_dom "${B}" "a notification" .notification-toast 20 || true
capture "${B}" d-plain-notice
wait_stable 5 40 || true
shown=$(notifications "${B}") || exit 1
note "d) notifications: ${shown//$'\n'/ | }"
expect "d) the plain case: one notice" 'one_notice "${shown}"'
