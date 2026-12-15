#!/usr/bin/env bash
set -euo pipefail

# Refuses edit_file and write_file calls that add em or en dashes (U+2014,
# U+2013): content the user authors uses plain hyphens only. Only dashes the
# call adds count, so editing text that already holds dashes still works.

allow() {
  printf '%s\n' '{"decision":"allow"}'
  exit 0
}

command -v jq >/dev/null 2>&1 || allow
input=$(cat)
tool_name=$(jq -r '.toolCall.name // empty' <<<"$input" 2>/dev/null) || allow

added=$(jq -r '
  def dashes: if type == "string" then [scan("[\u2013\u2014]")] | length else 0 end;
  (.toolCall.args // {}) as $a
  | if .toolCall.name == "write_file" then
      ($a.Content | dashes)
    elif .toolCall.name == "edit_file" then
      if ($a.Edits | type) == "array" then
        [$a.Edits[] | (.Replacement | dashes) - (.Target | dashes)] | add // 0
      else
        ($a.Replacement | dashes) - ($a.Target | dashes)
      end
    else
      0
    end
' <<<"$input" 2>/dev/null) || allow
[[ "$added" =~ ^-?[0-9]+$ ]] || allow

if [[ "$tool_name" == write_file ]]; then
  append=$(jq -r '.toolCall.args.Append // false' <<<"$input" 2>/dev/null) || append=false
  if [[ "$append" != true ]]; then
    file=$(jq -r '.toolCall.args.Path // empty' <<<"$input" 2>/dev/null) || file=""
    if [[ -n "$file" && -f "$file" && -r "$file" ]]; then
      existing=$(jq -Rrs '[scan("[\u2013\u2014]")] | length' -- "$file" 2>/dev/null) || existing=0
      [[ "$existing" =~ ^[0-9]+$ ]] || existing=0
      added=$(( added - existing ))
    fi
  fi
fi

(( added > 0 )) || allow

jq -cn --arg n "$added" '{
  decision: "deny",
  reason: ("This change adds " + $n + " em/en dash(es) (U+2014, U+2013). Use a plain hyphen (-) instead and retry. If the file itself needs the character, write it in the escape syntax of the file (such as \\u2014 in JSON or JavaScript source), never as an escape in a REPL or code-mode script, which the safety check refuses; or ask the user.")
}'
