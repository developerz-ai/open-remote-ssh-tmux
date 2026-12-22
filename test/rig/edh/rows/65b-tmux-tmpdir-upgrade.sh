# edh: seconds=80
# Row 65b — the terminals the previous release left on the second server (row 65) are found after
# the update: the window is back on the same session, its ticker running, and closing the tab ends
# it. Linux remotes only (the probe reads /proc/net/unix).
PROFILE_TMPDIR=/home/wedh/edh-tmux
rsh "mkdir -p ${PROFILE_TMPDIR} && echo 'export TMUX_TMPDIR=${PROFILE_TMPDIR}' >> ~/.profile" || exit 1
install_vsix "${EDH_PC}" /opt/edh/released.vsix || exit 1
connect "${EDH_PC}" || exit 1
new_terminal "${EDH_PC}"
EDH_TMUX_TMPDIR=${PROFILE_TMPDIR}
wait_sessions_attached 1 || exit 1 # on the profile's server: the premise of both rows
read -r name _ created < <(sessions)
start_ticker "${EDH_PC}" "${name}" r65 || exit 1
close_window "${EDH_PC}"
wait_until "VSCodium exited" 30 '! codium_running "${EDH_PC}"' || exit 1

install_vsix "${EDH_PC}" /run/edh/ext.vsix || exit 1
connect "${EDH_PC}" 2 || exit 1
wait_sessions_attached 1 60 || true
wait_stable 8 60 || true
dump_remote
expect "the same session, one client" '[[ "$(sessions | awk "{print \$1, \$3, \$2}")" == "${name} ${created} 1" ]]'
expect "pty host: 1 tmux, 0 plain" '[[ $(pty_tmux_count) -eq 1 && $(pty_plain_count) -eq 0 ]]'
expect "ticker running, marker in scrollback" 'ticking r65 && pane_has "${name}" MARKER-r65'
expect "nobody is on the default server" '[[ -z "$(EDH_TMUX_TMPDIR="" all_clients)" ]]'
focus_terminal "${EDH_PC}"
wait_terminal "${EDH_PC}" || exit 1
kill_terminal "${EDH_PC}"
expect "closing the tab ends it" 'wait_until "no session" 20 "[[ \$(session_count) -eq 0 ]]"'
capture "${EDH_PC}" closed
