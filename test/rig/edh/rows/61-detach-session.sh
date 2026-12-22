# edh: seconds=60
# Row 61 — "Terminal: Detach Session": VS Code reports the tab as closed by the user, exactly like
# a real close, but the terminal's process lives on. Only the real close may end what runs in it
# (src/tmux/endSessions.ts).
#   a) detach, with a ticker running: 15 s later (the extension gives up ending it after 8 s)
#      session, client and ticker are as they were;
#   b) "Go to Running Terminal...": the same session is back in a tab, one client, none new;
#   c) closing that tab ends the session.
# Not "Attach to Session...": with an extension's profile as the default, VS Code (1.143) answers
# that by asking the extension for a NEW terminal, as if New Terminal had been pressed. It would
# do so for any such extension, and ours cannot tell the two apart.
connect "${EDH_PC}" || exit 1
new_terminal "${EDH_PC}"
wait_sessions_attached 1 || exit 1
read -r name _ created < <(sessions)
start_ticker "${EDH_PC}" "${name}" r61 || exit 1
client=$(client_pids "${name}")
same_session() { [[ "$(sessions | awk '{print $1, $3}')" == "${name} ${created}" ]] && ticking r61; }

palette "${EDH_PC}" 'Terminal: Detach Session' || exit 1
wait_dom_gone "${EDH_PC}" "the terminal's tab" '.terminal.xterm' || exit 1
sleep 15 # were the extension ending the session, it would be over by now
dump_remote
expect "a) detached: same session, ticker running" same_session
expect "a) and its client was left alone" '[[ "$(client_pids "${name}")" == "${client}" ]]'
capture "${EDH_PC}" a-detached

palette "${EDH_PC}" 'Go to Running Terminal' \
  && wait_dom "${EDH_PC}" "the terminal in the list" '.quick-input-list .monaco-list-row.focused[aria-label*="last output"]' || exit 1
cx "${EDH_PC}" xdotool key Return
wait_terminal "${EDH_PC}" || exit 1
wait_stable 5 40 || true
dump_remote
expect "b) back: same session, ticker running, none new" same_session
expect "b) one client, pty host 1 tmux, 0 plain" \
  '[[ $(client_count "${name}") -eq 1 && $(pty_tmux_count) -eq 1 && $(pty_plain_count) -eq 0 ]]'
type_line "${EDH_PC}" 'echo BACK-R61'
expect "b) typing reaches it" 'wait_until "typed" 20 "pane_has_line ${name} BACK-R61"'
capture "${EDH_PC}" b-back

kill_terminal "${EDH_PC}"
expect "c) closing the tab ends the session" 'wait_until "session gone" 20 "[[ \$(session_count) -eq 0 ]]"'
expect "c) no terminal left in the pty host" 'wait_until "pty gone" 20 "[[ -z \$(pty_children) ]]"'
