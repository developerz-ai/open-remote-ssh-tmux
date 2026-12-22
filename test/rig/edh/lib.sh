#!/usr/bin/env bash
# Shared helpers for the EDH row scripts (sourced by run.sh, which exports):
#   EDH_REMOTE   remote container (sshd + tmux + pre-installed REH, user `wedh`)
#   EDH_PC       client container "PC"      (VSCodium + Xvfb + xdotool)
#   EDH_LAPTOP   client container "laptop"  (only started for the two-machine rows)
#   EDH_ROW_DIR  this row's artifact directory (screenshots, logs, transcript)
#
# Rules every helper keeps: each docker call is wrapped in `timeout`, nothing attaches
# interactively, and assertions read the REMOTE side (tmux state, the ptyHost's children,
# files) — never pixels. Waits poll real state, the workbench's own included (`wait_dom`: a
# dialog is up, an input has the focus); a fixed sleep is only ever part of the stimulus (a
# link that is down for 30 s) or a look at something that must NOT happen.

EDH_HOST=edh-remote
EDH_WS=/home/wedh/ws
EDH_UDD=/home/pc/data
EDH_EXT=/home/pc/ext
# VSCodium 1.14x writes its logs under XDG state, not under --user-data-dir.
EDH_LOGS=/home/pc/.local/state/VSCodium
EDH_DISPLAY=:99
# Where `dom` asks VSCodium about its windows (loopback inside the client container). A row that
# wants VSCodium started without it (32, the listener audit) empties this.
EDH_DEVTOOLS_PORT=9222
# What codium_open/connect open: ssh-remote+<EDH_CONNECT_HOST><EDH_CONNECT_WS>. A row that
# connects elsewhere (another ssh config alias, a hostile folder name) overrides these.
EDH_CONNECT_HOST=${EDH_HOST}
EDH_CONNECT_WS=${EDH_WS}

ROW_FAILURES=0

note() { printf '%s  %s\n' "$(date +%H:%M:%S)" "$*" >&2; }

# --- remote side -----------------------------------------------------------------------

# Run a bash snippet on the remote as the workspace user (the tmux server's owner). With
# EDH_TMUX_TMPDIR set, `tmux` in it, and so in every helper below, is that directory's server
# (rows 65, 65b); without it the default one.
EDH_TMUX_TMPDIR=''
rsh() { timeout 30 docker exec -u wedh ${EDH_TMUX_TMPDIR:+-e "TMUX_TMPDIR=${EDH_TMUX_TMPDIR}"} "${EDH_REMOTE}" bash -c "$1"; }
# rsh with this shell's stdin passed through (to write a file on the remote).
rsh_in() { timeout 30 docker exec -i -u wedh "${EDH_REMOTE}" bash -c "$1"; }
# Same, as root (signals to sshd, process listing across users).
rroot() { timeout 30 docker exec "${EDH_REMOTE}" bash -c "$1"; }

# `name attached created` for every code-* session (empty when no server runs).
sessions() {
  rsh "tmux ls -F '#{session_name} #{session_attached} #{session_created}' 2>/dev/null | grep '^code-' || true"
}
session_count() { sessions | grep -c . || true; }
session_names() { sessions | awk '{print $1}'; }
# Client pids on one exact session.
client_pids() { rsh "tmux list-clients -t '=$1' -F '#{client_pid}' 2>/dev/null || true"; }
client_count() { client_pids "$1" | grep -c . || true; }
# A session's close marker (`<client id>:<epoch>` once its window's connection dropped).
closed_marker() { rsh "tmux display-message -p -t '=$1:' '#{@orst_closed}' 2>/dev/null || true"; }
# Total tmux clients attached to code-* sessions.
all_clients() {
  rsh "tmux list-clients -F '#{session_name} #{client_pid}' 2>/dev/null | grep '^code-' || true"
}

# What the remote VS Code pty host has spawned AS TERMINALS = what the tabs are running: one
# line per terminal, `tmux: client` for ours (tmux >= 3 renames its client), the login shell
# for a plain one. Only children holding a pty count — the pty host also runs short-lived
# helpers (`sh -c …` for shell/env detection) that are not terminals. The `[-]` keeps pgrep
# from matching the bash running this very snippet.
pty_children() {
  rsh 'for p in $(pgrep -u wedh -f -- "[-]-type=ptyHost"); do ps -o tty=,comm= --ppid "$p"; done' \
    | awk '$1 != "?" { $1 = ""; sub(/^ /, ""); print }'
}
# tmux >= 3.x renames its client process to "tmux: client".
pty_tmux_count() { pty_children | grep -c '^tmux' || true; }
pty_plain_count() { pty_children | grep -vc '^tmux' || true; }

