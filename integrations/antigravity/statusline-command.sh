#!/usr/bin/env bash
# Render Antigravity CLI's live session data. No credentials or network. The
# only state is the account's quota windows, as reported by Antigravity, kept
# so every session of this config directory shows them, including one that has
# not had a reply yet.
# One jq call and no `set -e`: Antigravity re-runs this on state changes with a
# 300 ms throttle and 5 s timeout, and disables a script after 30 consecutive
# failures, so keep it fast and total.
set -uo pipefail
set -f
input=$(cat)

blue='\033[38;2;0;153;255m'
green='\033[38;2;0;175;80m'
red='\033[38;2;255;85;85m'
yellow='\033[38;2;230;200;0m'
dim='\033[2m'
reset='\033[0m'

store="${ANTIGRAVITY_CONFIG_DIR:-${HOME:-}/.gemini/config}/cache/statusline-quotas.json"
stored='{}'
[[ -r "$store" ]] && stored=$(<"$store")

# Line 1: session fields (unit-separator delimited).
# Line 2: normalized quota cache JSON (single line).
# Lines 3+: quota rows (label, used_pct, reset_label; unit-separator delimited).
parsed=$(jq -r --arg stored "$stored" '
  def pct: if type == "number" then floor else null end;
  def text: tostring | gsub("[\u0000-\u001f\u007f]"; " ");
  def clamp_pct: if . < 0 then 0 elif . > 100 then 100 else . end;
  def fmt_tokens:
    if (type != "number") or (. < 0) then ""
    elif . < 1000 then (floor | tostring)
    elif . < 9950 then
      (((. / 100) | round) as $t
        | if ($t % 10) == 0 then "\($t / 10 | floor)k"
          else "\($t / 10 | floor).\($t % 10)k" end)
    elif . < 999500 then "\((. / 1000) | round)k"
    else
      (((. / 100000) | round) as $t
        | if ($t % 10) == 0 then "\($t / 10 | floor)M"
          else "\($t / 10 | floor).\($t % 10)M" end)
    end;
  def fmt_cost($est):
    if (type != "number") or (. < 0) then ""
    else
      (if $est == true then "~" else "" end) as $prefix
      | if . > 0 and . < 0.005 then "\($prefix)<$0.01"
        else
          ((. * 100) | round) as $cents
          | ($cents / 100 | floor) as $dollars
          | ($cents % 100) as $rem
          | "\($prefix)$\($dollars).\(if $rem < 10 then "0\($rem)" else "\($rem)" end)"
        end
    end;
  def parse_iso:
    if type == "string" then
      (sub("\\.[0-9]+Z$"; "Z") | try fromdateiso8601 catch null)
    else null end;
  def reset_at:
    if type == "number" then
      (if (localtime | strflocaltime("%F")) == (now | localtime | strflocaltime("%F"))
       then strflocaltime("%H:%M") else strflocaltime("%a %H:%M") end)
    else "" end;
  def stored_quota:
    select(type == "object" and (.used_percentage | type) == "number"
      and (.resets_at | type) == "number" and .resets_at > now)
    | {used_percentage: (.used_percentage | floor | clamp_pct), resets_at};
  def live_quota:
    select(type == "object" and .disabled != true and (.remaining_fraction | type) == "number")
    | (((1 - .remaining_fraction) * 100 + 1e-9) | floor | clamp_pct) as $used
    | ((.reset_time | parse_iso)
       // (if (.reset_in_seconds | type) == "number" and .reset_in_seconds > 0
           then (now + .reset_in_seconds | floor) else null end)) as $resets
    | {used_percentage: $used, resets_at: $resets};
  def bucket_order:
    [ (if test("-5h$") then 0 elif test("-weekly$") then 1 else 2 end),
      (if startswith("gemini-") then 0 else 1 end),
      . ];
  # Sessions report at different times: a later window wins, and usage only
  # grows within a window, so an idle session cannot roll the numbers back.
  def merge_quotas($prev):
    (if type == "object" then . else {} end) as $live
    | ($prev | if type == "object" then . else {} end) as $old
    | ([ ($old | keys[]), ($live | keys[]) ] | unique | sort_by(bucket_order)) as $keys
    | reduce $keys[] as $name ({};
        if ($live[$name]? | type) == "object" and $live[$name].disabled == true then .
        else
          ([ ($old[$name]? | stored_quota), ($live[$name]? | live_quota) ]
            | max_by([(.resets_at // -1), .used_percentage])) as $window
          | if $window then .[$name] = $window else . end
        end);
  if type != "object" then error("not an object") else . end
  | (.quota | merge_quotas(try ($stored | fromjson) catch {})) as $quotas
  | (.model | if type == "object" then . else {} end) as $model
  | (.workspace | if type == "object" then . else {} end) as $workspace
  | (.context_window | if type == "object" then . else {} end) as $ctx
  | (.cost | if type == "object" then . else {} end) as $cost
  | (.vcs | if type == "object" then . else {} end) as $vcs
  | (($model.display_name | select(type == "string" and length > 0))
     // ($model.id | select(type == "string" and length > 0))
     // "Antigravity" | text) as $model_name
  | ($model.effort // "" | text) as $effort_raw
  | (if ($effort_raw | length) > 0
        and (($model_name | ascii_downcase) | contains("(\($effort_raw | ascii_downcase))") | not)
     then $effort_raw else "" end) as $effort
  | ($ctx.total_input_tokens | if type == "number" and . >= 0 then floor else 0 end) as $in_raw
  | ($ctx.total_output_tokens | if type == "number" and . >= 0 then floor else 0 end) as $out_raw
  | (if ($in_raw + $out_raw) > 0 then "\($in_raw | fmt_tokens) in / \($out_raw | fmt_tokens) out" else "" end) as $tokens
  | (
      [ $model_name,
        ($workspace.current_dir // .cwd // "" | text),
        ($ctx.used_percentage | pct // 0),
        $tokens,
        ($cost.total_usd | fmt_cost($cost.estimated)),
        ($vcs.branch // "" | text),
        (if $vcs.dirty == true then "1" else "0" end),
        $effort,
        (.cycle_mode // "" | text),
        (.task_count | if type == "number" and . > 0 then floor else 0 end)
      ] | map(tostring) | join("\u001f")
    ),
    (
      $quotas | with_entries(select((.value.resets_at | type) == "number" and .value.resets_at > now)) | tojson
    ),
    (
      $quotas | to_entries | sort_by(.key | bucket_order)[]
      | [ (.key | gsub("-"; " ") | text),
          (.value.used_percentage | tostring),
          (.value.resets_at | reset_at)
        ] | join("\u001f")
    )
' <<<"$input" 2>/dev/null) || parsed=''

if [[ -z "$parsed" ]]; then
  printf 'Antigravity\n'
  exit 0
fi

session_line=''
limits='{}'
quota_lines=()
line_no=0
while IFS= read -r line; do
  if (( line_no == 0 )); then
    session_line=$line
  elif (( line_no == 1 )); then
    limits=$line
  else
    quota_lines+=("$line")
  fi
  line_no=$(( line_no + 1 ))
done <<<"$parsed"

IFS=$'\x1f' read -r model cwd pct tokens cost branch dirty effort mode task_count <<<"$session_line"
# Only plain integers may reach (( )), where bash would evaluate anything else.
for name in pct task_count; do
  [[ ${!name} =~ ^-?[0-9]+$ ]] || printf -v "$name" 0
done

color_for_pct() {
  if (( $1 >= 90 )); then printf '%b' "$red"
  elif (( $1 >= 70 )); then printf '%b' "$yellow"
  else printf '%b' "$green"; fi
}
bar() {
  local val=$1 filled empty i
  (( val < 0 )) && val=0
  (( val > 100 )) && val=100
  filled=$(( val / 10 ))
  empty=$(( 10 - filled ))
  color_for_pct "$val"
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
[[ -z "$tokens" ]] || printf ' | %s' "$tokens"
[[ -z "$cost" ]] || printf ' | %s' "$cost"
if [[ -n "$cwd" ]]; then
  dir_name=${cwd##*/}
  [[ -n "$dir_name" ]] || dir_name=$cwd
  printf ' | %s' "$dir_name"
  if [[ -z "$branch" ]]; then
    branch=$(git -C "$cwd" --no-optional-locks symbolic-ref --short HEAD 2>/dev/null \
      || git -C "$cwd" --no-optional-locks rev-parse --short HEAD 2>/dev/null || true)
  fi
  if [[ -n "$branch" ]]; then
    if [[ "$dirty" == "1" ]]; then
      printf ' (%s*)' "$branch"
    else
      printf ' (%s)' "$branch"
    fi
  fi
fi
[[ -z "$effort" ]] || printf ' | effort %s' "$effort"
[[ -z "$mode" ]] || printf ' | mode %s' "$mode"
if (( task_count == 1 )); then
  printf ' | 1 task'
elif (( task_count > 1 )); then
  printf ' | %s tasks' "$task_count"
fi

# All quotas share one second row so the status line stays two rows tall.
separator=$'\n'
for qline in "${quota_lines[@]+"${quota_lines[@]}"}"; do
  IFS=$'\x1f' read -r qlabel qused qreset <<<"$qline"
  [[ "$qused" =~ ^[0-9]+$ ]] || continue
  printf '%s' "$separator"
  quota "$qlabel" "$qused" "$qreset"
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
