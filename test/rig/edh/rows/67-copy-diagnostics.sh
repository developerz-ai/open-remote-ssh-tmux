# Row 67 — "Remote-SSH: Copy Diagnostics" puts a report on the clipboard that can go into a public
# issue: what the extension knows about this window, without the host, the users, a folder or an
# address. Taken after a reconnect, so that the log it quotes from has some variety.
EDH_CONNECT_WS=/home/wedh/edh-private-folder
rsh "mkdir -p ${EDH_CONNECT_WS}" || exit 1
connect "${EDH_PC}" || exit 1
new_terminal "${EDH_PC}"
wait_sessions_attached 1 || exit 1
resolves=$(resolve_count "${EDH_PC}")
rroot "pkill -KILL -f '^sshd: wedh'" || true
wait_until "re-resolved" 120 '[[ $(resolve_count "${EDH_PC}") -gt ${resolves} ]]' || exit 1
wait_stable 8 60 || true

palette "${EDH_PC}" 'Remote-SSH: Copy Diagnostics' || exit 1
clipboard() { cx "${EDH_PC}" xclip -o -selection clipboard 2>/dev/null; }
wait_until "a report on the clipboard" 30 'clipboard | grep -q "^Remote-SSH diagnostics"' || true
clipboard > "${EDH_ROW_DIR}/diagnostics.txt" || true
capture "${EDH_PC}" copied
report=${EDH_ROW_DIR}/diagnostics.txt
cat "${report}" >&2
expect "it says what is running" 'grep -qx "Persistent terminals: on; tmux ${EDH_TMUX_VERSION}" "${report}" \
  && grep -qE "^Terminals: 1 remembered, 1 open, 1 on the host; round trip [0-9]+ ms$" "${report}"'
expect "it quotes the log" 'grep -qE "Resolving ssh remote authority .…. \(attempt #[0-9]+\)" "${report}"'
expect "no host, user, folder or machine name" '! grep -niE "edh|private|/home|/tmp|\bpc\b|$(rroot hostname)" "${report}"'
expect "no address, key or session name" '! grep -nE "([0-9]+\.){3}[0-9]+|SHA256:|code-[0-9a-f]" "${report}"'
