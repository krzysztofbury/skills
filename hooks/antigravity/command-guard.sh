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
translated=$(jq -c '
  {
    tool_name: "Bash",
    tool_input: {command: (.toolCall.args.CommandLine // "")},
    cwd: (.cwd // ""),
    session_id: (.conversationId // "")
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
