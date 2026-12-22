#!/usr/bin/env bash
# What an EDH run does, decided before anything starts: which rows, in which CI shard, and how
# many at once. Sourced by run.sh; reads rows/ and nothing else (no docker), so
# test/edh-workflow.test.ts runs it as is.

rows_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/rows
readonly rows_dir

# What one job takes: a remote and up to two clients with VSCodium running. Measured over the
# whole matrix with docker stats (2026-12-22): at most 2.0 GB, 1.4 GB nine tenths of the time;
# 1.2 cores on average, 2.9 at the 90th percentile (VSCodium starting).
readonly JOB_MB=2200
readonly JOB_DECICORES=20

all_rows() { (cd "${rows_dir}" && ls -- *.sh) | sed 's/\.sh$//' | sort -V; }

# The row a name stands for: its file stem, or just the number in front (`06`, `01b`).
resolve_row() {
  local name=$1 matches
  if [[ "${name}" =~ ^[0-9a-z-]+$ ]]; then
    if [[ -f "${rows_dir}/${name}.sh" ]]; then
      echo "${name}"
      return 0
    fi
    matches=$(all_rows | grep -E "^${name}-" || true)
    if [[ -n "${matches}" && "${matches}" != *$'\n'* ]]; then
      echo "${matches}"
      return 0
    fi
  fi
  echo "edh: no such row: ${name} (rows: $(all_rows | tr '\n' ' '))" >&2
  return 1
}

# A row's header setting (`# edh: <key>=<value>`), or $3 when it has none.
row_setting() {
  local line value=$3
  while IFS= read -r line && [[ "${line}" == '#'* ]]; do
    [[ "${line}" != "# edh: $2="* ]] || value=${line#*=}
  done < "${rows_dir}/$1.sh"
  echo "${value}"
}

# `<seconds><TAB><row>` for the given rows, longest first (`# edh: seconds=`, a rough figure, only
# ever used to spread the work). One pipeline however many rows: no process per row.
weighed_rows() {
  local row
  for row in "$@"; do
    row_setting "${row}" seconds 30
    echo "${row}"
  done | paste - - | sort -s -k1,1nr
}

# A long row started last would leave every other job waiting for it.
longest_first() { weighed_rows "$@" | cut -f2; }

# shard_rows <i> <n> <row…>: the rows of shard i of n. Longest first, each to the shard with the
# least work so far, so every shard computes the same split and each row is in exactly one.
shard_rows() {
  local index=$1 total=$2 seconds row s least
  local -a load
  shift 2
  for ((s = 1; s <= total; s++)); do load[s]=0; done
  weighed_rows "$@" | while IFS=$'\t' read -r seconds row; do
    least=1
    for ((s = 2; s <= total; s++)); do
      if ((load[s] < load[least])); then least=${s}; fi
    done
    load[least]=$((load[least] + seconds))
    if ((least == index)); then echo "${row}"; fi
  done | sort -V
}

# default_jobs <rows> <available MB> <idle cores>: how many rows to run at once without planning
# to use more than half of what the machine has free right now.
default_jobs() {
  local jobs=$1 by_memory=$(($2 / 2 / JOB_MB)) by_cpu=$(($3 * 10 / 2 / JOB_DECICORES))
  if ((by_memory < jobs)); then jobs=${by_memory}; fi
  if ((by_cpu < jobs)); then jobs=${by_cpu}; fi
  echo $((jobs > 1 ? jobs : 1))
}
available_mb() { awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo; }
idle_cores() { awk -v cores="$(nproc)" '{ idle = cores - $1; print int(idle > 0 ? idle : 0) }' /proc/loadavg; }
