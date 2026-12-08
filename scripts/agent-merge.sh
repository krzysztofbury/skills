#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: agent-merge PR [--repo OWNER/NAME] [--head SHA] [--union PATH]... [--dry-run]

Squash-merges one pull request under rules that require an up-to-date branch,
passing checks and signed commits:

  1. Reads the pull request with gh, parsing stdout only.
  2. BEHIND: runs 'gh pr update-branch' (GitHub writes and signs the merge).
     DIRTY: merges the base into the head in a private worktree, resolves
     conflicts only in union files by keeping both sides (the head's first),
     requires 'git log -1 --format=%G?' to print G, and pushes. It never
     rebases or force-pushes.
  3. Waits for every workflow run on the head: 'gh run watch ID --exit-status'.
  4. Stops if the head moved while it waited.
  5. Merges: 'gh pr merge PR --squash --match-head-commit SHA --delete-branch'.

Options:
  --repo OWNER/NAME  Repository (default: the one gh infers from the directory).
  --head SHA         Stop unless the pull request head is SHA at the start.
  --union PATH       Resolve this file's conflicts by keeping both sides.
                     Repeatable; replaces the default, CHANGELOG.md.
  --dry-run          Report the plan; push, update and merge nothing.

Resolving conflicts needs the current directory inside a clone that has a
remote for the repository. Exits 0 only when the pull request merged (with
--dry-run: when nothing would stop it), 1 when it stopped, 2 on bad usage.
AGENT_MERGE_POLL_SECONDS (default 10) and AGENT_MERGE_WAIT_SECONDS (default
600) bound the waits for GitHub to settle the merge state, head and runs.
EOF
}

