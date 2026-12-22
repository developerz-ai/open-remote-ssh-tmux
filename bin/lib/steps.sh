# shellcheck shell=bash
# Sourced by bin/check and .github/scripts/check.sh: run independent steps at once, and
# report each one. Bash, not sh: `set -m` gives every step its own process group (dash
# refuses it without a terminal), which is what lets Ctrl-C stop npm, its shell and the
# tool under it together instead of leaving a compiler running.
#
#   step_start <label> <command> [args...]   start one step in the background
#   steps_finish                             report them all; status of the first failure, or 0
#
# A failing step does not stop the others: they are already running, and one run that names
# every failure beats one run per failure.

steps_labels=()
steps_pids=()
steps_dir=$(mktemp -d)

steps_stop() {
  local pid
  for pid in ${steps_pids[@]+"${steps_pids[@]}"}; do
    kill -TERM -- "-${pid}" 2>/dev/null || true
  done
  rm -rf "${steps_dir}"
}
trap steps_stop EXIT
# 128 + the signal's number, as a shell reports a command that a signal ended.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

step_start() {
  local label=$1
  shift
  set -m
  (
    status=0
    SECONDS=0
    "$@" || status=$?
    echo "${SECONDS}" >"${steps_dir}/${label}.seconds"
    exit "${status}"
  ) >"${steps_dir}/${label}.log" 2>&1 </dev/null &
  steps_pids+=("$!")
  set +m
  steps_labels+=("${label}")
}

steps_finish() {
  local i label log status seconds first_failure=0
  for i in "${!steps_pids[@]}"; do
    label=${steps_labels[i]}
    log=${steps_dir}/${label}.log
    status=0
    wait "${steps_pids[i]}" || status=$?
    unset 'steps_pids[i]' # reaped: its id is no longer ours to signal
    # `read`, not `$(cat)`: bash loses its place when a trap runs while it reads a substitution
    # ("trap: line 2: unexpected EOF"), and Ctrl-C then ended in status 2 instead of 130.
    read -r seconds 2>/dev/null <"${steps_dir}/${label}.seconds" || seconds='?'
    if [[ ${status} -eq 0 ]]; then
      echo "ok      ${label} (${seconds}s)"
      # vitest's counts, so a skipped test stays visible although the log is not shown.
      grep -E '^ +Tests  ' "${log}" || true
    else
      echo "FAILED  ${label} (exit ${status}, ${seconds}s)"
      sed 's/^/  | /' "${log}"
      [[ ${first_failure} -ne 0 ]] || first_failure=${status}
    fi
  done
  steps_labels=()
  return "${first_failure}"
}
