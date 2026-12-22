# edh: seconds=130
# Row 66 — an sshd that allows few sessions per connection (MaxSessions 2, then 1): the extension
# has to make do with that many commands at a time. For each: the connect works, two terminals are
# back after closing and reopening the window (same sessions, one client each), and a New Terminal
# is a persistent one.
max_sessions() {
  rroot "echo 'MaxSessions $1' > /etc/ssh/sshd_config.d/00-edh.conf && pkill -HUP -o -x sshd" || return 1
  wait_until "sshd with MaxSessions $1" 20 "rroot 'sshd -T | grep -qx \"maxsessions $1\"' && cx ${EDH_PC} ssh-keyscan -T 2 ${EDH_HOST}"
}
wired=0
before=''
for limit in 2 1; do
  max_sessions "${limit}" || exit 1
  wired=$((wired + 1))
  connect "${EDH_PC}" "${wired}" || exit 1
  if [[ -z "${before}" ]]; then
    new_terminal "${EDH_PC}"
    wait_sessions_attached 1 || exit 1
    new_terminal "${EDH_PC}"
    wait_sessions_attached 2 || exit 1
    before=$(sessions | awk '{print $1, $3}' | sort)
    close_window "${EDH_PC}"
    wait_until "VSCodium exited" 30 '! codium_running "${EDH_PC}"' || exit 1
    wired=$((wired + 1))
    connect "${EDH_PC}" "${wired}" || exit 1
  fi
  wait_sessions_attached 2 60 || true
  wait_stable 8 60 || true
  dump_remote
  expect "MaxSessions ${limit}: both terminals back, one client each" \
    '[[ "$(sessions | awk "{print \$1, \$3}" | sort)" == "${before}" && $(sessions | awk "\$2 != 1" | grep -c .) -eq 0 ]]'
  expect "MaxSessions ${limit}: pty host 2 tmux, 0 plain" '[[ $(pty_tmux_count) -eq 2 && $(pty_plain_count) -eq 0 ]]'
  new_terminal "${EDH_PC}"
  wait_sessions_attached 3 60 || true
  wait_terminal "${EDH_PC}" || true
  expect "MaxSessions ${limit}: a new terminal is persistent" '[[ $(session_count) -eq 3 && $(pty_tmux_count) -eq 3 && $(pty_plain_count) -eq 0 ]]'
  kill_terminal "${EDH_PC}"
  expect "MaxSessions ${limit}: closing it ends its session" 'wait_until "two left" 30 "[[ \$(session_count) -eq 2 ]]"'
  capture "${EDH_PC}" "max-sessions-${limit}"
  close_window "${EDH_PC}"
  wait_until "VSCodium exited" 30 '! codium_running "${EDH_PC}"' || exit 1
done
expect "both sessions still there at the end" '[[ "$(sessions | awk "{print \$1, \$3}" | sort)" == "${before}" ]]'
