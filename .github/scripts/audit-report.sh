#!/usr/bin/env bash
# Report the scheduled audit (audit.yml) and give it its verdict.
#
# Reads npm-audit.txt and zizmor.txt from the working directory, and each tool's exit status
# from NPM_AUDIT_STATUS / ZIZMOR_STATUS. The report always goes to the job summary, and a
# failing tool is annotated; only then, and only when this repository has issues enabled, does
# one tracking issue follow along: opened or commented on when something is found, closed once
# a run comes back clean. Exits 1 when either tool found something or did not run.
set -euo pipefail

readonly MAX_REPORT_BYTES=400000 # two of them fit the 1 MiB GitHub accepts for one summary
report=$(mktemp)
trap 'rm -f "${report}"' EXIT

verdict=0
annotate() {
  local tool=$1 status=$2
  if [[ "${status}" != 0 ]]; then
    echo "::error title=${tool}::${tool} found problems or could not run (exit ${status:-unknown}); the report is in the job summary"
    verdict=1
  fi
}
annotate 'npm audit' "${NPM_AUDIT_STATUS}"
annotate zizmor "${ZIZMOR_STATUS}"

{
  if [[ ${verdict} -eq 0 ]]; then
    echo "Scheduled audit is clean: ${RUN_URL}"
  else
    echo "Scheduled audit found problems: ${RUN_URL}"
  fi
  echo
  echo "- \`npm audit\`: exit ${NPM_AUDIT_STATUS:-unknown}"
  echo "- zizmor: exit ${ZIZMOR_STATUS:-unknown}"
  for file in npm-audit.txt zizmor.txt; do
    echo
    echo "<details><summary>${file}</summary>"
    echo
    echo '````'
    head -c "${MAX_REPORT_BYTES}" "${file}"
    echo
    if [[ $(wc -c <"${file}") -gt ${MAX_REPORT_BYTES} ]]; then
      echo "[truncated: the whole report is in the job log]"
    fi
    echo '````'
    echo "</details>"
  done
} >"${report}"
cat "${report}" >>"${GITHUB_STEP_SUMMARY}"

# An issue body holds 65536 characters: point at the summary rather than repeat it.
track_in_issue() {
  local issue
  issue=$(gh issue list --state open --search "in:title \"${ISSUE_TITLE}\"" --json number,title \
    --jq '[.[] | select(.title == env.ISSUE_TITLE) | .number] | first // empty') || return

  if [[ ${verdict} -eq 0 ]]; then
    [[ -z "${issue}" ]] || gh issue close "${issue}" --comment "Clean again as of ${RUN_URL}."
  elif [[ -n "${issue}" ]]; then
    gh issue comment "${issue}" --body "$(head -c 50000 "${report}")"
  else
    gh issue create --title "${ISSUE_TITLE}" --body "$(head -c 50000 "${report}")"
  fi
}

# Trouble with the issue is reported beside the verdict and never changes it.
if ! has_issues=$(gh api "repos/${GITHUB_REPOSITORY}" --jq .has_issues); then
  echo "::warning title=Tracking issue::Could not read whether ${GITHUB_REPOSITORY} has issues enabled"
elif [[ "${has_issues}" == true ]] && ! track_in_issue; then
  echo "::warning title=Tracking issue::Could not update the tracking issue"
fi

exit "${verdict}"
