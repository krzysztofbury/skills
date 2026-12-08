#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: agent-merge PR [--repo OWNER/NAME] [--head SHA [--update]] [--union PATH]... [--dry-run]

Squash-merges one pull request of the repository (never a fork's) under rules
that require an up-to-date branch, passing checks and signed commits:

  1. Reads the pull request with gh, parsing stdout only.
  2. BEHIND: runs 'gh pr update-branch' (GitHub writes and signs the merge)
     and accepts the new head only if GitHub committed and signed it, its
     parents are the old head and the base tip, and its tree is what
     'git merge-tree --write-tree' makes of them. DIRTY: merges the base into the head in a private worktree,
     resolves conflicts only in union files by keeping both sides (the
     head's first), requires 'git log -1 --format=%G?' to print G, and
     pushes. It never rebases or force-pushes.
  3. Waits for every workflow run on the head: 'gh run watch ID --exit-status'.
  4. Stops if the head moved while it waited.
  5. Merges: 'gh pr merge PR --squash --match-head-commit SHA --delete-branch'.

Options:
  --repo OWNER/NAME  Repository (default: the one gh infers from the directory).
  --head SHA         Merge only SHA, the reviewed head. A pull request that is
                     behind or conflicts stops with "UPDATE:" instead.
  --update           With --head: bring that head up to date as in step 2 and
                     merge only the update commit this run made.
  --union PATH       Resolve this file's conflicts by keeping both sides.
                     Repeatable; replaces the default, CHANGELOG.md.
  --dry-run          Report the plan; push, update and merge nothing.

BEHIND and DIRTY need the current directory inside a clone with a remote
for the repository, and git 2.38 or newer. The merge stops when the pull request changes a .gitattributes
file or a path both sides changed has a merge attribute.

A run passes when it concludes success, skipped or neutral. Exits 0 when
the pull request merged, or with --dry-run when no failed run, update or
conflict would stop it (runs still in progress are listed); 1 when
it stopped; 2 on bad usage. AGENT_MERGE_POLL_SECONDS (default 10) and
AGENT_MERGE_WAIT_SECONDS (default 600) bound the waits for GitHub to settle
the merge state, head and runs.
EOF
}

pr=
expected_head=
dry_run=0
update=0
union=()
repo_args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo|--head|--union)
      [[ $# -ge 2 && -n "$2" ]] || { usage >&2; exit 2; }
      case "$1" in
        --repo) repo_args=(--repo "$2") ;;
        --head) expected_head=$2 ;;
        --union) union+=("$2") ;;
      esac
      shift 2
      ;;
    --update) update=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      [[ -z "$pr" && "$1" =~ ^[1-9][0-9]*$ ]] || { usage >&2; exit 2; }
      pr=$1
      shift
      ;;
  esac
