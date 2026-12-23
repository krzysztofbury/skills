#!/usr/bin/env bash
set -euo pipefail

# Adapts Antigravity PreToolUse payloads for run_command to the shared Claude
# Code command guard scripts (block-dangerous.sh, confirm-external-impact.sh,
# guard-readonly-postgres.sh) and translates their decision back to
# Antigravity's hooks.json contract.

ask() {
  local reason=$1
  if command -v jq >/dev/null 2>&1; then
    jq -cn --arg reason "$reason" '{decision: "force_ask", reason: $reason}'
  else
    printf '%s\n' '{"decision":"force_ask","reason":"Hook parser unavailable; review this command manually."}'
  fi
  exit 0
}

target=${1:-}
[[ -n "$target" && "$target" != */* ]] || ask "Command guard target is missing or invalid."
command -v jq >/dev/null 2>&1 || ask "jq is required to inspect shell commands safely."

hook_path=$(readlink -f -- "${BASH_SOURCE[0]}" 2>/dev/null) || hook_path=${BASH_SOURCE[0]}
claude_hook="${hook_path%/*}/../claude/$target"
[[ -f "$claude_hook" ]] || ask "Command guard script $target is missing; review this command manually."

input=$(cat)
artifact_dir=$(jq -r '.artifactDirectoryPath // empty' <<<"$input" 2>/dev/null) || artifact_dir=""
# Why: -L follows a link that is written with a slash at its end.
while [[ "$artifact_dir" == */ || "$artifact_dir" == */. ]]; do artifact_dir=${artifact_dir%.}; artifact_dir=${artifact_dir%/}; done
if [[ "$artifact_dir" == /* && "$artifact_dir" != *:* && "$artifact_dir" != *$'\n'* ]] \
  && [[ -d "$artifact_dir" && ! -L "$artifact_dir" && -O "$artifact_dir" ]]; then
  scratch_dir="${artifact_dir%/}/scratch"
  if [[ -d "$scratch_dir" && ! -L "$scratch_dir" && -O "$scratch_dir" ]]; then
    export CLAUDE_HOOK_DISPOSABLE_ROOTS="${CLAUDE_HOOK_DISPOSABLE_ROOTS:+${CLAUDE_HOOK_DISPOSABLE_ROOTS}:}${scratch_dir}"
  fi
fi

permission_mode=""
if [[ -n "${ANTIGRAVITY_PERMISSION_MODE+x}" ]]; then
  permission_mode=$ANTIGRAVITY_PERMISSION_MODE
else
  settings_path=""
  if [[ -n "${ANTIGRAVITY_CLI_SETTINGS_PATH:-}" ]]; then
    settings_path=$ANTIGRAVITY_CLI_SETTINGS_PATH
  elif [[ -n "${ANTIGRAVITY_CLI_DIR:-}" ]]; then
    settings_path="${ANTIGRAVITY_CLI_DIR%/}/settings.json"
  elif [[ -n "${HOME:-}" ]]; then
    settings_path="${HOME%/}/.gemini/antigravity-cli/settings.json"
  fi
  if [[ -n "$settings_path" && -f "$settings_path" && ! -L "$settings_path" && -r "$settings_path" ]]; then
    permission_mode=$(
      jq -r 'if type == "object" and .agentMode == "auto" and .toolPermission != "strict" then "auto" else "" end' \
        "$settings_path" 2>/dev/null || true
    )
  fi
fi

if [[ -n "${ANTIGRAVITY_HOOK_AUTO_DEFER+x}" ]]; then
  export CLAUDE_HOOK_AUTO_DEFER="$ANTIGRAVITY_HOOK_AUTO_DEFER"
elif [[ -z "${CLAUDE_HOOK_AUTO_DEFER+x}" ]]; then
  defer_file=""
  if [[ -n "${XDG_CONFIG_HOME:-}" ]]; then
    defer_file="${XDG_CONFIG_HOME%/}/claude-hooks/auto-defer"
  elif [[ -n "${HOME:-}" ]]; then
    defer_file="${HOME%/}/.config/claude-hooks/auto-defer"
  fi
  if [[ -n "$defer_file" && -f "$defer_file" && ! -L "$defer_file" && -O "$defer_file" && -r "$defer_file" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line#"${line%%[![:space:]]*}"}"
      line="${line%"${line##*[![:space:]]}"}"
      [[ -z "$line" || "$line" == \#* ]] && continue
      export CLAUDE_HOOK_AUTO_DEFER="$line"
      break
    done <"$defer_file"
  fi
fi

translated=$(jq -c --arg permission_mode "$permission_mode" '
  {
    tool_name: "Bash",
    tool_input: {command: (.toolCall.args.CommandLine // "")},
    cwd: (.cwd // ""),
    session_id: (.conversationId // ""),
    permission_mode: $permission_mode
  }
' <<<"$input" 2>/dev/null) || ask "Could not parse the command hook payload."

response=$(bash "$claude_hook" <<<"$translated") || ask "Command guard $target failed; review this command manually."
if [[ -z "${response//[[:space:]]/}" ]]; then
  printf '%s\n' '{"decision":"allow"}'
  exit 0
fi

decision=$(jq -r '.hookSpecificOutput.permissionDecision // empty' <<<"$response" 2>/dev/null) || ask "Could not parse command guard decision."
reason=$(jq -r '.hookSpecificOutput.permissionDecisionReason // empty' <<<"$response" 2>/dev/null) || reason=""
case "$decision" in
  deny)
    jq -cn --arg reason "${reason:-Command blocked by safety guard.}" '{decision: "deny", reason: $reason}'
    ;;
  ask)
    jq -cn --arg reason "${reason:-Command requires confirmation.}" '{decision: "force_ask", reason: $reason}'
    ;;
  allow)
    printf '%s\n' '{"decision":"allow"}'
    ;;
  *)
    ask "${reason:-Unrecognized decision from command guard $target; review manually.}"
    ;;
esac
