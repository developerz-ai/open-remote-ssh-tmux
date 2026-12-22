# edh: seconds=60
# Row 65 — TMUX_TMPDIR exported in the user's login profile. The commands the extension sends run
# without that profile, on the default tmux server, while VS Code starts terminals with the
# environment of a login shell: left alone, a terminal runs on a second server, where nothing the
# extension does reaches it. (1.5.1 fails here in exactly that way: see README.) Whatever server it
# is, there must be one session, and closing the tab must end it.
PROFILE_TMPDIR=/home/wedh/edh-tmux
rsh "mkdir -p ${PROFILE_TMPDIR} && echo 'export TMUX_TMPDIR=${PROFILE_TMPDIR}' >> ~/.profile" || exit 1
on_both() { "$@"; EDH_TMUX_TMPDIR=${PROFILE_TMPDIR} "$@"; }
total() { on_both sessions | grep -c . || true; }
where() { note "$1: default server: $(sessions | tr '\n' ';') profile's server: $(EDH_TMUX_TMPDIR=${PROFILE_TMPDIR} sessions | tr '\n' ';')"; }

connect "${EDH_PC}" || exit 1
new_terminal "${EDH_PC}"
wait_until "a terminal" 40 '[[ $(pty_tmux_count) -eq 1 ]]' || true
wait_stable 5 40 || true
where "one terminal"
expect "one terminal, one session, on one server" '[[ $(pty_tmux_count) -eq 1 && $(total) -eq 1 ]]'
expect "and the terminal is on it" '[[ $(on_both sessions | awk "{print \$2}") == 1 ]]'
before=$(on_both sessions)

reload_window "${EDH_PC}"
wait_wired "${EDH_PC}" 2 || exit 1
wait_stable 8 60 || true
where "after a reload"
expect "after a reload: the same session, one client" '[[ "$(on_both sessions)" == "${before}" && $(pty_tmux_count) -eq 1 ]]'

focus_terminal "${EDH_PC}"
wait_terminal "${EDH_PC}" || exit 1
kill_terminal "${EDH_PC}"
expect "closing the tab ends the session, on every server" 'wait_until "no session" 20 "[[ \$(total) -eq 0 ]]"'
where "after closing the tab"
capture "${EDH_PC}" closed
