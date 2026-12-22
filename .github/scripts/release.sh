#!/usr/bin/env bash
# Publish one GitHub release, or finish one that a failed run left behind.
#
#   release.sh <tag> <file.vsix> <changes.md> [gh release flags, e.g. --prerelease --target SHA]
#
# Safe to re-run at any point. A published vsix is never replaced, because users may already
# have it and builds are not byte-identical: the released file is downloaded over <file.vsix>
# instead, so that whatever is done with it next (Open VSX) uses the same bytes. What a
# half-finished release lacks is added, and a checksum in our notes that is not the vsix's is
# corrected. Needs GH_TOKEN, GITHUB_REPOSITORY and GITHUB_SERVER_URL.
set -euo pipefail

tag=$1
vsix=$2
changes=$3
shift 3
asset=$(basename "${vsix}")
readonly tag vsix changes asset
readonly CHECKSUM_HEADING='## Checksum (SHA-256)'

[[ -f "${vsix}" ]] || { echo "::error::No package at ${vsix}"; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "${work}"' EXIT

# sha256sum -c format (`<hash>  <file>`), as the README tells users to verify with.
write_checksum() {
  (cd "$(dirname "${vsix}")" && sha256sum "${asset}" >"${asset}.sha256")
}

checksum_in() {
  cut -d ' ' -f 1 "$1"
}

write_notes() {
  cat >"${work}/notes.md" <<EOF
Release ${tag}

## What's Changed
$(cat "${changes}")

## Installation
1. [Download the .vsix file](${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/releases/download/${tag}/${asset})
2. In your editor, open the Command Palette (<kbd>Meta</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>)
3. Type \`Install from VSIX\` and select the downloaded file

${CHECKSUM_HEADING}
\`\`\`
$(checksum_in "${vsix}.sha256")
\`\`\`
EOF
}

# Only "release not found" means there is none. Any other failure must stop here: taking it for
# "none" would go on to publish a second build under a version users already have.
if ! release=$(gh release view "${tag}" --json assets,body,isDraft 2>"${work}/error"); then
  if ! grep -qx 'release not found' "${work}/error"; then
    cat "${work}/error" >&2
    echo "::error::Cannot tell whether release ${tag} exists"
    exit 1
  fi
  echo "Creating release ${tag}"
  write_checksum
  write_notes
  # gh uploads to a draft and publishes it last, so nobody sees a release without its files.
  gh release create "${tag}" "${vsix}" "${vsix}.sha256" --title "${tag}" --notes-file "${work}/notes.md" "$@"
  exit
fi

# An asset whose upload was cut off is listed too, in another state.
has_asset() {
  jq --exit-status --arg name "$1" 'any(.assets[]; .name == $name and .state == "uploaded")' <<<"${release}" >/dev/null
}
is_draft=$(jq .isDraft <<<"${release}")

# Put into ${work}/notes.md what the release's notes should say, and fail when they say it already.
# Only the checksum follows the vsix: the rest may have been edited since, or written by hand.
notes_to_correct() {
  if jq --exit-status '.body == ""' <<<"${release}" >/dev/null; then
    write_notes
    return
  fi
  jq --raw-output --arg checksum "$(checksum_in "${vsix}.sha256")" \
    '.body | sub("(?<heading>## Checksum \\(SHA-256\\)\\s+(```[^\\n]*\\n\\s*)?)([0-9a-fA-F]{64}|TODO)(?=[ \\t]*(\\r?\\n|$))"; .heading + $checksum)' <<<"${release}" >"${work}/notes.md" || exit 1
  ! jq --raw-output .body <<<"${release}" | cmp --quiet - "${work}/notes.md"
}

if [[ "${is_draft}" == false ]] && has_asset "${asset}"; then
  echo "Release ${tag} already has ${asset}: keeping it"
  gh release download "${tag}" --pattern "${asset}" --output "${vsix}" --clobber
  write_checksum
  if has_asset "${asset}.sha256"; then
    gh release download "${tag}" --pattern "${asset}.sha256" --output "${work}/published.sha256" --clobber
    if [[ "$(checksum_in "${work}/published.sha256")" != "$(checksum_in "${vsix}.sha256")" ]]; then
      echo "::error::${asset} in release ${tag} does not match its published checksum"
      exit 1
    fi
  else
    echo "Adding the missing ${asset}.sha256"
    gh release upload "${tag}" "${vsix}.sha256" --clobber
  fi
  # A run that uploaded its files and then failed to edit the notes left an older checksum there.
  if notes_to_correct; then
    echo "Correcting the checksum in the notes"
    gh release edit "${tag}" --notes-file "${work}/notes.md"
  fi
  exit
fi

echo "Completing release ${tag} with this build"
write_checksum
# Before the vsix: were this run cut off between the two, the next would find a released vsix
# beside the checksum of another build, and could only refuse it.
if has_asset "${asset}.sha256"; then
  gh release delete-asset "${tag}" "${asset}.sha256" --yes
fi
gh release upload "${tag}" "${vsix}" "${vsix}.sha256" --clobber
edits=()
if notes_to_correct; then
  edits+=(--notes-file "${work}/notes.md")
fi
if [[ "${is_draft}" == true ]]; then
  edits+=(--draft=false "$@")
fi
if [[ ${#edits[@]} -gt 0 ]]; then
  gh release edit "${tag}" "${edits[@]}"
fi
