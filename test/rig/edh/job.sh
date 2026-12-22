#!/usr/bin/env bash
# One job of an EDH run (started by run.sh, which exports EDH_RUN, EDH_STATE, EDH_OUT, EDH_KEY,
# EDH_VSIX and EDH_TMUX_VERSION): its own network, remote and clients, on which it runs the
# rows no other job has taken yet, one after another.
#
#   job.sh <job number> <row …>
#
# Per row: artifacts in EDH_OUT/<row>, the verdict in EDH_STATE/results/<row>.
set -euo pipefail

edh_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
readonly edh_dir
# The rows are run by a bash of their own (row 20 sources row 19 from here).
export edh_dir
# shellcheck source=plan.sh
source "${edh_dir}/plan.sh"

# Every wait in a row has a deadline of its own; this only ends a row that is stuck anyway.
readonly ROW_DEADLINE=900

job=${EDH_RUN}-$1
shift
export EDH_NET=orst-edh-net-${job}
export EDH_REMOTE=orst-edh-remote-${job}
export EDH_PC=orst-edh-pc-${job}
export EDH_LAPTOP=orst-edh-laptop-${job}
# Row 50 (ProxyJump) only: the jump host, and the network only it and the remote are on.
export EDH_JUMP=orst-edh-jump-${job}
export EDH_NET2=orst-edh-net2-${job}
# shellcheck source=lib.sh
source "${edh_dir}/lib.sh"

# Give this job's memory back as soon as it is out of rows; run.sh removes whatever is left.
remove_job() {
  timeout 60 docker rm --force "${EDH_PC}" "${EDH_LAPTOP}" "${EDH_REMOTE}" "${EDH_JUMP}" >/dev/null 2>&1 || true
  timeout 30 docker network rm "${EDH_NET}" "${EDH_NET2}" >/dev/null 2>&1 || true
}
trap remove_job EXIT

# Bring up and reset what the row's header asks for: the remote variant (`remote=<target>`,
# remote-variants.Dockerfile) and, with `machines=2`, the laptop.
prepare() {
  local row=$1 c
  ensure_remote "$(row_setting "${row}" remote base)" || return 1
  ensure_client "${EDH_PC}" || return 1
  if [[ "$(row_setting "${row}" machines 1)" == 2 ]]; then
    ensure_client "${EDH_LAPTOP}" || return 1
  fi
  for c in $(running_clients); do
    reset_client "${c}" || return 1
  done
  reset_remote
}

running_clients() {
  local c
  for c in "${EDH_PC}" "${EDH_LAPTOP}"; do
    if container_running "${c}"; then echo "${c}"; fi
  done
}

run_row() {
  local row=$1 started status verdict c
  export EDH_ROW_DIR=${EDH_OUT}/${row}
  note "=== row ${row}"
  if ! prepare "${row}"; then
    note "FAIL  the row's containers did not come up"
    printf '%s\tFAIL\t-\t%s\n' "${row}" "${EDH_ROW_DIR}" > "${EDH_STATE}/results/${row}"
    return 0
  fi
  started=${SECONDS}
  status=0
  # shellcheck disable=SC2016 # expanded by the row's own bash
  timeout --kill-after=10 "${ROW_DEADLINE}" bash -c '
    set -uo pipefail
    source "${edh_dir}/lib.sh"
    source "${edh_dir}/rows/$1.sh"
    exit $((ROW_FAILURES > 0 ? 1 : 0))' edh-row "${row}" || status=$?
  case "${status}" in
    0) verdict=PASS ;;
    3) verdict=NOT-AUTOMATED ;;
    124 | 137) verdict=FAIL; note "FAIL  still running after ${ROW_DEADLINE}s, stopped" ;;
    *) verdict=FAIL ;;
  esac
  # Final evidence for every row, whatever happened.
  for c in $(running_clients); do
    if codium_running "${c}"; then
      capture "${c}" "end-$(machine "${c}")"
    fi
  done
  dump_remote 2> "${EDH_ROW_DIR}/remote-state.txt" || true
  printf '%s\t%s\t%ss\t%s\n' "${row}" "${verdict}" "$((SECONDS - started))" "${EDH_ROW_DIR}" > "${EDH_STATE}/results/${row}"
  note "=== row ${row}: ${verdict}"
}

timeout 30 docker network create --label "orst-edh-run=${EDH_RUN}" "${EDH_NET}" >/dev/null
for row in "$@"; do
  # mkdir is atomic: of all jobs walking this list, one takes the row.
  if mkdir "${EDH_STATE}/claimed/${row}" 2>/dev/null; then
    mkdir -p "${EDH_OUT}/${row}"
    run_row "${row}" 2>&1 | tee "${EDH_OUT}/${row}/transcript.txt" | sed -u "s/^/[${row}] /" >&2
  fi
done