pr=
repo=
expected_head=
dry_run=0
union=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo|--head|--union)
      [[ $# -ge 2 && -n "$2" ]] || { usage >&2; exit 2; }
      case "$1" in
        --repo) repo=$2 ;;
        --head) expected_head=$2 ;;
        --union) union+=("$2") ;;
      esac
      shift 2
      ;;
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
[[ ${#union[@]} -gt 0 ]] || union=(CHANGELOG.md)
poll=${AGENT_MERGE_POLL_SECONDS:-10}
wait_limit=${AGENT_MERGE_WAIT_SECONDS:-600}
[[ "$poll" =~ ^[0-9]+$ && "$wait_limit" =~ ^[0-9]+$ ]] || { usage >&2; exit 2; }
attempts=$(( poll > 0 ? wait_limit / poll + 1 : 3 ))
repo_args=()
[[ -z "$repo" ]] || repo_args=(--repo "$repo")
export GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 NO_COLOR=1

work=$(mktemp -d "${TMPDIR:-/tmp}/agent-merge.XXXXXXXX")
top=
worktree=

# shellcheck disable=SC2317,SC2329  # invoked through trap
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$worktree" ]]; then
    git -C "$worktree" merge --abort >/dev/null 2>&1 || true
    if ! git -C "$top" worktree remove --force "$worktree" >/dev/null 2>&1; then
      rm -rf -- "$worktree"
      git -C "$top" worktree prune >/dev/null 2>&1 || true
    fi
  fi
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

say() { printf 'agent-merge: %s\n' "$*" >&2; }
stop() { say "$*"; exit 1; }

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

update_branch() {
  if (( dry_run )); then
    printf 'Would run gh pr update-branch %s (#%s is behind %s), then wait for checks on the new head and merge it.\n' "$pr" "$pr" "$base_ref"
    exit 0
  fi
  local old=$head
  gh_read pr update-branch "$pr" ${repo_args[@]+"${repo_args[@]}"} >&2 || stop "gh pr update-branch $pr failed"
  wait_for_new_head "$old"
  say "updated #$pr from $base_ref: $old -> $head"
}

find_remote() {
  local slug name url
  slug=$(printf '%s' "$pr_url" | sed -E 's#^[a-z]+://[^/]+/##; s#/pull/[0-9]+$##' | tr '[:upper:]' '[:lower:]')
  while IFS= read -r name; do
    url=$(git -C "$top" remote get-url "$name" 2>/dev/null) || continue
    url=$(printf '%s' "${url%/}" | tr '[:upper:]' '[:lower:]')
    url=${url%.git}
    if [[ "$url" == *"/$slug" || "$url" == *":$slug" ]]; then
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
  stages=$(git -C "$worktree" ls-files -u -- "$path" | awk '{print $3}' | sort -u | tr -d '\n')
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

merge_base() {
  [[ "$cross_repo" == false ]] || stop "#$pr comes from a fork; merge $base_ref into $head_ref there"
  top=$(git rev-parse --show-toplevel 2>/dev/null) || stop "#$pr conflicts with $base_ref; run agent-merge inside a clone of the repository to merge it"
  local remote conflicted=() others=() resolved=() path signature merged
  find_remote
  git -C "$top" fetch --quiet --no-tags "$remote" \
    "+refs/heads/$base_ref:refs/remotes/$remote/$base_ref" \
    "+refs/heads/$head_ref:refs/remotes/$remote/$head_ref" >&2 || stop "git fetch $remote failed"
  [[ "$(git -C "$top" rev-parse "refs/remotes/$remote/$head_ref")" == "$head" ]] \
    || stop "$remote/$head_ref is not #$pr's head $head; the head moved"
  worktree="$work/worktree"
  git -C "$top" worktree add --quiet --detach "$worktree" "$head" >&2 || stop "cannot create a worktree at $head"
  if ! git -C "$worktree" merge --no-ff --no-edit "refs/remotes/$remote/$base_ref" >&2; then
    while IFS= read -r path; do conflicted+=("$path"); done < <(git -C "$worktree" diff --name-only --diff-filter=U)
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
  [[ ${#resolved[@]} -eq 0 ]] || say "union-resolved ${resolved[*]}; check that their version headings still hold"
  wait_for_head "$merged"
}

watch_runs() {
  local sha=$1 try=1 id ids fresh failed=()
  runs=()
  while :; do
    ids=$(gh_read run list ${repo_args[@]+"${repo_args[@]}"} --commit "$sha" --limit 100 \
      --json databaseId --jq '.[].databaseId') || stop "cannot list workflow runs for $sha"
    fresh=()
    for id in $ids; do
      [[ "$id" =~ ^[0-9]+$ ]] || stop "gh returned a run ID that is not a number: $id"
      [[ " ${runs[*]-} " == *" $id "* ]] || fresh+=("$id")
    done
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
      gh run watch "$id" ${repo_args[@]+"${repo_args[@]}"} --exit-status >&2 || failed+=("$id")
    done
    (( ! dry_run )) || break
  done
  [[ ${#failed[@]} -eq 0 ]] || stop "checks failed on $sha: run ${failed[*]}; not merged"
}

read_settled_pr
[[ -z "$expected_head" || "$head" == "$expected_head" ]] || stop "#$pr head is $head, not the expected $expected_head"
for round in 1 2 3; do
  [[ "$pr_state" == OPEN ]] || stop "#$pr is $pr_state, not OPEN"
  case "$merge_state" in
    DRAFT) stop "#$pr is a draft" ;;
    UNKNOWN) stop "GitHub has not settled whether #$pr can merge; try again" ;;
    BEHIND) update_branch ;;
    DIRTY) merge_base ;;
  esac
  sha=$head
  watch_runs "$sha"
  if (( dry_run )); then
    printf 'Would merge #%s at %s after runs %s: gh pr merge %s --squash --match-head-commit %s --delete-branch\n' \
      "$pr" "$sha" "${runs[*]}" "$pr" "$sha"
    exit 0
  fi
  read_settled_pr
  [[ "$head" == "$sha" ]] || stop "#$pr head moved from $sha to $head while checks ran; not merged"
  case "$merge_state" in
    BEHIND|DIRTY) say "$base_ref moved while checks ran (round $round)"; continue ;;
  esac
  gh_read pr merge "$pr" ${repo_args[@]+"${repo_args[@]}"} --squash --match-head-commit "$sha" --delete-branch >&2 \
    || stop "gh pr merge refused #$pr at $sha"
  try=1
  while :; do
    line=$(gh_read pr view "$pr" ${repo_args[@]+"${repo_args[@]}"} --json state,mergeCommit \
      --jq '[.state, (.mergeCommit.oid // "")] | @tsv') || stop "cannot read #$pr after merging"
    IFS=$'\t' read -r pr_state merge_commit <<<"$line"
    if [[ "$pr_state" == MERGED && -n "$merge_commit" ]] || (( try >= attempts )); then break; fi
    sleep "$poll"
    try=$((try + 1))
  done
  [[ "$pr_state" == MERGED ]] || stop "#$pr is $pr_state after gh pr merge"
  printf 'Merged: %s\nHead: %s\nRuns: %s\nMerge commit: %s\n' "$pr_url" "$sha" "${runs[*]}" "${merge_commit:-unknown}"
  exit 0
done
stop "$base_ref kept moving; #$pr is still not up to date after 3 rounds"
