#!/usr/bin/env bash
# Checks this adapter against the Intelligence Adapter Contract v1 conformance harness of the platform repository.
#
# It runs two test files. test/contract-conformance.test.ts captures a gzip request and response per case (SPE pair, ASR
# 9010 pair, truncated, not-found, unavailable, different sites, several entities, and the requests that carry the
# intent's context: one named pair, entity-limit beside a scope pair, refusals, not-found, unavailable and truncated)
# from the real server over the in-memory Episteme.
# test/context-failure-injection.test.ts runs its fault scenarios (a fault at each step of a build,
# the recoveries, graph reloads, and II MS's three attempts on a virtual clock) and records every distinct request and
# answer they produce, `unavailable` ones included; its last group then judges them. Both write the captures as harness
# fixtures into a temporary folder and run the harness CLI on them, and the second file also shows the harness rejecting
# answers that break the response schema, such as a kpVersion.generatedAt that is not a date-time. The whole of that file
# runs, not a filtered part, because the harness group judges what the scenarios before it recorded. Every name in a
# capture is fictional, and the captures are removed afterwards unless KEEP_CONTRACT_CAPTURE is set.
#
# Needs a local checkout of the platform repository. IM_INTENT_DIR is its baseline/intent folder; by default the
# checkout sits next to this repository (../im/baseline/intent). Set KEEP_CONTRACT_CAPTURE=1 to keep the fixtures.
#
# Exit 0: every captured fixture passes. Non-zero: a fixture failed, or the harness could not run.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
intent="${IM_INTENT_DIR:-$repo/../im/baseline/intent}"
harness="$intent/contracts/conformance/intelligence-adapter/v1"

if [[ ! -f "$harness/src/cli.ts" ]]; then
  echo "check-contract: no conformance harness at $harness" >&2
  echo "check-contract: set IM_INTENT_DIR to the platform checkout's baseline/intent folder" >&2
  exit 2
fi

# The harness needs its locked dependencies (ajv, ajv-formats); node_modules is git-ignored there.
if [[ ! -d "$harness/node_modules/ajv" ]]; then
  echo "check-contract: installing the harness dependencies (npm ci)"
  (cd "$harness" && npm ci --no-audit --no-fund)
fi

cd "$repo"
IM_INTENT_DIR="$(cd "$intent" && pwd)" node --test --test-reporter=spec test/contract-conformance.test.ts test/context-failure-injection.test.ts
