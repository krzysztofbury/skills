#!/usr/bin/env bash
# Render Claude's live session data. No credentials or network. The only state
# is the account's rate limits, as reported by Claude, kept so every session of
# this config directory shows them, including one that has not had a reply yet,
# with each session's last reading so an unchanged one is not taken as news.
# One jq call and no `set -e`: Claude Code re-runs this after every message and
# cancels slow runs, and a failed run blanks the row, so keep it fast and total.
set -uo pipefail
set -f
input=$(cat)

blue='\033[38;2;0;153;255m'
green='\033[38;2;0;175;80m'
red='\033[38;2;255;85;85m'
yellow='\033[38;2;230;200;0m'
dim='\033[2m'
reset='\033[0m'

store="${CLAUDE_CONFIG_DIR:-${HOME:-}/.claude}/cache/statusline-rate-limits.json"
stored='{}'
source=/dev/null
[[ -r "$store" ]] && stored=$(<"$store") && source=$store

# Unit separator keeps empty fields in place, unlike tabs under `read`. The
# store goes in as a file, not an argument, so its size can never hit the
# kernel's per-argument limit and stop jq before it can prune the store.
fields=$(jq -r --rawfile stored "$source" '
  def pct: if type == "number" then floor else null end;
  def text: tostring | gsub("[\u0000-\u001f\u007f]"; " ");
  def reset_at:
    if type == "number" then
      (if (localtime | strflocaltime("%F")) == (now | localtime | strflocaltime("%F"))
       then strflocaltime("%H:%M") else strflocaltime("%a %H:%M") end)
    else null end;
  def windows: "five_hour", "seven_day", "spend_limit";
  def quota: select(type == "object" and (.used_percentage | type) == "number")
    | {used_percentage, resets_at};
  def quotas: . as $source | reduce windows as $name ({};
      ([ $source[$name]? | quota ] | first) as $window
      | if $window then .[$name] = $window else . end);
  # A session keeps reporting the numbers of its last reply until it replies
  # again, so a reading is news only when it differs, in usage or window, from
  # what that session reported last time. Within one window the latest news
  # wins, even when it is lower (a limit reset); a stale reading never does.
  # Without a session id, usage is assumed to only grow within a window and
  # the higher wins. The most recent sessions with news are remembered until
  # their windows reset.
  def sessions_kept: 200;
  def rate_limits($saved; $session):
    ($saved | quotas | map_values(select((.resets_at | type) == "number" and .resets_at > now))) as $kept
    | (($saved.sessions? | objects) // {}) as $sessions
    | (if $session then ($sessions[$session].last? | objects) // null else null end) as $before
    | quotas as $live
    | (reduce windows as $name ({};
        $live[$name] as $new | $kept[$name] as $old
        | (if $new == null then $old
           elif $old == null then $new
           elif $new.resets_at != $old.resets_at then [$old, $new] | max_by(.resets_at)
           elif $session == null then [$old, $new] | max_by(.used_percentage)
           elif $before != null and $before[$name] == [$new.used_percentage, $new.resets_at] then $old
           else $new end) as $window
        | if $window then .[$name] = $window else . end)) as $limits
    | ($live | map_values([.used_percentage, .resets_at])) as $last
    | ($sessions
       | if $session and ($live | length) > 0 and $before != $last
         then del(.[$session]) + {($session): {
           until: ([$live[] | .resets_at | numbers] | max // 0), $last }}
         else . end
       | map_values(select((.until? | type) == "number" and .until > now))
       | to_entries | .[-sessions_kept:] | from_entries) as $seen
    | $limits + (if ($seen | length) > 0 then {sessions: $seen} else {} end);
  if type != "object" then error("not an object") else . end
  | (.session_id | if type == "string" and test("^[A-Za-z0-9_-]{1,128}\\z") then . else null end) as $session
  | (.rate_limits | rate_limits(try ($stored | fromjson | objects) catch {} // {}; $session)) as $limits
  | [ (.model.display_name // "Claude" | text),
      (.workspace.current_dir // .cwd // "" | text),
      (.context_window.used_percentage | pct // 0),
      (.cost.total_duration_ms | pct // 0),
      (.effort.level // "" | text),
      (if .thinking.enabled == true then "on" elif .thinking.enabled == false then "off" else "unknown" end),
      (["five_hour", "seven_day", "spend_limit"][]
        | ($limits[.] // {}) as $w
        | (($w.used_percentage | pct) // ""), (($w.resets_at | reset_at) // "")),
      ($limits | tojson)
    ] | map(tostring) | join("\u001f")
' <<<"$input" 2>/dev/null) || fields=''
if [[ -z "$fields" ]]; then
  printf 'Claude\n'
  exit 0
fi
IFS=$'\x1f' read -r model cwd pct duration_ms effort thinking \
  five_used five_reset week_used week_reset spend_used spend_reset limits <<<"$fields"
# Only plain integers may reach (( )), where bash would evaluate anything else.
for name in pct duration_ms five_used week_used spend_used; do
  [[ ${!name} =~ ^-?[0-9]+$ || ( $name == *_used && -z ${!name} ) ]] || printf -v "$name" 0
done

color_for_pct() {
  if (( $1 >= 90 )); then printf '%b' "$red"
  elif (( $1 >= 70 )); then printf '%b' "$yellow"
  else printf '%b' "$green"; fi
}
bar() {
  local pct=$1 filled empty i
  (( pct < 0 )) && pct=0
  (( pct > 100 )) && pct=100
  filled=$(( pct / 10 ))
  empty=$(( 10 - filled ))
  color_for_pct "$pct"
  for ((i=0; i<filled; i++)); do printf '●'; done
  printf '%b' "$dim"
  for ((i=0; i<empty; i++)); do printf '○'; done
  printf '%b' "$reset"
}
quota() {
  local label=$1 used=$2 resets=$3
  printf '%s ' "$label"
  bar "$used"
  printf ' %s%%' "$used"
  [[ -z "$resets" ]] || printf ' resets %s' "$resets"
}

printf '%b%s%b | ' "$blue" "$model" "$reset"
color_for_pct "$pct"
printf '%s%%%b' "$pct" "$reset"
if [[ -n "$cwd" ]]; then
  printf ' | %s' "${cwd##*/}"
  branch=$(git -C "$cwd" --no-optional-locks symbolic-ref --short HEAD 2>/dev/null || true)
  [[ -z "$branch" ]] || printf ' (%s)' "$branch"
fi
(( duration_ms <= 0 )) || printf ' | %sm' "$(( duration_ms / 60000 ))"
[[ -z "$effort" ]] || printf ' | effort %s' "$effort"
printf ' | thinking %s' "$thinking"

# All quotas share one second row so the status line stays two rows tall.
separator=$'\n'
for window in five week spend; do
  case "$window" in
    five) label=current used=$five_used resets=$five_reset ;;
    week) label=weekly used=$week_used resets=$week_reset ;;
    spend) label=spend used=$spend_used resets=$spend_reset ;;
  esac
  [[ -n "$used" ]] || continue
  printf '%s' "$separator"
  quota "$label" "$used" "$resets"
  separator=' | '
done
printf '\n'

# Rename into place so a concurrent session never reads a partial file.
if [[ "$limits" != "$stored" ]]; then
  (
    umask 077
    mkdir -p "${store%/*}" && printf '%s' "$limits" >"$store.$$" && mv -f "$store.$$" "$store"
  ) 2>/dev/null || rm -f "$store.$$" 2>/dev/null
fi
exit 0
