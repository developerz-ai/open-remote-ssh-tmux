#!/usr/bin/env bash
# EDH acceptance driver: real VSCodium (in docker, under its own Xvfb) + the extension .vsix
# under test, connected over real SSH to a real-tmux rig container, driven by xdotool.
# One script per automatable matrix row in rows/; assertions read the remote's tmux state.
#
#   test/rig/edh/run.sh [--jobs N] [--shard I/N] <path/to/extension.vsix> [row …]
#   test/rig/edh/run.sh ./open-remote-ssh-tmux.vsix            every row in rows/
#   test/rig/edh/run.sh ./x.vsix 06 07-churn                   just these (number or file stem)
#   test/rig/edh/run.sh --list [--shard I/N] [row …]           print the rows, run nothing
#
#   --jobs N     rows run at once (default: what half of this machine's free memory and idle
#                cores hold, see plan.sh). Each job has its own network and containers. Rows
#                marked `# edh: alone=yes` then run one by one at the end. `--jobs 1`: all in order.
#   --shard I/N  only the I-th of N even parts of the rows, for N machines (edh.yml).
#
# Env: EDH_OUT    artifact dir (default: a new mktemp dir; printed at the end)
#      EDH_TMUX   rig tmux version for the remote (default 3.4; any service in compose.yml)
#
# Needs docker only. Nothing listens on the host: each job's containers share a private docker
# network and publish no ports. The SSH key is generated per run. Every container and network
# carries the label orst-edh-run=<run>; exactly those, and the key, are removed on exit, on
# failure and on Ctrl-C.
# Exit status: 0 when every selected row passed, 1 otherwise, 2 for a wrong call.
set -euo pipefail

readonly VSCODIUM_VERSION=1.143.17232
readonly VSCODIUM_SHA256=ca1895aa040bd91a09c709d79eac7862d8c1aa0237fdc25b503deeb8bcd87efd
readonly REH_SHA256=7ac6cec1343f2734be8ccf34bc8dbf5176e315295cec78ad34712f254d7f40ef
# The release that rows 62 and 65b upgrade from.
readonly RELEASED_VERSION=1.5.1
readonly RELEASED_SHA256=a9867e7879d85e3a062a4ea9e9ddbabb125ba048d94ef7d97a496566c5a280f5

edh_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
rig_dir=$(cd "${edh_dir}/.." && pwd)
readonly edh_dir rig_dir
# shellcheck source=plan.sh
source "${edh_dir}/plan.sh"
# shellcheck source=lib.sh
source "${edh_dir}/lib.sh"

wrong_call() { echo "edh: $1" >&2; exit 2; }

jobs=''
shard=''
list=no
while [[ ${1:-} == --* ]]; do
  case "$1" in
    --jobs) jobs=${2:-}; [[ "${jobs}" =~ ^[1-9][0-9]*$ ]] || wrong_call "--jobs needs a number from 1"; shift 2 ;;
    --shard) shard=${2:-}; [[ "${shard}" =~ ^[1-9][0-9]*/[1-9][0-9]*$ ]] || wrong_call "--shard needs I/N"; shift 2 ;;
    --list) list=yes; shift ;;
    *) wrong_call "unknown option $1" ;;
  esac
