# edh: seconds=110
# Row 63 — "Remote-SSH: Go to Running Terminal...". Terminals run in two folders: one in ws, two in
# edh-other, where the second runs `tail`. Picked by its program,
#   a) from a window on ws: edh-other opens in a second window with both its terminals, `tail` in
#      front with the focus (what is typed lands in it), and the ws window keeps its own;
#   b) with both windows open and `tail` in the background of the edh-other one: picked in the ws
#      window, it is that window that gets the focus, with `tail` in front;
#   c) from a window with no folder: edh-other opens in that window, `tail` in front again.
# Nowhere a new session or a second client.
OTHER=/home/wedh/edh-other
rsh "mkdir -p ${OTHER}" || exit 1
connect "${EDH_PC}" || exit 1
new_terminal "${EDH_PC}"
wait_sessions_attached 1 || exit 1
in_ws=$(session_names)
close_window "${EDH_PC}"
wait_until "VSCodium exited" 30 '! codium_running "${EDH_PC}"' || exit 1

EDH_CONNECT_WS=${OTHER}
connect "${EDH_PC}" 2 || exit 1
new_terminal "${EDH_PC}"
wait_until "a terminal in the other folder" 40 '[[ $(session_count) -eq 2 ]]' || exit 1
first=$(session_names | grep -vxF "${in_ws}")
wait_prompt "${first}" || exit 1
new_terminal "${EDH_PC}"
wait_until "a second one" 40 '[[ $(session_count) -eq 3 ]]' || exit 1
tailing=$(session_names | grep -vxF -e "${in_ws}" -e "${first}")
wait_prompt "${tailing}" || exit 1
type_line "${EDH_PC}" 'tail -f /dev/null'
wait_until "tail running" 20 'rsh "pgrep -u wedh -x tail"' || exit 1
# The other one was opened last in front; leave the first in front, so that VS Code's own restore
# does not bring the right one up by itself.
palette "${EDH_PC}" 'Terminal: Focus Previous Terminal' || exit 1
all_before=$(sessions | awk '{print $1, $3}' | sort)
close_window "${EDH_PC}"
wait_until "VSCodium exited" 30 '! codium_running "${EDH_PC}"' || exit 1

# Pick `tail` in the list: its row must be the selected one before Enter.
go_to_tail() {
  palette "${EDH_PC}" 'Go to Running Terminal' && wait_input "${EDH_PC}" \
    && wait_dom "${EDH_PC}" "the list of terminals" '.quick-input-list .monaco-list-row[aria-label^="tail"]' || return 1
  capture "${EDH_PC}" "$1-list"
  type_text "${EDH_PC}" tail \
    && wait_dom "${EDH_PC}" "tail selected" '.quick-input-list .monaco-list-row.focused[aria-label^="tail"]' || return 1
  cx "${EDH_PC}" xdotool key Return
}
# One client on each session, and none of the sessions new.
each_once() {
  [[ "$(sessions | awk '{print $1, $3}' | sort)" == "${all_before}" ]] \
    && [[ $(client_count "${first}") -eq 1 && $(client_count "${tailing}") -eq 1 ]]
}

EDH_CONNECT_WS=${EDH_WS}
connect "${EDH_PC}" 3 || exit 1
wait_until "ws has its terminal back" 40 '[[ $(client_count "${in_ws}") -eq 1 ]]' || exit 1
wait_stable 5 40 || true
first_window=$(window_id "${EDH_PC}")
go_to_tail a || exit 1
expect "a) the folder opens in a second window" 'wait_until "two windows" 60 "[[ \$(window_count ${EDH_PC}) -eq 2 ]]"'
wait_wired "${EDH_PC}" 4 || exit 1
wait_stable 8 60 || true
window_titles "${EDH_PC}" >&2
dump_remote
expect "a) its window shows the folder" '[[ $(window_titles "${EDH_PC}") == *edh-other* ]]'
expect "a) no new session, one client on each" '[[ $(client_count "${in_ws}") -eq 1 ]] && each_once'
type_line "${EDH_PC}" FRONT-R63A
expect "a) the picked terminal is in front with the focus" 'wait_until "typed" 20 "pane_has ${tailing} FRONT-R63A"'
capture "${EDH_PC}" a-in-front

# The edh-other window shows its other terminal now, and the user is back in the ws window.
second_window=$(window_id "${EDH_PC}")
[[ "${second_window}" != "${first_window}" ]] || { note "cannot tell the two windows apart"; exit 1; }
palette "${EDH_PC}" 'Terminal: Focus Previous Terminal' && wait_terminal "${EDH_PC}" || exit 1
type_line "${EDH_PC}" 'echo OTHER-R63B'
wait_until "the other terminal in front" 20 "pane_has_line ${first} OTHER-R63B" || exit 1
(window_id() { echo "${first_window}"; }; go_to_tail b) || exit 1
expect "b) the window that has it comes to the front" \
  'wait_until "that window has the focus" 30 "[[ \$(cx ${EDH_PC} xdotool getwindowfocus) == ${second_window} ]]"'
# Typed to whichever window and terminal have the focus, as a user would, until it has arrived.
expect "b) with the picked terminal in front" \
  'wait_until "typed" 20 "cx ${EDH_PC} xdotool type --delay 15 -- FRONT-R63B; sleep 1; pane_has ${tailing} FRONT-R63B"'
dump_remote
expect "b) still two windows, no new session, one client on each" \
  '[[ $(window_count "${EDH_PC}") -eq 2 && $(client_count "${in_ws}") -eq 1 ]] && each_once'
capture "${EDH_PC}" b-in-front

timeout 20 docker exec "${EDH_PC}" pkill -TERM -o -f '[/]opt/vscodium/codium' || true
wait_until "VSCodium exited" 30 '! codium_running "${EDH_PC}"' || exit 1
codium_launch "${EDH_PC}" --remote "ssh-remote+${EDH_CONNECT_HOST}"
wait_connected "${EDH_PC}" || exit 1
expect "c) starts from one window, without a folder" '[[ $(window_count "${EDH_PC}") -eq 1 && $(window_titles "${EDH_PC}") != *edh-other* ]]'
# With the panel left open, VS Code starts a plain shell in such a window by itself, and a window
# with a terminal is not replaced (canReuseWindow in goToRunningTerminalCommand.ts).
wait_stable 3 20 || true
if [[ $(pty_plain_count) -gt 0 ]]; then
  focus_terminal "${EDH_PC}" && wait_terminal "${EDH_PC}" && kill_terminal "${EDH_PC}"
  wait_until "the plain shell gone" 20 '[[ $(pty_plain_count) -eq 0 ]]' || exit 1
fi
go_to_tail c || exit 1
wait_until "the folder's window" 90 '[[ $(window_titles "${EDH_PC}") == *edh-other* ]]' || true
wait_wired "${EDH_PC}" 5 || exit 1
wait_stable 8 60 || true
window_titles "${EDH_PC}" >&2
dump_remote
expect "c) the folder opened in that window" '[[ $(window_count "${EDH_PC}") -eq 1 && $(window_titles "${EDH_PC}") == *edh-other* ]]'
expect "c) no new session, one client on each of the folder's" each_once
type_line "${EDH_PC}" FRONT-R63C
expect "c) the picked terminal is in front with the focus" 'wait_until "typed" 20 "pane_has ${tailing} FRONT-R63C"'
capture "${EDH_PC}" c-in-front
