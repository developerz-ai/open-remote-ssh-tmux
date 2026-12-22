# edh: seconds=130
# Row 62 — updating the extension under running terminals: the previous release (run.sh
# RELEASED_VERSION) opens two terminals with a ticker each and closes its window; the version under
# test opens the folder and has both back; then the previous release again. Each time the same two
# sessions (creation times), tickers, scrollback, one client each, no third.
# UPGRADE_HOST (row 62b): the ssh config alias to connect through.
EDH_CONNECT_HOST=${UPGRADE_HOST:-${EDH_HOST}}
install_vsix "${EDH_PC}" /opt/edh/released.vsix || exit 1
connect "${EDH_PC}" || exit 1
new_terminal "${EDH_PC}"
wait_sessions_attached 1 || exit 1
one=$(session_names)
start_ticker "${EDH_PC}" "${one}" r62one || exit 1
new_terminal "${EDH_PC}"
wait_sessions_attached 2 || exit 1
two=$(session_names | grep -vxF "${one}")
start_ticker "${EDH_PC}" "${two}" r62two || exit 1
names_before=$(session_names | sort)
created_before=$(sessions | awk '{print $3}' | sort)

# Which session a marker is in, whatever it is called by now.
session_with() { local s; for s in $(session_names); do if pane_has "${s}" "$1"; then echo "${s}"; fi; done; }
# Close the window, install $1, open the folder again ($2: the wirings logged by then) and check.
change_to() {
  local vsix=$1 wired=$2 what=$3
  close_window "${EDH_PC}"
  wait_until "VSCodium exited" 30 '! codium_running "${EDH_PC}"' || exit 1
  install_vsix "${EDH_PC}" "${vsix}" || exit 1
  connect "${EDH_PC}" "${wired}" || exit 1
  wait_sessions_attached 2 60 || true
  wait_stable 8 90 || true
  dump_remote
  expect "${what}: the same two sessions (creation times), no third" '[[ "$(sessions | awk "{print \$3}" | sort)" == "${created_before}" ]]'
  expect "${what}: one client on each" '[[ $(sessions | awk "\$2 != 1" | grep -c .) -eq 0 ]]'
  expect "${what}: pty host 2 tmux, 0 plain" '[[ $(pty_tmux_count) -eq 2 && $(pty_plain_count) -eq 0 ]]'
  expect "${what}: both tickers running" 'ticking r62one && ticking r62two'
  expect "${what}: each with its own scrollback" \
    '[[ $(session_with MARKER-r62one | grep -c .) -eq 1 && $(session_with MARKER-r62two | grep -c .) -eq 1 && "$(session_with MARKER-r62one)" != "$(session_with MARKER-r62two)" ]]'
  capture "${EDH_PC}" "${what%% *}"
}
change_to /run/edh/ext.vsix 2 "updated"
names_updated=$(session_names | sort)
note "names before: ${names_before//$'\n'/ }; after the update: ${names_updated//$'\n'/ }"
[[ -n "${UPGRADE_HOST:-}" ]] || expect "updated: same names" '[[ "${names_updated}" == "${names_before}" ]]'
[[ -n "${UPGRADE_HOST:-}" ]] || change_to /opt/edh/released.vsix 3 "back"
