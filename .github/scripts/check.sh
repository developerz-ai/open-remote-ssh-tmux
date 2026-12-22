#!/usr/bin/env bash
# What a pull request, main and a release all have to pass, on Linux: the package is built and
# holds exactly what it should, the unit tests hold their coverage, and the code lints.
# Leaves the .vsix in the repository root.
#
# Not here: the advisory and workflow audits. They judge the outside world (new advisories,
# new rules) and so could red a change that touched nothing; audit.yml runs them on a schedule.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
. bin/lib/steps.sh

# fixpack rewrites package.json in place, so a diff after it means the committed manifest was
# not normalised, and nothing may read the file at the same time: it goes first, alone.
npm run lint:package
git diff --exit-code -- package.json

# Exactly as a release packages: `npm ci` only warns about a Node its engine ranges exclude,
# so the guard fails before `vsce package` runs on one. Packaging builds first
# (vscode:prepublish): compile src, type-check the tests, bundle.
package() {
  node .github/scripts/check-packaging-node.js \
    && npm run package \
    && node .github/scripts/check-vsix-contents.js ./*.vsix
}

step_start package package
step_start unit npm run test:coverage
step_start lint npm run lint
steps_finish
