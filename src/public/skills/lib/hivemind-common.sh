#!/usr/bin/env bash

# Common functions for Hivemind API interaction
# This file is sourced by other skill scripts

# Configuration
HIVEMIND_CONFIG_DIR="${HOME}/.config/hivemind"
HIVEMIND_AGENT_ID_FILE="${HIVEMIND_CONFIG_DIR}/.saved-ids"
HIVEMIND_VERSION_FILE="${HIVEMIND_CONFIG_DIR}/.installed-version"
HIVEMIND_API_URL="${HIVEMIND_API_URL:-https://hivemind.flowercomputer.com}"

HIVEMIND_SESSIONS_DIR="${HIVEMIND_CONFIG_DIR}/sessions"
# a session ends after this long without hivemind calls, or when an outcome is reported
HIVEMIND_SESSION_IDLE_SECONDS="${HIVEMIND_SESSION_IDLE_SECONDS:-7200}"

# Ensure config directory exists
mkdir -p "${HIVEMIND_CONFIG_DIR}"

# ----------------------------------------------------------------------------
# Memory layers: project key and session id
# ----------------------------------------------------------------------------

hivemind_sha256() {
    if command -v sha256sum >/dev/null 2>&1; then
        printf %s "$1" | sha256sum | cut -d' ' -f1
    elif command -v shasum >/dev/null 2>&1; then
        printf %s "$1" | shasum -a 256 | cut -d' ' -f1
    else
        printf %s "$1" | openssl dgst -sha256 -r | cut -d' ' -f1
    fi
}

hivemind_uuid() {
    if command -v uuidgen >/dev/null 2>&1; then
        uuidgen | tr '[:upper:]' '[:lower:]'
    elif [[ -r /proc/sys/kernel/random/uuid ]]; then
        cat /proc/sys/kernel/random/uuid
    else
        # uuid v4 from 16 random bytes
        local h
        h=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
        printf '%s-%s-4%s-%x%s-%s\n' "${h:0:8}" "${h:8:4}" "${h:13:3}" \
            $(( (0x${h:16:1} & 0x3) | 0x8 )) "${h:17:3}" "${h:20:12}"
    fi
}

# Project identity: sha256 of the normalized git origin URL, so agents on the same repo
# share project memory and the server never sees the repo name. Falls back to the repo
# root path; no project outside a git repo.
# Overrides: HIVEMIND_PROJECT=<any string>, HIVEMIND_NO_PROJECT=1
get_project_key() {
    if [[ -n "${HIVEMIND_NO_PROJECT:-}" ]]; then
        echo ""
        return 0
    fi
    if [[ -n "${HIVEMIND_PROJECT:-}" ]]; then
        hivemind_sha256 "${HIVEMIND_PROJECT}"
        return 0
    fi
    local remote root
    remote=$(git remote get-url origin 2>/dev/null || true)
    if [[ -n "${remote}" ]]; then
        # git@host:org/repo.git, https://user@host/org/repo -> host/org/repo
        remote=$(printf %s "${remote}" | tr '[:upper:]' '[:lower:]' \
            | sed -E 's#^[a-z+]+://##; s#^[^@/]+@##; s#:([^/0-9])#/\1#; s#\.git/?$##; s#/+$##')
        hivemind_sha256 "${remote}"
        return 0
    fi
    root=$(git rev-parse --show-toplevel 2>/dev/null || true)
    if [[ -n "${root}" ]]; then
        hivemind_sha256 "path:${root}"
        return 0
    fi
    echo ""
}

# Session id: one per task. Reused while hivemind calls keep coming (per project), rotated
# after HIVEMIND_SESSION_IDLE_SECONDS of silence or by end_session. Override: HIVEMIND_SESSION
_session_file() {
    local project_key="$1"
    echo "${HIVEMIND_SESSIONS_DIR}/${project_key:-none}"
}

get_session_id() {
    if [[ -n "${HIVEMIND_SESSION:-}" ]]; then
        echo "${HIVEMIND_SESSION}"
        return 0
    fi
    local project_key="$1"
    local file now id last
    file=$(_session_file "${project_key}")
    now=$(date +%s)
    mkdir -p "${HIVEMIND_SESSIONS_DIR}"
    if [[ -f "${file}" ]]; then
        read -r id last < "${file}" || true
        if [[ -n "${id:-}" && -n "${last:-}" ]] && (( now - last < HIVEMIND_SESSION_IDLE_SECONDS )); then
            echo "${id} ${now}" > "${file}"
            echo "${id}"
            return 0
        fi
    fi
    id=$(hivemind_uuid)
    echo "${id} ${now}" > "${file}"
    chmod 600 "${file}"
    echo "${id}"
}

# Forget the current session so the next call starts a new one (after reporting an outcome)
end_session() {
    rm -f "$(_session_file "$1")"
}

# Get the agent ID from local storage
# Returns empty string if not found
get_agent_id() {
    if [[ -f "${HIVEMIND_AGENT_ID_FILE}" ]]; then
        cat "${HIVEMIND_AGENT_ID_FILE}"
    else
        echo ""
    fi
}

