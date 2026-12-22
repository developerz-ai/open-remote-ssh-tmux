#!/usr/bin/env bash
# Build the real-tmux rig, start it, run the `integration` vitest project against it, and
# tear it down again — whatever happens in between.
#
#   test/rig/run.sh                  every matrix version (npm run test:tmux)
#   test/rig/run.sh --one            the reference version only, 3.4 (npm run test:tmux:one)
#   test/rig/run.sh 2.6 3.5a         just these versions
#   test/rig/run.sh 3.4 -- -t probe  anything after `--` goes to vitest
#   test/rig/run.sh --require-docker fail without docker, as in CI, instead of skipping
#   test/rig/run.sh --image-dir DIR 3.4
#                                    load each image from DIR when it is there, and save it
#                                    there after building it otherwise (CI caches DIR)
#
# DIR is trusted to match the rig files: whoever keeps it keys it on them (see
# .github/actions/tmux-rig). Without it every run builds, from docker's own layer cache.
#
# Needs docker with the compose plugin, and nothing else: the SSH key is generated per run
# in a private temp dir and deleted on exit, and the containers listen on 127.0.0.1 only.
# Without docker the run is skipped with a message locally, but FAILS in CI (`CI` set) and with
# --require-docker, so a runner that lost docker cannot turn the rig job green by testing
# nothing, nor can `bin/check --full`.
set -euo pipefail

readonly REFERENCE_VERSION=3.4
rig_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd "${rig_dir}/../.." && pwd)
readonly rig_dir repo_root

versions=()
vitest_args=()
image_dir=
require_docker=${CI:-}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --one) versions+=("${REFERENCE_VERSION}") ;;
    --require-docker) require_docker=1 ;;
    --image-dir) image_dir=${2:?--image-dir needs a directory}; shift ;;
    --) shift; vitest_args=("$@"); break ;;
    -*) echo "rig: unknown option $1" >&2; exit 2 ;;
    *) versions+=("$1") ;;
  esac
  shift
done

no_docker() {
  if [[ -n "${require_docker}" ]]; then
    echo "rig: $1 — the tmux rig cannot run, failing (CI is set, or --require-docker)" >&2
    exit 1
  fi
  echo "rig: $1 — skipping the real-tmux integration tests" >&2
  exit 0
}

command -v docker >/dev/null 2>&1 || no_docker "docker is not installed"
docker info >/dev/null 2>&1 || no_docker "the docker daemon is not reachable"
docker compose version >/dev/null 2>&1 || no_docker "the docker compose plugin is missing"

# A per-run project name, so a local run never tears down a concurrent one.
project="orst-tmux-rig-$$"
compose=(docker compose --project-name "${project}" --file "${rig_dir}/compose.yml")

work=$(mktemp -d)
cleanup() {
  "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "${work}"
}
trap cleanup EXIT

ssh-keygen -q -t ed25519 -N '' -C orst-tmux-rig -f "${work}/id_ed25519"
RIG_AUTHORIZED_KEY=$(cat "${work}/id_ed25519.pub")
export RIG_AUTHORIZED_KEY

if [[ ${#versions[@]} -eq 0 ]]; then
  mapfile -t versions < <("${compose[@]}" config --services | sed -n 's/^tmux-//p' | sort -V)
fi
services=()
unbuilt=()
for version in "${versions[@]}"; do
  service="tmux-${version}"
  services+=("${service}")
  if [[ -n "${image_dir}" && -f "${image_dir}/${service}.tar" ]]; then
    echo "rig: loading the tmux ${version} image"
    docker load --quiet --input "${image_dir}/${service}.tar"
  else
    unbuilt+=("${service}")
  fi
done

if [[ ${#unbuilt[@]} -gt 0 ]]; then
  echo "rig: building ${unbuilt[*]}"
  "${compose[@]}" build "${unbuilt[@]}"
  if [[ -n "${image_dir}" ]]; then
    mkdir -p "${image_dir}"
    for service in "${unbuilt[@]}"; do
      # Renamed into place, so an interrupted save is never taken for an image.
      docker save --output "${image_dir}/${service}.tar.part" "orst-tmux-rig:${service#tmux-}"
      mv "${image_dir}/${service}.tar.part" "${image_dir}/${service}.tar"
    done
  fi
fi

echo "rig: starting tmux ${versions[*]}"
"${compose[@]}" up --detach --no-build --wait "${services[@]}"

targets=()
for version in "${versions[@]}"; do
  targets+=("${version}=$("${compose[@]}" port "tmux-${version}" 22)")
done
RIG_TARGETS=$(IFS=,; echo "${targets[*]}")
export RIG_TARGETS
export RIG_KEY="${work}/id_ed25519"
echo "rig: targets ${RIG_TARGETS}"

cd "${repo_root}"
# One worker per test file, not per CPU: the tests wait on the remote (about 12 s of CPU in
# 120 s of tests), and each file has a login user, so a tmux server, to itself.
test_files=(test/integration/*.itest.ts)
npx --no -- vitest run --project integration --maxWorkers="${#test_files[@]}" "${vitest_args[@]}"
