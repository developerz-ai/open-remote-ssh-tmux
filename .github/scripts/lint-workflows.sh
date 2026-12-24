#!/usr/bin/env bash
# zizmor, for a pull request that changes what it reads: BASE_SHA...HEAD_SHA touches .github.
#
# On every pull request it could red a change that touched nothing, so the rest is left to the
# weekly audit.yml. When the range cannot be read, it lints.
set -euo pipefail

if git diff --quiet "${BASE_SHA:?}...${HEAD_SHA:?}" -- .github; then
  echo 'no change under .github'
  exit 0
fi
npm run ci:lint
