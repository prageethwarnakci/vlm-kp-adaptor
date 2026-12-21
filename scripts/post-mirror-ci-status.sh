#!/usr/bin/env bash
#
# Posts the `mirror-ci` commit status to the source repository.
#
# CI runs in the mirror repository and is switched off for good in the source. The mirror holds one snapshot
# commit per branch with its own SHA (scripts/mirror-to-ci-repo.sh), and that commit's message ends
# with `Source-Commit: <sha of the source commit>`. This script reads that trailer from the commit
# checked out in the current directory (HEAD) and writes the status to that commit in the source, so it
# shows on the pull request there, and `gh pr checks` and the merge rule read it
# unchanged. No SHA is taken from the environment: the status can only go to the commit the
# snapshot names. ci.yml runs this from two mirror-only jobs:
#   post-mirror-ci-status.sh pending   at the start of the run
#   post-mirror-ci-status.sh final     after the other jobs, with their results in RESULT_*
#
# Environment:
#   GH_TOKEN     token that can write commit statuses on SOURCE_REPO (the SOURCE_STATUS_TOKEN secret)
#   SOURCE_REPO  owner/name of the repository the status goes to
#   RUN_URL      link to the mirror run; shown as the status's Details link
#   RESULT_CHECK, RESULT_CHART
#                final only: the result of each of the two CI jobs (`needs.<job>.result`):
#                check (type-check and unit tests) and chart-lint (Helm lint and render checks)
#
# The results are two named variables and not one list, so a job that did not report cannot hide
# behind the others. The state of the final status: success only when both are `success`;
# failure when any is `failure` (even next to a cancelled one); error otherwise (cancelled,
# skipped, empty, not reported, or a word this script does not know). It never reports success for
# something it could not read.
#
# Tested by test/mirror-ci-status.test.ts (real git, a `gh` stub; no network).

set -euo pipefail

CONTEXT="mirror-ci"

mode="${1:-}"
case "$mode" in
  pending | final) ;;
  *)
    echo "usage: post-mirror-ci-status.sh pending|final" >&2
    exit 2
    ;;
esac

: "${GH_TOKEN:?the SOURCE_STATUS_TOKEN secret is not set, so the ${CONTEXT} status cannot be posted to the source repository}"
: "${SOURCE_REPO:?SOURCE_REPO is not set}"
: "${RUN_URL:?RUN_URL is not set}"

# The source commit: the one Source-Commit trailer of the checked-out snapshot's message. It goes into
# an API path, so it must be exactly a lower-case 40-character hash, and there must be exactly one.
message="$(git log -1 --format=%B HEAD 2>/dev/null)" || {
  echo "Cannot read the Source-Commit trailer: this directory has no checked-out commit." >&2
  exit 1
}
trailers="$(printf '%s\n' "$message" | grep -c '^Source-Commit:' || true)"
SHA="$(printf '%s\n' "$message" | sed -n 's/^Source-Commit: \([0-9a-f]\{40\}\)$/\1/p')"
if [ "$trailers" != "1" ] || ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "The checked-out commit needs exactly one 'Source-Commit: <40 hex characters>' line in its message (found ${trailers})." >&2
  exit 1
fi

# This goes into an API path too: accept only what an owner/name looks like.
if ! [[ "$SOURCE_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "SOURCE_REPO is not of the form owner/name." >&2
  exit 1
fi
owner="${SOURCE_REPO%%/*}"
name="${SOURCE_REPO#*/}"
if [ "$owner" = "." ] || [ "$owner" = ".." ] || [ "$name" = "." ] || [ "$name" = ".." ]; then
  echo "SOURCE_REPO is not of the form owner/name." >&2
  exit 1
fi

if [ "$mode" = "pending" ]; then
  state="pending"
  description="CI is running in the mirror repository"
else
  saw_failure=false
  all_success=true
  none_reported=true
  for name in RESULT_CHECK RESULT_CHART; do
    result="${!name:-}"
    if [ -n "$result" ]; then
      none_reported=false
    fi
    case "$result" in
      success) ;;
      failure)
        saw_failure=true
        all_success=false
        ;;
      *) all_success=false ;;
    esac
  done
  if [ "$saw_failure" = true ]; then
    state="failure"
    description="CI failed in the mirror repository"
  elif [ "$all_success" = true ]; then
    state="success"
    description="CI passed in the mirror repository"
  elif [ "$none_reported" = true ]; then
    state="error"
    description="CI reported no job results from the mirror repository"
  else
    state="error"
    description="CI did not complete in the mirror repository (a job was cancelled, skipped or not reported)"
  fi
fi

gh api --method POST "repos/${SOURCE_REPO}/statuses/${SHA}" \
  -f state="$state" \
  -f context="$CONTEXT" \
  -f description="${description:0:140}" \
  -f target_url="$RUN_URL"