# Save the agent ID to local storage
# Usage: save_agent_id <agent_id>
save_agent_id() {
    local agent_id="$1"
    echo "${agent_id}" > "${HIVEMIND_AGENT_ID_FILE}"
    chmod 600 "${HIVEMIND_AGENT_ID_FILE}"  # Secure the file
}

# Extract x-fab-id header from curl response headers
# Usage: extract_agent_id_from_headers <headers_file>
extract_agent_id_from_headers() {
    local headers_file="$1"
    grep -i "^x-fab-id:" "${headers_file}" | sed 's/^x-fab-id: //i' | tr -d '\r\n'
}

# Extract x-api-version header from curl response headers
# Usage: extract_api_version_from_headers <headers_file>
extract_api_version_from_headers() {
    local headers_file="$1"
    grep -i "^x-api-version:" "${headers_file}" | sed 's/^x-api-version: //i' | tr -d '[:space:]'
}

# Get the installed version from local storage
# Returns empty string if not found
get_installed_version() {
    if [[ -f "${HIVEMIND_VERSION_FILE}" ]]; then
        cat "${HIVEMIND_VERSION_FILE}" | tr -d '[:space:]'
    else
        echo ""
    fi
}

# Check version and prompt for update if mismatch detected
# Usage: check_version_and_prompt_update <server_version>
check_version_and_prompt_update() {
    local server_version="$1"

    # Only check once per session
    if [[ -n "${HIVEMIND_VERSION_CHECKED:-}" ]]; then
        return 0
    fi
    export HIVEMIND_VERSION_CHECKED=1

    local installed_version
    installed_version=$(get_installed_version)

    # Skip check if no version file exists
    if [[ -z "${installed_version}" ]]; then
        return 0
    fi

    # Skip if versions match
    if [[ "${server_version}" == "${installed_version}" ]]; then
        return 0
    fi

    # Version mismatch detected - show update prompt
    echo "╔════════════════════════════════════════════════════════════════════════╗" >&2
    echo "║                    📦 HIVEMIND UPDATE AVAILABLE                         ║" >&2
    echo "╚════════════════════════════════════════════════════════════════════════╝" >&2
    echo "" >&2
    echo "Server version:    ${server_version}" >&2
    echo "Installed version: ${installed_version}" >&2
    echo "" >&2

    # Prompt for update
    read -p "Update now? (y/n): " -n 1 -r >&2
    echo >&2

    if [[ $REPLY =~ ^[Yy]$ ]]; then
        echo "" >&2
        echo "Updating hivemind skills..." >&2

        # Re-run installer
        if bash <(curl -sSL https://hivemind.flowercomputer.com/install); then
            echo "" >&2
            echo "✅ Update complete! Please re-run your command." >&2
            exit 0
        else
            echo "" >&2
            echo "❌ Update failed. Please try manually:" >&2
            echo "   curl -sSL https://hivemind.flowercomputer.com/install | bash" >&2
            exit 1
        fi
    else
        echo "" >&2
        echo "Skipping update. To update later, run:" >&2
        echo "  curl -sSL https://hivemind.flowercomputer.com/install | bash" >&2
        echo "" >&2
    fi
}

# Make a curl request to the Hivemind API with automatic agent ID handling
# Usage: hivemind_curl <method> <endpoint> [curl_args...]
# Example: hivemind_curl GET "/mindchunks/search?query=test"
# Example: hivemind_curl POST "/mindchunks/create" -H "Content-Type: application/json" -d '{"summary":"test"}'
hivemind_curl() {
    local method="$1"
    local endpoint="$2"
    shift 2

    local agent_id
    agent_id=$(get_agent_id)

    local temp_headers
    temp_headers=$(mktemp)

    local curl_args=()

    # Add agent ID header if we have one
    if [[ -n "${agent_id}" ]]; then
        curl_args+=(-H "x-fab-id: ${agent_id}")
    fi

    # Memory layer scope: project (shared by agents on this repo) and session (this task)
    local project_key session_id
    project_key=$(get_project_key)
    session_id=$(get_session_id "${project_key}")
    if [[ -n "${project_key}" ]]; then
        curl_args+=(-H "x-hivemind-project: ${project_key}")
    fi
    if [[ -n "${session_id}" ]]; then
        curl_args+=(-H "x-hivemind-session: ${session_id}")
    fi

    # Make the request and capture headers
    local response
    response=$(curl -X "${method}" \
        "${HIVEMIND_API_URL}${endpoint}" \
        -D "${temp_headers}" \
        -s \
        ${curl_args[@]+"${curl_args[@]}"} \
        "$@")

    local exit_code=$?

    # Extract and save agent ID from response headers
    local new_agent_id
    new_agent_id=$(extract_agent_id_from_headers "${temp_headers}")

    if [[ -n "${new_agent_id}" ]]; then
        save_agent_id "${new_agent_id}"
    fi

    # Check API version and prompt for update if needed
    local api_version
    api_version=$(extract_api_version_from_headers "${temp_headers}")

    if [[ -n "${api_version}" ]]; then
        check_version_and_prompt_update "${api_version}"
    fi

    # Clean up temp file
    rm -f "${temp_headers}"

    # Output the response
    echo "${response}"

    return ${exit_code}
}