done
[[ -n "$pr" ]] || { usage >&2; exit 2; }
[[ -z "$expected_head" || "$expected_head" =~ ^[0-9a-f]{40}$ ]] || { printf 'agent-merge: --head needs a full 40-character SHA\n' >&2; exit 2; }
(( ! update )) || [[ -n "$expected_head" ]] || { printf 'agent-merge: --update needs --head\n' >&2; exit 2; }
[[ ${#union[@]} -gt 0 ]] || union=(CHANGELOG.md)
poll=${AGENT_MERGE_POLL_SECONDS:-10}
wait_limit=${AGENT_MERGE_WAIT_SECONDS:-600}
[[ "$poll" =~ ^[0-9]+$ && "$wait_limit" =~ ^[0-9]+$ ]] || { usage >&2; exit 2; }
attempts=$(( poll > 0 ? wait_limit / poll + 1 : 3 ))
api_args=()
export GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 NO_COLOR=1

work=$(mktemp -d "${TMPDIR:-/tmp}/agent-merge.XXXXXXXX")
top=
worktree=

say() { printf 'agent-merge: %s\n' "$*" >&2; }
stop() { say "$*"; exit 1; }

# Removes only this run's worktree; a second try also takes a locked one.
remove_worktree() {
  [[ -n "$worktree" ]] || return 0
  git -C "$worktree" merge --abort >/dev/null 2>&1 || true
  if git -C "$top" worktree remove --force "$worktree" >/dev/null 2>&1 \
    || git -C "$top" worktree remove --force --force "$worktree" >/dev/null 2>&1; then
    worktree=
    return 0
  fi
  return 1
}

# shellcheck disable=SC2317,SC2329  # invoked through trap
cleanup() {
  local status=$?
  trap - EXIT
  if remove_worktree; then
    rm -rf -- "$work"
  else
    say "Worktree retained, remove it with: git worktree remove --force $worktree"
    find "$work" -mindepth 1 -maxdepth 1 ! -name worktree -exec rm -rf -- {} +
    [[ "$status" -ne 0 ]] || status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Why: gh prints hints and notices on stderr; only stdout is ever parsed.
gh_read() {
  local output
  if ! output=$(gh "$@" 2>"$work/gh.stderr"); then
    cat "$work/gh.stderr" >&2
    return 1
  fi
  printf '%s\n' "$output"
}

read_pr() {
  local line
  line=$(gh_read pr view "$pr" ${repo_args[@]+"${repo_args[@]}"} \
    --json headRefOid,mergeStateStatus,baseRefName,headRefName,state,isCrossRepository,url \
    --jq '[.headRefOid, .mergeStateStatus, .baseRefName, .headRefName, .state, (.isCrossRepository | tostring), .url] | @tsv') \
    || stop "cannot read pull request #$pr"
  IFS=$'\t' read -r head merge_state base_ref head_ref pr_state cross_repo pr_url <<<"$line"
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || stop "gh returned no head SHA for #$pr: $line"
}

# Why: an explicit --repo keeps gh pr merge --delete-branch away from the
# caller's local branches and checkout.
pin_repository() {
  local rest host
  rest=${pr_url#*://}
  host=${rest%%/*}
  rest=${rest#*/}
  slug=${rest%/pull/*}
  [[ "$slug" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || stop "cannot read the repository from $pr_url"
  if [[ "$host" == github.com ]]; then
    repo_args=(--repo "$slug")
  else
    repo_args=(--repo "$host/$slug")
    api_args=(--hostname "$host")
  fi
}

read_settled_pr() {
  local try=1
  read_pr
  while [[ "$pr_state" == OPEN && "$merge_state" == UNKNOWN ]] && (( try < attempts )); do
    sleep "$poll"
    try=$((try + 1))
    read_pr
  done
}

wait_for_head() {
  local want=$1 try=1
  read_pr
  while [[ "$head" != "$want" ]] && (( try < attempts )); do
    sleep "$poll"
    try=$((try + 1))
    read_pr
  done
  [[ "$head" == "$want" ]] || stop "#$pr head is $head, expected $want"
}

wait_for_new_head() {
  local old=$1 try=1
  read_pr
  while [[ "$head" == "$old" ]] && (( try < attempts )); do
    sleep "$poll"
    try=$((try + 1))
    read_pr
  done
  [[ "$head" != "$old" ]] || stop "#$pr head is still $old after gh pr update-branch"
}

update_allowed() {
  [[ -z "$expected_head" ]] || (( update )) \
    || stop "UPDATE: #$pr $1 $base_ref, so the reviewed head $expected_head cannot merge as it is. Update the branch and review again, or rerun with --update to merge only this run's update of it."
}

update_branch() {
  if (( dry_run )); then
    printf 'Would run gh pr update-branch %s (#%s is behind %s), then wait for checks on the new head and merge it.\n' "$pr" "$pr" "$base_ref"
    exit 0
  fi
  top=$(git rev-parse --show-toplevel 2>/dev/null) || stop "#$pr is behind $base_ref; run agent-merge inside a clone of the repository so it can check GitHub's update"
  local remote old=$head output tip parents expected tree committer
  find_remote
  output=$(gh_read pr update-branch "$pr" "${repo_args[@]}") || stop "gh pr update-branch $pr failed"
  output+=$(cat "$work/gh.stderr")
  printf '%s\n' "$output" >&2
  if grep -qi 'already up-to-date' <<<"$output"; then
    read_settled_pr
    [[ "$head" == "$old" ]] || stop "#$pr head moved from $old to $head before GitHub could update it; not merged"
    [[ "$merge_state" != BEHIND ]] || stop "gh pr update-branch found #$pr up to date, but GitHub still reports it BEHIND; try again"
    return 0
  fi
  wait_for_new_head "$old"
  git -C "$top" fetch --quiet --no-tags "$remote" \
    "+refs/heads/$base_ref:refs/remotes/$remote/$base_ref" \
    "+refs/heads/$head_ref:refs/remotes/$remote/$head_ref" >&2 || stop "git fetch $remote failed"
  [[ "$(git -C "$top" rev-parse "refs/remotes/$remote/$head_ref")" == "$head" ]] \
    || stop "$remote/$head_ref is not #$pr's head $head; the head moved again"
  tip=$(git -C "$top" rev-parse "refs/remotes/$remote/$base_ref")
  parents=$(git -C "$top" rev-list --parents -n 1 "$head")
  parents=${parents#* }
  [[ "$parents" == "$old $tip" ]] \
    || stop "the new head $head is not the update merge of $old and $base_ref at $tip (its parents: $parents); not merged"
  expected=$(git -C "$top" merge-tree --write-tree "$old" "$tip") \
    || stop "git merge-tree --write-tree $old $tip failed (it needs git 2.38 or newer); not merged"
  tree=$(git -C "$top" rev-parse "$head^{tree}")
  [[ "$tree" == "${expected%%$'\n'*}" ]] \
    || stop "the new head $head does not hold the plain merge of $old and $tip (tree $tree, expected ${expected%%$'\n'*}); not merged"
  committer=$(gh_read api ${api_args[@]+"${api_args[@]}"} "repos/$slug/commits/$head" \
    --jq '[(.committer.login // ""), (.commit.verification.verified | tostring)] | @tsv') \
    || stop "cannot read who committed $head"
  [[ "$committer" == $'web-flow\ttrue' ]] \
    || stop "the new head $head was not committed and signed by GitHub (committer and verified: ${committer//$'\t'/ }); not merged"
  say "updated #$pr from $base_ref: $old -> $head"
}

find_remote() {
  local name url want
  want=$(printf '%s' "$slug" | tr '[:upper:]' '[:lower:]')
  while IFS= read -r name; do
    url=$(git -C "$top" remote get-url "$name" 2>/dev/null) || continue
    url=$(printf '%s' "${url%/}" | tr '[:upper:]' '[:lower:]')
    url=${url%.git}
    if [[ "$url" == *"/$want" || "$url" == *":$want" ]]; then
      remote=$name
      return 0
    fi
  done < <(git -C "$top" remote)
  stop "no git remote of this clone points to $slug"
}

is_union() {
  local path
  for path in "${union[@]}"; do
    [[ "$1" == "$path" ]] && return 0
  done
  return 1
}

union_resolve() {
  local path=$1 stages
  stages=$(git -C "$worktree" ls-files -u -z -- "$path" | tr '\0' '\n' | awk '{print $3}' | sort -u | tr -d '\n')
  case "$stages" in
    123) git -C "$worktree" show ":1:$path" >"$work/base" ;;
    23) : >"$work/base" ;;
    *) return 1 ;;
  esac
  git -C "$worktree" show ":2:$path" >"$work/ours"
  git -C "$worktree" show ":3:$path" >"$work/theirs"
  git merge-file --union "$work/ours" "$work/base" "$work/theirs"
  cp -- "$work/ours" "$worktree/$path"
  git -C "$worktree" add -- "$path"
}

# Why: git takes merge drivers from .gitattributes, which the pull request
# controls; a driver could merge a real conflict cleanly, unreviewed.
check_merge_attributes() {
  local base=$1 fork_point path attribute value other head_paths=() base_paths=() steered=()
  fork_point=$(git -C "$worktree" merge-base HEAD "$base") || stop "no merge base for $head_ref and $base_ref"
  while IFS= read -r -d '' path; do head_paths+=("$path"); done \
    < <(git -C "$worktree" diff -z --no-renames --name-only "$fork_point" HEAD)
  [[ ${#head_paths[@]} -gt 0 ]] || return 0
  for path in "${head_paths[@]}"; do
    if [[ "$path" == .gitattributes || "$path" == */.gitattributes ]]; then
      stop "#$pr changes .gitattributes ($path), which steers how git merges; merge $base_ref into $head_ref by hand"
    fi
  done
  while IFS= read -r -d '' path; do base_paths+=("$path"); done \
    < <(git -C "$worktree" diff -z --no-renames --name-only "$fork_point" "$base")
  [[ ${#base_paths[@]} -gt 0 ]] || return 0
  while IFS= read -r -d '' path && IFS= read -r -d '' attribute && IFS= read -r -d '' value; do
    [[ "$attribute" == merge && "$value" != unspecified ]] || continue
    for other in "${base_paths[@]}"; do
      if [[ "$other" == "$path" ]]; then
        steered+=("$path")
        break
      fi
    done
  done < <(printf '%s\0' "${head_paths[@]}" | git -C "$worktree" check-attr -z --stdin merge)
  [[ ${#steered[@]} -eq 0 ]] \
    || stop "merge attributes on paths both sides changed: ${steered[*]}; agent-merge resolves only its --union files, itself. Merge $base_ref into $head_ref by hand."
}

merge_base() {
  top=$(git rev-parse --show-toplevel 2>/dev/null) || stop "#$pr conflicts with $base_ref; run agent-merge inside a clone of the repository to merge it"
  local remote conflicted=() others=() resolved=() path signature merged
  find_remote
  git -C "$top" fetch --quiet --no-tags "$remote" \
    "+refs/heads/$base_ref:refs/remotes/$remote/$base_ref" \
    "+refs/heads/$head_ref:refs/remotes/$remote/$head_ref" >&2 || stop "git fetch $remote failed"
  [[ "$(git -C "$top" rev-parse "refs/remotes/$remote/$head_ref")" == "$head" ]] \
    || stop "$remote/$head_ref is not #$pr's head $head; the head moved"
  git -C "$top" worktree add --quiet --detach "$work/worktree" "$head" >&2 || stop "cannot create a worktree at $head"
  worktree="$work/worktree"
  check_merge_attributes "refs/remotes/$remote/$base_ref"
  if ! git -C "$worktree" merge --no-ff --no-edit "refs/remotes/$remote/$base_ref" >&2; then
    while IFS= read -r -d '' path; do conflicted+=("$path"); done < <(git -C "$worktree" diff -z --name-only --diff-filter=U)
    [[ ${#conflicted[@]} -gt 0 ]] || stop "git merge $remote/$base_ref failed without a conflict"
    for path in "${conflicted[@]}"; do
      if is_union "$path" && union_resolve "$path"; then resolved+=("$path"); else others+=("$path"); fi
    done
    [[ ${#others[@]} -eq 0 ]] || stop "conflicts outside the union files: ${others[*]}; pushed nothing, merged nothing. Merge $base_ref into $head_ref by hand."
    git -C "$worktree" commit --quiet --no-edit >&2 || stop "cannot commit the merge of $base_ref"
  fi
  signature=$(git -C "$worktree" log -1 --format=%G?)
  [[ "$signature" == G ]] || stop "the merge commit is not signed with a trusted key (%G? printed '$signature'); pushed nothing. Configure commit signing."
  merged=$(git -C "$worktree" rev-parse HEAD)
  if (( dry_run )); then
    printf 'Would push merge commit %s of %s into %s (union-resolved: %s), then wait for checks and merge #%s.\n' \
      "$merged" "$base_ref" "$head_ref" "${resolved[*]:-none}" "$pr"
    exit 0
  fi
  git -C "$worktree" push --quiet "$remote" "HEAD:refs/heads/$head_ref" >&2 || stop "git push to $head_ref was rejected; the head moved"
  remove_worktree || stop "cannot remove the worktree $worktree"
  [[ ${#resolved[@]} -eq 0 ]] || say "union-resolved ${resolved[*]}; check that their version headings still hold"
  wait_for_head "$merged"
}

# Why: GitHub counts skipped and neutral runs as passing required checks,
# while gh run watch --exit-status fails every conclusion but success.
passing() {
  [[ "$1" == success || "$1" == skipped || "$1" == neutral ]]
}

watch_runs() {
  local sha=$1 try=1 id run_status conclusion outcome lines fresh failed=() pending=()
  runs=()
  while :; do
    lines=$(gh_read run list "${repo_args[@]}" --commit "$sha" --limit 100 --json databaseId,status,conclusion \
      --jq '.[] | [.databaseId, .status, .conclusion] | @tsv') || stop "cannot list workflow runs for $sha"
    fresh=()
    while IFS=$'\t' read -r id run_status conclusion; do
      [[ -n "$id" ]] || continue
      [[ "$id" =~ ^[0-9]+$ ]] || stop "gh returned a run ID that is not a number: $id"
      [[ " ${runs[*]-} " != *" $id "* ]] || continue
      fresh+=("$id")
      if (( dry_run )); then
        if [[ "$run_status" != completed ]]; then
          pending+=("$id")
        elif ! passing "$conclusion"; then
          failed+=("$id")
        fi
      fi
    done <<<"$lines"
    if [[ ${#fresh[@]} -eq 0 ]]; then
      [[ ${#runs[@]} -eq 0 ]] || break
      (( try < attempts )) || stop "no workflow run appeared for $sha"
      sleep "$poll"
      try=$((try + 1))
      continue
    fi
    for id in "${fresh[@]}"; do
      runs+=("$id")
      (( ! dry_run )) || continue
      say "watching run $id"
      gh run watch "$id" "${repo_args[@]}" --exit-status >&2 && continue
      outcome=$(gh_read run view "$id" "${repo_args[@]}" --json status,conclusion --jq '[.status, .conclusion] | @tsv') || outcome=
      [[ "${outcome%%$'\t'*}" == completed ]] && passing "${outcome#*$'\t'}" || failed+=("$id")
    done
    (( ! dry_run )) || break
  done
  [[ ${#failed[@]} -eq 0 ]] || stop "checks failed on $sha: run ${failed[*]}; not merged"
  running=("${pending[@]-}")
}

read_settled_pr
pin_repository
[[ "$cross_repo" == false ]] || stop "#$pr comes from a fork; agent-merge merges only branches of $slug"
[[ -z "$expected_head" || "$head" == "$expected_head" ]] || stop "#$pr head is $head, not the expected $expected_head"
for round in 1 2 3; do
  [[ "$pr_state" == OPEN ]] || stop "#$pr is $pr_state, not OPEN"
  case "$merge_state" in
    DRAFT) stop "#$pr is a draft" ;;
    UNKNOWN) stop "GitHub has not settled whether #$pr can merge; try again" ;;
    BEHIND) update_allowed "is behind"; update_branch ;;
    DIRTY) update_allowed "conflicts with"; merge_base ;;
  esac
  sha=$head
  watch_runs "$sha"
  if (( dry_run )); then
    printf 'Would merge #%s at %s after runs %s: gh pr merge %s --squash --match-head-commit %s --delete-branch\n' \
      "$pr" "$sha" "${runs[*]}" "$pr" "$sha"
    [[ -z "${running[*]}" ]] || printf 'Still running: %s\n' "${running[*]}"
    exit 0
  fi
  read_settled_pr
  [[ "$head" == "$sha" ]] || stop "#$pr head moved from $sha to $head while checks ran; not merged"
  case "$merge_state" in
    BEHIND|DIRTY) say "$base_ref moved while checks ran (round $round)"; continue ;;
  esac
  merge_failed=0
  gh_read pr merge "$pr" "${repo_args[@]}" --squash --match-head-commit "$sha" --delete-branch >&2 || merge_failed=1
  try=1
  while :; do
    line=$(gh_read pr view "$pr" "${repo_args[@]}" --json state,mergeCommit \
      --jq '[.state, (.mergeCommit.oid // "")] | @tsv') || stop "cannot read #$pr after merging"
    IFS=$'\t' read -r pr_state merge_commit <<<"$line"
    if [[ "$pr_state" == MERGED && -n "$merge_commit" ]] || (( merge_failed || try >= attempts )); then break; fi
    sleep "$poll"
    try=$((try + 1))
  done
  [[ "$pr_state" == MERGED ]] || stop "gh pr merge refused #$pr at $sha; it is $pr_state"
  (( ! merge_failed )) || say "gh pr merge exited non-zero, but #$pr is MERGED; check its branch"
  printf 'Merged: %s\nHead: %s\nRuns: %s\nMerge commit: %s\n' "$pr_url" "$sha" "${runs[*]}" "${merge_commit:-unknown}"
  exit 0
done
stop "$base_ref kept moving; #$pr is still not up to date after 3 rounds"
