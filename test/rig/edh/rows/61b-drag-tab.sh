# edh: seconds=80
# Row 61b — a terminal tab dragged into another window (on another folder of the same host). VS
# Code detaches it in the first window, where the extension hears of no close, and is meant to
# attach it in the second; with an extension's profile as the default it opens a NEW terminal there
# instead (see row 61). So the terminal has no tab at first, and what counts is:
#   a) nothing ends it: 15 s later session, client and ticker are as they were;
#   b) "Go to Running Terminal..." in the first window brings it back: same session, one client,
#      ticker running;
#   c) closing that tab ends the session, and leaves the second window's terminals alone.
connect "${EDH_PC}" || exit 1
new_terminal "${EDH_PC}"
wait_sessions_attached 1 || exit 1
read -r name _ created < <(sessions)
start_ticker "${EDH_PC}" "${name}" r61 || exit 1
client=$(client_pids "${name}")
from=$(window_id "${EDH_PC}")

rsh 'mkdir -p /home/wedh/edh-other' || exit 1
EDH_CONNECT_WS=/home/wedh/edh-other
codium_open "${EDH_PC}"
wait_until "a second window" 60 '[[ $(window_count "${EDH_PC}") -eq 2 ]]' || exit 1
wait_wired "${EDH_PC}" 2 || exit 1
new_terminal "${EDH_PC}"
wait_sessions_attached 2 || exit 1
to=$(window_id "${EDH_PC}")
[[ "${to}" != "${from}" ]] || { note "cannot tell the two windows apart"; exit 1; }

# Side by side. In windows of this size the first one's only tab ("ws") is at 303,696 in the
# panel's title bar, and 1348,823 is inside the second one's terminal.
cx "${EDH_PC}" sh -c "xdotool windowmove ${from} 0 0 windowsize ${from} 800 1000 windowmove ${to} 800 0 windowsize ${to} 800 1000"
has_tab() { dom_text "${EDH_PC}" .single-terminal-tab | grep -qx ws; }
# Read together with the windows' titles: the first window has answered, and without that tab.
no_tab() {
  local seen
  seen=$(dom_text "${EDH_PC}" '.single-terminal-tab, .command-center .search-label') || return 1
  grep -q '^ws \[SSH: ' <<<"${seen}" && ! grep -qx ws <<<"${seen}"
}
wait_until "the tab to drag" 30 has_tab || exit 1
sleep 2 # the layout follows the new size
capture "${EDH_PC}" a-before
cx "${EDH_PC}" sh -c 'xdotool mousemove 303 696; sleep 0.5; xdotool mousedown 1; sleep 0.3
  for step in "310 700" "330 710" "500 720" "700 740" "900 770" "1100 800" "1300 820" "1345 822" "1348 823"; do xdotool mousemove $step; sleep 0.2; done
  sleep 0.5; xdotool mouseup 1'
wait_until "the first window's tab gone" 30 no_tab || { capture "${EDH_PC}" a-not-dragged; exit 1; }
sleep 15 # were the extension ending the session, it would be over by now
dump_remote
capture "${EDH_PC}" a-dragged
others=$(sessions | awk '{print $1, $3}' | grep -v "^${name} ")
kept() { [[ "$(sessions | awk '{print $1, $3}' | grep "^${name} ")" == "${name} ${created}" ]] && ticking r61; }
expect "a) dragged: the session is alive, ticker running" kept
expect "a) and its client was left alone" '[[ "$(client_pids "${name}")" == "${client}" ]]'

window_id() { echo "${from}"; } # every key from here on is for the first window
palette "${EDH_PC}" 'Go to Running Terminal' \
  && wait_dom "${EDH_PC}" "the terminal in the list" '.quick-input-list .monaco-list-row.focused[aria-label*="/home/wedh/ws"]' || exit 1
capture "${EDH_PC}" b-list
cx "${EDH_PC}" xdotool key Return
expect "b) picked: it has a tab in the first window again" 'wait_until "its tab" 30 has_tab'
wait_stable 5 40 || true
dump_remote
expect "b) same session, one client, ticker running" 'kept && [[ $(client_count "${name}") -eq 1 ]]'
# After a drag VS Code puts the keyboard focus on the tab's label whenever a terminal opens in that
# window, its own New Terminal included. So this goes to the terminal first, as a click would.
focus_terminal "${EDH_PC}"
type_line "${EDH_PC}" 'echo BACK-R61B'
expect "b) typing reaches it" 'wait_until "typed" 20 "pane_has_line ${name} BACK-R61B"'
capture "${EDH_PC}" b-back

kill_terminal "${EDH_PC}"
expect "c) closing the tab ends the session, and only it" \
  'wait_until "session gone" 20 "[[ \"\$(sessions | awk \"{print \\\$1, \\\$3}\")\" == \"${others}\" ]]"'
