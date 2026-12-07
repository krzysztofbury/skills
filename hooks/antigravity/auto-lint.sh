#!/usr/bin/env bash
set -euo pipefail

# PostToolUse lint hook for Antigravity edit_file and write_file calls.
# Reports lint/format findings only; never rewrites user files.

noop() {
  printf '{}\n'
  exit 0
}

command -v jq >/dev/null 2>&1 || noop
input=$(cat)

# Skip if the tool call itself errored.
tool_error=$(jq -r '.error // empty' <<<"$input" 2>/dev/null) || noop
[[ -z "$tool_error" ]] || noop

file_path=$(jq -r '.toolCall.args.Path // empty' <<<"$input" 2>/dev/null) || noop
[[ -n "$file_path" && -f "$file_path" ]] || noop

findings=""
record() {
  local output=$1
  [[ -n "$output" ]] || return 0
  if [[ -n "$findings" ]]; then
    findings+=$'\n'"$output"
  else
    findings=$output
  fi
}

case "$file_path" in
  *.py)
    if command -v ruff >/dev/null 2>&1; then
      output=$(ruff format --check "$file_path" 2>&1) || record "$output"
      output=$(ruff check "$file_path" 2>&1) || record "$output"
    fi
    ;;
  *.sql)
    if command -v sqlfluff >/dev/null 2>&1; then
      output=$(sqlfluff lint "$file_path" 2>&1) || record "$output"
    fi
    ;;
  *.sh)
    if command -v shellcheck >/dev/null 2>&1; then
      output=$(shellcheck "$file_path" 2>&1) || record "$output"
    fi
    ;;
esac

if [[ -n "$findings" ]]; then
  jq -cn --arg path "$file_path" --arg findings "$findings" '{
    overwriteResult: ("Updated " + $path + ".\n\nLint findings:\n" + $findings)
  }'
  exit 0
fi

noop