# Wipe the remote between rows: every process of the workspace user (vscode-server, pty
# host, tmux server, its sshd sessions) and every per-row file.
# Also undone: the remote extensions a row installed, a user ~/.tmux.conf or ~/.profile, other
# folders, sshd settings, and the password user's processes and workspace state.
reset_remote() {
  rroot 'pkill -CONT -u wedh,wpw; pkill -KILL -u wedh,wpw
    for i in $(seq 100); do pgrep -u wedh,wpw >/dev/null || break; sleep 0.1; done
    if pgrep -u wedh,wpw -l; then echo "still running after SIGKILL" >&2; exit 1; fi
    rm -rf /home/wedh/ws/.vscode /home/wpw/ws/.vscode /home/wedh/.vscodium-server/extensions \
      /home/wedh/.tmux.conf /home/wedh/ws/edh-* /home/wedh/edh-* /home/wedh/hostile-* /tmp/edh-* /tmp/tmux-*
    install -o wedh -g wedh -m 0644 /etc/skel/.profile /home/wedh/.profile
    if [ -e /etc/ssh/sshd_config.d/00-edh.conf ]; then rm /etc/ssh/sshd_config.d/00-edh.conf; pkill -HUP -o -x sshd; fi'
}

# The remote container for a variant (`base`, or a target of remote-variants.Dockerfile).
remote_image() {
  if [[ $1 == base ]]; then
    echo "orst-edh-remote:${EDH_TMUX_VERSION}"
  else
    echo "orst-edh-remote-$1:${EDH_TMUX_VERSION}"
  fi
}

# (Re)start the remote container as variant $1 under the same name and network alias, unless
# it already runs that variant. Variants share the base image's host keys, so the clients'
# pinned known_hosts entry stays valid.
ensure_remote() {
  local variant=$1 current
  current=$(timeout 10 docker inspect -f '{{index .Config.Labels "orst-edh-variant"}}|{{.State.Running}}' \
    "${EDH_REMOTE}" 2>/dev/null || true)
  [[ "${current}" == "${variant}|true" ]] && return 0
  note "remote: starting variant ${variant}"
  timeout 60 docker rm -f "${EDH_REMOTE}" >/dev/null 2>&1 || true
  timeout 60 docker run -d --init --name "${EDH_REMOTE}" --network "${EDH_NET}" --network-alias "${EDH_HOST}" --network-alias edh-upgrade \
    --label "orst-edh-run=${EDH_RUN}" --memory 2g --label orst-edh-variant="${variant}" -e RIG_AUTHORIZED_KEY="$(cat "${EDH_KEY}.pub")" \
    "$(remote_image "${variant}")" >/dev/null || return 1
  wait_until "remote sshd up" 30 "timeout 10 docker exec ${EDH_REMOTE} pgrep -x sshd"
}

# --- client side -----------------------------------------------------------------------