done
if [[ "${list}" == no ]]; then
  [[ $# -ge 1 && -f "$1" ]] || wrong_call "usage: $0 [--jobs N] [--shard I/N] <extension.vsix> [row …]   (rows: $(all_rows | tr '\n' ' '))"
  EDH_VSIX=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
  shift
fi

rows=()
if [[ $# -eq 0 ]]; then
  mapfile -t rows < <(all_rows)
fi
for name in "$@"; do
  row=$(resolve_row "${name}") || exit 2
  # A row named twice (`06 06-exit-closes`) runs once: its artifact dir can hold one result.
  [[ " ${rows[*]} " == *" ${row} "* ]] || rows+=("${row}")
done
if [[ -n "${shard}" ]]; then
  ((${shard%/*} <= ${shard#*/})) || wrong_call "--shard ${shard}: there is no such part"
  mapfile -t rows < <(shard_rows "${shard%/*}" "${shard#*/}" "${rows[@]}")
fi
if [[ "${list}" == yes ]]; then
  [[ ${#rows[@]} -eq 0 ]] || printf '%s\n' "${rows[@]}"
  exit 0
fi
if [[ ${#rows[@]} -eq 0 ]]; then
  note "shard ${shard} has no rows (fewer rows than shards)"
  exit 0
fi

EDH_OUT=${EDH_OUT:-$(mktemp -d -t orst-edh-XXXXXX)}
mkdir -p "${EDH_OUT}"
EDH_OUT=$(cd "${EDH_OUT}" && pwd)
# Cleared before anything can fail: whatever happens next, an earlier run's verdicts are not read.
rm -f "${EDH_OUT}/results.tsv" && : > "${EDH_OUT}/results.tsv" || wrong_call "cannot write ${EDH_OUT}/results.tsv"

command -v docker >/dev/null 2>&1 || wrong_call "docker is not installed"
timeout 20 docker info >/dev/null 2>&1 || wrong_call "the docker daemon is not reachable"

room=$(default_jobs "${#rows[@]}" "$(available_mb)" "$(idle_cores)")
if [[ -z "${jobs}" ]]; then
  jobs=${room}
elif ((jobs > room && jobs > 1)); then
  note "--jobs ${jobs}: half of what is free now holds ${room}; expect slower, less reliable rows"
fi

EDH_TMUX_VERSION=${EDH_TMUX:-3.4}
work=$(mktemp -d)
EDH_RUN=$$.$(date +%s) # a pid alone comes round again, and a killed run may have left containers
EDH_KEY=${work}/id_ed25519
EDH_STATE=${work}/rows
mkdir -p "${EDH_STATE}/claimed" "${EDH_STATE}/results"
export EDH_OUT EDH_TMUX_VERSION EDH_RUN EDH_KEY EDH_VSIX EDH_STATE

# Start a command in a session of its own, so cleanup can end all of it. Always waited for with
# `wait`: a trapped signal interrupts that at once, while bash sits out a foreground command
# (and `timeout` keeps the terminal's Ctrl-C from ever reaching docker).
spawn() { setsid "$@" & }
# End everything spawned that still runs, by bash's own list of jobs: that has a child from the
# moment it is forked, and drops it once waited for (its pid may come round again). The child
# itself first: one that has not reached `setsid` yet has no session to end.
end_spawned() {
  local child
  for child in $(jobs -pr); do
    kill -KILL "${child}" 2>/dev/null || true
    pkill -KILL -s "${child}" || true # no match: nothing left of it
  done
  wait
}

# Remove everything labelled as this run's. After an interruption ($1 = 2) it takes two empty
# looks: a docker CLI killed mid-`run` can leave the daemon still creating its container.
remove_run() {
  local looks=$1 empty=0 try mine="label=orst-edh-run=${EDH_RUN}"
  local -a containers networks
  for ((try = 0; try < 10; try++)); do
    if mapfile -t containers < <(timeout 30 docker ps --all --quiet --filter "${mine}") && wait "$!" \
      && mapfile -t networks < <(timeout 30 docker network ls --quiet --filter "${mine}") && wait "$!"; then
      if ((${#containers[@]} + ${#networks[@]} == 0)); then
        empty=$((empty + 1))
        if ((empty >= looks)); then return 0; fi
      else
        empty=0
      fi
      # Containers first: a network with one still attached cannot go. A failed removal shows
      # in the next look.
      ((${#containers[@]} == 0)) || timeout 60 docker rm --force "${containers[@]}" >/dev/null || true
      ((${#networks[@]} == 0)) || timeout 30 docker network rm "${networks[@]}" >/dev/null || true
    fi
    sleep 0.5
  done
  echo "edh: could not remove this run's containers and networks; look with: docker ps -a --filter ${mine}; docker network ls --filter ${mine}" >&2
  return 1
}

# One results.tsv, in the order asked for, whichever job ran a row. A row nobody finished is
# listed too, so a job that died cannot pass for a shorter matrix. Fails unless all passed, every
# job ended well, and all of that could be written down.
failed_jobs=0
merge_results() {
  local row status=0 merged=${work}/results.tsv
  if ((failed_jobs > 0)); then status=1; fi
  for row in "${rows[@]}"; do
    if [[ -s "${EDH_STATE}/results/${row}" ]]; then
      cat "${EDH_STATE}/results/${row}"
    else
      printf '%s\tNOT-RUN\t-\t%s\n' "${row}" "${EDH_OUT}/${row}"
    fi
  done > "${merged}" || status=1
  awk -F'\t' '$2 != "PASS" && $2 != "NOT-AUTOMATED" { bad = 1 } END { exit bad || NR != rows }' rows="${#rows[@]}" "${merged}" || status=1
  cp "${merged}" "${EDH_OUT}/results.tsv" || status=1
  note "results: ${EDH_OUT}/results.tsv"
  column -t -s $'\t' "${merged}" >&2 || cat "${merged}" >&2
  return "${status}"
}

started_rows=no
cleanup() {
  local status=$? looks=1
  trap '' INT TERM HUP # a second Ctrl-C must not cut this short
  if ((status > 128)); then
    looks=2
    echo "edh: interrupted, removing this run's containers" >&2
  fi
  end_spawned
  remove_run "${looks}" || status=1
  if [[ "${started_rows}" == yes ]]; then
    merge_results || ((status > 0)) || status=1
  fi
  rm -rf "${work}"
  exit "${status}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# One image build; its output goes to build.log, the end of which is shown when it fails.
build() {
  spawn timeout 1800 "$@" >>"${EDH_OUT}/build.log" 2>&1
  wait "$!" || {
    tail -30 "${EDH_OUT}/build.log" >&2
    echo "edh: image build failed (${EDH_OUT}/build.log): $*" >&2
    exit 1
  }
}
: > "${EDH_OUT}/build.log"
note "building rig image orst-tmux-rig:${EDH_TMUX_VERSION}"
build env RIG_AUTHORIZED_KEY=build-only docker compose --project-name orst-edh-rigbuild \
  --file "${rig_dir}/compose.yml" build "tmux-${EDH_TMUX_VERSION}"
note "building orst-edh-remote:${EDH_TMUX_VERSION} and orst-edh-client (VSCodium ${VSCODIUM_VERSION})"
build docker build --file "${edh_dir}/remote.Dockerfile" \
  --build-arg RIG_IMAGE="orst-tmux-rig:${EDH_TMUX_VERSION}" \
  --build-arg VSCODIUM_VERSION="${VSCODIUM_VERSION}" --build-arg REH_SHA256="${REH_SHA256}" \
  --tag "$(remote_image base)" "${edh_dir}"
# Only what the chosen rows run on.
mapfile -t variants < <(for row in "${rows[@]}"; do row_setting "${row}" remote base; done | sort -u | grep -vx base)
for variant in "${variants[@]}"; do
  build docker build --file "${edh_dir}/remote-variants.Dockerfile" \
    --build-arg BASE="$(remote_image base)" --target "${variant}" \
    --tag "$(remote_image "${variant}")" "${edh_dir}"
done
build docker build --file "${edh_dir}/client.Dockerfile" \
  --build-arg VSCODIUM_VERSION="${VSCODIUM_VERSION}" --build-arg VSCODIUM_SHA256="${VSCODIUM_SHA256}" \
  --build-arg RELEASED_VERSION="${RELEASED_VERSION}" --build-arg RELEASED_SHA256="${RELEASED_SHA256}" \
  --tag orst-edh-client "${edh_dir}"

ssh-keygen -q -t ed25519 -N '' -C orst-edh -f "${EDH_KEY}"

# Run these rows on $1 jobs: every job walks the same list and takes what no other has taken.
job_number=0
run_rows() {
  local count=$1 n
  local -a started=()
  shift
  for ((n = 0; n < count; n++)); do
    job_number=$((job_number + 1))
    spawn "${edh_dir}/job.sh" "${job_number}" "$@"
    started+=("$!")
  done
  for n in "${started[@]}"; do
    wait "${n}" || {
      echo "edh: a job failed (status $?); rows it left are NOT-RUN" >&2
      failed_jobs=$((failed_jobs + 1))
    }
  done
}

# From here on the exit status is merge_results' (cleanup).
started_rows=yes
if ((jobs == 1)); then
  note "${#rows[@]} row(s), one at a time"
  run_rows 1 "${rows[@]}"
else
  alone=()
  together=()
  for row in "${rows[@]}"; do
    if [[ "$(row_setting "${row}" alone no)" == yes ]]; then alone+=("${row}"); else together+=("${row}"); fi
  done
  ((jobs <= ${#together[@]})) || jobs=${#together[@]}
  note "${#together[@]} row(s) on ${jobs} job(s), then ${#alone[@]} alone"
  if ((jobs > 0)); then
    mapfile -t together < <(longest_first "${together[@]}")
    run_rows "${jobs}" "${together[@]}"
  fi
  if ((${#alone[@]} > 0)); then
    run_rows 1 "${alone[@]}"
  fi
fi
