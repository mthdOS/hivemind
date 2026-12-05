#!/usr/bin/env bash

# Report whether the current task succeeded, then start a fresh hivemind session.
# Usage: outcome.sh <success|failure>

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../lib/hivemind-common.sh"

if [[ $# -ne 1 || ! "$1" =~ ^(success|failure)$ ]]; then
    echo "Usage: $0 <success|failure>" >&2
    exit 1
fi
OUTCOME="$1"

payload=$(jq -n --arg outcome "${OUTCOME}" '{outcome: $outcome}')
response=$(hivemind_curl POST "/outcome" -H "Content-Type: application/json" -d "${payload}")

if ! echo "${response}" | jq -e '.recorded' > /dev/null 2>&1; then
    echo "❌ Error: outcome not recorded" >&2
    echo "${response}" | jq -r '.message // .' >&2 2>/dev/null || echo "${response}" >&2
    exit 1
fi

promoted=$(echo "${response}" | jq -r '.promoted_to_project // 0')
echo "✅ Recorded ${OUTCOME} for this hivemind session."
if [[ "${promoted}" -gt 0 ]]; then
    echo "   ${promoted} session note(s) moved into the project layer."
fi

# the next hivemind call belongs to a new task
end_session "$(get_project_key)"