# (Re)start client container $1 ("machine"): fresh container on the run's network with
# the run's key and .vsix mounted (run.sh exports EDH_NET, EDH_KEY, EDH_VSIX). A row that
# `docker kill`s a machine leaves it to the next row's ensure_client to bring back.
# "pc" / "laptop" from a container name like orst-edh-pc-1234.
machine() {
  local m=${1#orst-edh-}
  echo "${m%%-*}"
}

start_client() {
  local c=$1
  timeout 30 docker rm -f "${c}" >/dev/null 2>&1 || true
  timeout 60 docker run -d --init --name "${c}" --hostname "$(machine "${c}")" --network "${EDH_NET}" \
    --label "orst-edh-run=${EDH_RUN}" --memory 4g --shm-size 1g -e EDH_REMOTE_HOST="${EDH_HOST}" \
    -v "${EDH_KEY}:/run/edh/id_ed25519:ro" -v "${EDH_VSIX}:/run/edh/ext.vsix:ro" \
    orst-edh-client >/dev/null || return 1
  # An entrypoint that failed (a broken .vsix, say) ends the container: no use waiting on.
  wait_until "client ${c} ready" 120 "client_ready ${c} || ! container_running ${c}"
  client_ready "${c}" || {
    timeout 30 docker logs "${c}" 2>&1 | tail -20 >&2
    return 1
  }
}
client_ready() { timeout 10 docker exec "$1" test -e /tmp/edh-client-ready 2>/dev/null; }
container_running() { [[ "$(timeout 10 docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" == true ]]; }

ensure_client() { container_running "$1" || start_client "$1"; }

# Run a command in a client container as the machine user, on its private display.
cx() {
  local c=$1
  shift
  timeout 30 docker exec -u pc -e DISPLAY="${EDH_DISPLAY}" "${c}" "$@"
}

# Kill VSCodium and start from an empty user-data dir seeded with the driver's settings and
# keybindings (extensions stay installed in their own dir, at the version under test).
# ~/.ssh/config and known_hosts go back to what the entrypoint wrote (rows 50-52 edit them).
reset_client() {
  local c=$1
  timeout 20 docker exec "${c}" sh -c "pkill -KILL -f '[/]opt/vscodium/'; for i in \$(seq 100); do pgrep -f '[/]opt/vscodium/' >/dev/null || break; sleep 0.1; done; rm -rf ${EDH_UDD} ${EDH_LOGS}; install -d -o pc -g pc ${EDH_UDD} ${EDH_UDD}/User && install -o pc -g pc -m 0644 /etc/edh-client/settings.json /etc/edh-client/keybindings.json ${EDH_UDD}/User/ && install -o pc -g pc -m 0600 /etc/edh-client/ssh/config /etc/edh-client/ssh/known_hosts /home/pc/.ssh/" >/dev/null || return 1
  if cx "${c}" test -e "${EDH_OTHER_VERSION}"; then
    cx "${c}" rm -rf "${EDH_EXT}" && install_vsix "${c}" /run/edh/ext.vsix && cx "${c}" rm "${EDH_OTHER_VERSION}"
  fi
}

# Install extension $2, a .vsix in client $1, over the version that is there (VSCodium closed).
# The next row gets the version under test again (reset_client).
EDH_OTHER_VERSION=/home/pc/.edh-other-version
install_vsix() {
  cx "$1" touch "${EDH_OTHER_VERSION}" || return 1
  timeout 120 docker exec -u pc -e NODE_NO_WARNINGS=1 "$1" codium --extensions-dir "${EDH_EXT}" --install-extension "$2" --force >/dev/null || return 1
  note "$(machine "$1"): $(timeout 30 docker exec -u pc -e NODE_NO_WARNINGS=1 "$1" codium --extensions-dir "${EDH_EXT}" --list-extensions --show-versions | tail -1)"
}

codium_running() { timeout 10 docker exec "$1" pgrep -f '/opt/vscodium/codium' >/dev/null 2>&1; }

# Percent-encode a path for a URI (RFC 3986 unreserved characters and `/` stay as they are).
uri_path() {
  local s=$1 out='' ch i
  local LC_ALL=C
  for ((i = 0; i < ${#s}; i++)); do
    ch=${s:i:1}
    case ${ch} in
      [A-Za-z0-9/._~-]) out+=${ch} ;;
      *) printf -v ch '%%%02X' "'${ch}"; out+=${ch} ;;
    esac
  done
  printf '%s' "${out}"
}

# Open the remote workspace (EDH_CONNECT_HOST, EDH_CONNECT_WS) in a new VSCodium on client $1
# (returns at once).
codium_open() {
  codium_launch "$1" --folder-uri "vscode-remote://ssh-remote+${EDH_CONNECT_HOST}$(uri_path "${EDH_CONNECT_WS}")"
}

# Start VSCodium on client $1 with the driver's flags and any extra arguments (a local folder,
# or nothing for an empty window); returns at once.
codium_launch() {
  local c=$1
  shift
  timeout 30 docker exec -d -u pc -e DISPLAY="${EDH_DISPLAY}" "${c}" \
    codium --user-data-dir "${EDH_UDD}" --extensions-dir "${EDH_EXT}" \
    --no-sandbox --disable-gpu --password-store=basic --log trace \
    ${EDH_DEVTOOLS_PORT:+"--remote-debugging-port=${EDH_DEVTOOLS_PORT}"} "$@"
}

# The visible VSCodium window id (the newest when several map).
window_id() { cx "$1" xdotool search --onlyvisible --name 'VSCodium' 2>/dev/null | tail -1; }

# Press a key chord in the VSCodium window of client $1 (XTEST, after focusing it).
key() {
  local c=$1 chord=$2 wid
  wid=$(window_id "${c}")
  [[ -n "${wid}" ]] || { note "no VSCodium window on ${c}"; return 1; }
  cx "${c}" xdotool windowfocus --sync "${wid}" key --clearmodifiers "${chord}"
}

# Type literal text into the focused element; type_line: then Enter.
type_text() {
  local c=$1 text=$2 wid
  wid=$(window_id "${c}")
  [[ -n "${wid}" ]] || { note "no VSCodium window on ${c}"; return 1; }
  cx "${c}" xdotool windowfocus --sync "${wid}" type --delay 15 -- "${text}"
}
type_line() { type_text "$1" "$2" && cx "$1" xdotool key Return; }

# Does a visible element in a VSCodium window of client $1 match CSS selector $2 (client/dom.js)?
dom() { cx "$1" env ELECTRON_RUN_AS_NODE=1 /opt/vscodium/codium /opt/edh/dom.js "${EDH_DEVTOOLS_PORT}" "$2"; }
# The text of each such element, one per line.
dom_text() { cx "$1" env ELECTRON_RUN_AS_NODE=1 /opt/vscodium/codium /opt/edh/dom.js "${EDH_DEVTOOLS_PORT}" "$2" text; }
# The opposite; a window that cannot be asked is neither.
dom_gone() { dom "$1" "$2"; [[ $? -eq 1 ]]; }
# wait_dom <client> <description> <selector> [seconds]: so that the next key goes to what it is
# meant for, however slow the machine is.
wait_dom() {
  wait_until "$2 on $1" "${4:-30}" "dom $1 '$3'"
}
wait_dom_gone() { wait_until "$2 gone on $1" "${4:-30}" "dom_gone $1 '$3'"; }
# An input box or quick pick (also "Open File" in a remote window) that has the focus.
wait_input() { wait_dom "$1" "a focused input box" '.quick-input-widget input:focus'; }
# A terminal that has the focus: typed text goes to its shell.
wait_terminal() { wait_dom "$1" "a focused terminal" '.xterm-helper-textarea:focus'; }
# The remote window is up and connected: "SSH: <host>" in the status bar.
wait_connected() { wait_dom "$1" "a connected window" "[id=\"status.host\"][aria-label^=remote][aria-label\$=\"SSH: ${EDH_CONNECT_HOST}\"]" 120; }
# A modal whose default button has the focus: Enter accepts, Esc cancels.
wait_dialog() { wait_dom "$1" "a dialog" '.monaco-dialog-box .monaco-button:focus' "${2:-30}"; }

# Visible VSCodium windows on client $1: how many, and their titles (one per line).
window_count() { cx "$1" xdotool search --onlyvisible --name 'VSCodium' 2>/dev/null | grep -c . || true; }
window_titles() {
  local wid
  for wid in $(cx "$1" xdotool search --onlyvisible --name 'VSCodium' 2>/dev/null); do
    cx "$1" xdotool getwindowname "${wid}"
  done
}

# The driver's keybindings (client/keybindings.json).
new_terminal() { key "$1" ctrl+alt+shift+F1; }
reload_window() { key "$1" ctrl+alt+shift+F2; }
close_window() { key "$1" ctrl+alt+shift+F3; }
kill_terminal() { key "$1" ctrl+alt+shift+F4; }
focus_terminal() { key "$1" ctrl+alt+shift+F5; }
connect_to_host() { key "$1" ctrl+alt+shift+F6; }
show_remote_explorer() { key "$1" ctrl+alt+shift+F7; }

# Every notification client $1's window has shown and nobody has closed, one per line, as the
# notification center lists them (a toast hides itself after a while). Fails when that could not
# be read, which is not the same as "none": VS Code fills the center as it makes it visible.
notifications() {
  local c=$1 status=0
  key "${c}" ctrl+alt+shift+F10 && wait_dom "${c}" "the notification center" .notifications-center.visible || return 1
  dom_text "${c}" '.notifications-center.visible .notification-list-item' || status=$?
  key "${c}" Escape
  ((status < 2)) || { note "could not read the notification center on ${c}"; return 1; }
}

# Flip remote.SSH.tmux.enabled in client $1's user settings (application scope) while the
# window is running — VS Code picks the file change up live, like a Settings UI edit.
set_tmux_enabled() { set_setting "$1" remote.SSH.tmux.enabled "\"$2\""; }

# Set user setting $2 to the JSON value $3 in client $1's settings.json (replacing an earlier
# line for the same key); before a launch or live.
set_setting() {
  local c=$1 name=$2 value=${3//\"/\\\"}
  cx "${c}" sh -c "f=${EDH_UDD}/User/settings.json; grep -v '\"${name}\"' \"\$f\" | sed '1a\\
	\"${name}\": ${value},' > \"\$f.new\" && mv \"\$f.new\" \"\$f\""
}

# Run a command by typing its title into the Command Palette of client $1's window. Enter only
# once the command is the selected one. A window that is still restoring can hand the focus back
# to a terminal in between, and the title is typed there: then it is typed again.
palette() {
  local c=$1 title=$2 try
  for try in 1 2 3; do
    key "${c}" ctrl+shift+p && wait_input "${c}" && type_text "${c}" "${title}"
    if wait_dom "${c}" "the command \"${title}\"" ".quick-input-list .monaco-list-row.focused[aria-label*=\"${title}\"]" 10; then
      cx "${c}" xdotool key Return
      return 0
    fi
    key "${c}" Escape
  done
  capture "${c}" "palette-failed"
  return 1
}

# Give path $2 to the file dialog of client $1's remote window (File: Open File, Install from
# VSIX: a quick pick over the remote's files). One Enter may only take the dialog into the
# path's folder, depending on how far its listing has got, so Enter until it has closed.
file_dialog() {
  local c=$1 path=$2 try
  wait_dom "${c}" "the file dialog's listing" '.quick-input-list .monaco-list-row[aria-label=".."]' || return 1
  key "${c}" ctrl+a && type_text "${c}" "${path}" || return 1
  for try in 1 2 3 4 5; do
    cx "${c}" xdotool key Return
    wait_until "the file dialog closed (Enter ${try})" 3 'dom_gone "${c}" .quick-input-widget' && return 0
  done
  return 1
}

# Every "Remote - SSH" output-channel log of client $1, oldest first, concatenated.
remote_log() {
  cx "$1" sh -c "find ${EDH_LOGS} -name '*Remote - SSH.log' -printf '%T@ %p\n' 2>/dev/null | sort -n | cut -d' ' -f2- | while IFS= read -r f; do cat \"\$f\"; done"
}
log_count() { remote_log "$1" | grep -cE -- "$2" || true; }

# Screenshot + the extension log of client $1 into the row's artifact dir.
capture() {
  local c=$1 label=$2
  cx "${c}" import -window root "/tmp/edh-shot.png" >/dev/null 2>&1 \
    && timeout 30 docker cp "${c}:/tmp/edh-shot.png" "${EDH_ROW_DIR}/${label}.png" >/dev/null 2>&1 \
    || note "screenshot ${label} failed"
  remote_log "${c}" > "${EDH_ROW_DIR}/${label}.remote-ssh.log" 2>/dev/null || true
  # Every VSCodium log (main, renderer, exthost, …) for diagnosis; the next row wipes them.
  timeout 30 docker cp "${c}:${EDH_LOGS}" "${EDH_ROW_DIR}/${label}.vscodium-logs" >/dev/null 2>&1 || true
}

# --- waiting and asserting -------------------------------------------------------------

# wait_until <description> <seconds> <shell condition…>: poll the condition every 0.5 s.
wait_until() {
  local what=$1 secs=$2
  shift 2
  local deadline=$((SECONDS + secs))
  while ((SECONDS < deadline)); do
    if eval "$*" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  note "timed out after ${secs}s waiting for: ${what}"
  return 1
}

# Resolves of the remote authority client $1 has logged (the first connect is 1; every
# reconnect and every reload adds one).
resolve_count() { log_count "$1" 'Resolving ssh remote authority'; }

# Wait until client $1's window has connected and wired the tmux layer at least $2 times
# in total (a reload re-wires in a new extension host, so the count grows by one).
wait_wired() {
  local c=$1 n=${2:-1}
  wait_until "tmux layer wired (#${n}) on ${c}" 120 \
    "[[ \$(log_count ${c} 'Tmux terminal layer wired successfully') -ge ${n} ]]"
}

# Open the workspace on client $1 and wait for the wired layer; on failure, capture.
connect() {
  local c=$1 n=${2:-1}
  codium_open "${c}"
  wait_until "VSCodium window on ${c}" 60 "[[ -n \$(window_id ${c}) ]]" || { capture "${c}" "connect-failed"; return 1; }
  # "wired" is logged only once the default-profile write has landed, so a terminal opened
  # from here on is a tmux one (row 01b holds the extension to that; no settle wait here).
  wait_wired "${c}" "${n}" || { capture "${c}" "connect-failed"; return 1; }
}

# The extension's Workspace-scope write of terminal.integrated.defaultProfile.linux.
default_profile_written() { rsh "grep -q 'Persistent Shell' ${EDH_WS}/.vscode/settings.json"; }
wait_default_profile() { wait_until "default profile written" 30 default_profile_written; }

# Wait until there are exactly $1 code-* sessions, each with exactly one client.
wait_sessions_attached() {
  local n=$1 secs=${2:-40}
  wait_until "${n} code-* session(s), all attached" "${secs}" \
    "[[ \$(session_count) -eq ${n} ]] && [[ \$(sessions | awk '\$2 != 1' | grep -c .) -eq 0 ]]"
}

# Wait until session $1's pane shows a shell prompt (so typed input reaches the shell).
has_prompt() { rsh "tmux capture-pane -p -t '=$1:' | grep -qE '[\$#] ?\$'"; }
pane_text() { rsh "tmux capture-pane -p -t '=$1:'"; }
# A prompt, and the pane unchanged for 1.5 s: the login shell's start-up output (and any
# redraw on the first resize) is over, so typed input is not interleaved with it.
wait_prompt() {
  local name=$1 last='' now since=$SECONDS deadline=$((SECONDS + 30))
  while ((SECONDS < deadline)); do
    now=$(pane_text "${name}" 2>/dev/null || true)
    if [[ "${now}" != "${last}" ]]; then
      last=${now}
      since=$SECONDS
    elif ((SECONDS - since >= 2)) && has_prompt "${name}"; then
      return 0
    fi
    sleep 0.5
  done
  note "timed out waiting for a quiet prompt in ${name}"
  return 1
}

# Does session $1's full scrollback contain $2?
pane_has() { rsh "tmux capture-pane -p -S - -t '=$1:' | grep -qF -- '$2'"; }
# Does it hold $2 as a whole line — a command's output, not the typed command echoing it?
pane_has_line() { rsh "tmux capture-pane -p -S - -t '=$1:' | grep -qxF -- '$2'"; }

# Wait until the remote state stops changing for $1 seconds (bounded by $2).
wait_stable() {
  local quiet=$1 secs=$2 last='' now since=$SECONDS deadline
  deadline=$((SECONDS + secs))
  while ((SECONDS < deadline)); do
    now="$(sessions)|$(all_clients | awk '{print $1}' | sort)|$(pty_children | sort)"
    if [[ "${now}" != "${last}" ]]; then
      last=${now}
      since=$SECONDS
    elif ((SECONDS - since >= quiet)); then
      return 0
    fi
    sleep 0.5
  done
  note "remote state never settled for ${quiet}s within ${secs}s"
  return 1
}

# expect <description> <shell condition…>: record ok/FAIL for this row, never abort.
expect() {
  local what=$1
  shift
  if eval "$*" >/dev/null 2>&1; then
    note "ok    ${what}"
  else
    note "FAIL  ${what}"
    ROW_FAILURES=$((ROW_FAILURES + 1))
  fi
}

# start_ticker <client> <session> <tag>: in the terminal in front on that client, which shows that
# session, start a job that adds the time to /tmp/edh-<tag>.tick every second (adds: a file being
# rewritten can be read empty), and print
# MARKER-<tag>. ticking <tag>: that very job is alive and has stamped within the last 3 s.
start_ticker() {
  wait_prompt "$2" || return 1
  type_line "$1" "while :; do date +%s >> /tmp/edh-$3.tick; sleep 1; done & echo \$! > /tmp/edh-$3.pid; echo MARKER-$3"
  wait_until "ticker $3 running" 20 "ticking $3"
}
ticking() { rsh "kill -0 \$(cat /tmp/edh-$1.pid) && [ \$((\$(date +%s) - \$(tail -n 1 /tmp/edh-$1.tick))) -le 3 ]"; }

# Snapshot of the remote, for the transcript.
dump_remote() {
  {
    echo "--- sessions (name attached created)"
    sessions
    echo "--- clients (session pid)"
    all_clients
    echo "--- pty host children"
    pty_children
  } >&2
}
