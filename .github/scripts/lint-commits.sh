#!/usr/bin/env bash
# commitlint over the commits a push or pull request brings: BASE_SHA..HEAD_SHA, and over the
# title of a pull request (PR_TITLE, PR_NUMBER).
#
# The base an event names cannot be handed to commitlint as-is. For a push it is all-zeros when
# the branch is created, and after a force-push it is the branch's PREVIOUS head: a commit that
# may be unreachable, on a diverged history, or absent from this clone entirely. For a pull
# request it is the base branch's head at PR creation, which a rewritten main leaves behind in
# the same ways. `<gone>..<head>` then dies with "fatal: Invalid revision range" and reds the
# build for commits that are perfectly well-formed. Seen for real: restoring main after
# GitHub's fork-sync "discard commits" button had reset it onto upstream.
#
# So: use the base when this clone can diff against it, and otherwise lint the head commit
# alone. What such a push introduced is unknowable, and walking back to the merge base would
# re-lint the whole divergence (35 already-merged commits in the fork-sync case, one of which
# predates a rule and fails it). CI must not red on history it cannot change.
set -euo pipefail

base=${BASE_SHA:-}
head=${HEAD_SHA:?the commit to lint up to}

# An all-zeros base fails cat-file like any other commit this clone does not have.
if git cat-file -e "${base}^{commit}" 2>/dev/null && git merge-base --is-ancestor "${base}" "${head}"; then
  range=(--from "${base}")
elif git rev-parse --quiet --verify "${head}^" >/dev/null; then
  range=(--from "${head}^")
else
  range=() # a root commit has no parent to start from
fi

status=0
npx --no -- commitlint ${range[@]+"${range[@]}"} --to "${head}" --verbose || status=$?

# The squash merge makes the title the subject on main, with the number behind it, where it is
# too late: `deps: ...` (#105) and a title that only the number made too long (#98) both red main.
# Anybody can write a title, so it is only ever text here: on stdin, never in a command.
if [[ -n ${PR_TITLE:-} ]]; then
  printf '%s (#%s)\n' "${PR_TITLE}" "${PR_NUMBER:?the number of the pull request}" | npx --no -- commitlint --verbose || status=$?
fi
exit "${status}"
