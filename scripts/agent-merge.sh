#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: agent-merge PR [--repo OWNER/NAME] [--head SHA [--update] [--reviewed SHA]]
                   [--dry-run]

Squash-merges one pull request of the repository (never a fork's) under rules
that require an up-to-date branch, passing checks and signed commits:

  1. Reads the pull request with gh, parsing stdout only.
  2. BEHIND: runs 'gh pr update-branch' (GitHub writes and signs the merge)
     and accepts the new head only if GitHub committed and signed it, its
     parents are the old head and the base tip, and its tree is what
     'git merge-tree --write-tree' makes of them. DIRTY: stops with
     "UPDATE:"; the developer merges the base in and resolves the conflict
     by hand. It never merges, commits, rebases or pushes locally.
  3. Waits for every workflow run on the head: 'gh run watch ID --exit-status
     --interval 30'. A repository with no workflow, whose pull request adds
     none, has no CI to wait for: it goes on to the merge without a run.
  4. Stops if the head moved while it waited.
  Before step 3, in a repository whose base branch holds
  .agents/merge-allowlist, it lists the files the head changes against
  the base, the old path of every rename or copy included, and stops when
  any path is not on that list (see below).
  5. Merges: 'gh pr merge PR --squash --match-head-commit SHA --delete-branch',
     then reads the pull request back and reports it merged only when
     GitHub shows it MERGED at SHA, even when gh pr merge exited non-zero.

Options:
  --repo OWNER/NAME  Repository (default: the one gh infers from the directory).
  --head SHA         Merge only SHA, the reviewed head. A pull request that is
                     behind or conflicts stops with "UPDATE:" instead.
  --update           With --head: bring a branch that is only behind up to
                     date as in step 2 and merge only the update commit this
                     run made. A conflict still stops with "UPDATE:".
  --reviewed SHA     With --head: the reviews passed on SHA, an earlier head.
                     Goes on only when nothing but the base branch was merged
                     in since: every commit from the head back to SHA is a
                     merge of the base that holds exactly what git makes of
                     it. One conflict may be resolved by hand, CHANGELOG.md,
                     when the pull request adds and removes the same lines
                     there as before (blank lines and headings aside).
                     Anything else stops with "REVIEW:".
  --dry-run          Report the plan; update and merge nothing.

BEHIND and --reviewed need the current directory inside a clone with a remote
for the repository, and git 2.38 or newer, to check the merges read-only.

A run passes when it concludes success, skipped or neutral. Exits 0 when
the pull request merged, or with --dry-run when no failed run, update or
conflict would stop it (runs still in progress are listed); 1 when
it stopped; 2 on bad usage.

AGENT_MERGE_REPO=OWNER/NAME pins the repository: agent-merge merges only
there, a different --repo exits 2 before any gh call, and a pull request
that gh resolves elsewhere stops. A runner that lets an agent call
agent-merge sets it, so text the agent reads cannot choose the repository.

.agents/merge-allowlist, read from the base branch on GitHub, never from
the pull request, holds one path per line: a line ending in / allows every
path under that directory, any other line allows that exact path; blank
lines and lines starting with # are skipped. A pattern with *, a leading /
or a .. segment, an allowlist GitHub cannot serve, or a diff of 300 files
or more, which GitHub's compare cannot list in full, stops the merge.
The list and the diff are read at the base branch's tip commit, the diff's
file count must equal the pull request's changedFiles, and a base that
changes while agent-merge runs stops the merge. Without the file nothing
changes. A repository with no CI or rulesets can let agents merge only
documentation this way while every other path stays the owner's. Never allow
.agents/merge-allowlist itself or a directory that holds it, or a merge
could widen the list for the next one, and allow no directory that holds
links to files outside it.

AGENT_MERGE_POLL_SECONDS (default 10) and
AGENT_MERGE_WAIT_SECONDS (default 600) bound the waits for GitHub to settle
the merge state, head and runs. AGENT_MERGE_WATCH_SECONDS (a positive whole
number of seconds, default 30) is how often gh run watch refreshes a run; gh's own default of 3 seconds costs
about 2,400 REST calls an hour per run, half the account's hourly quota.
EOF
}

pr=
expected_head=
reviewed=
dry_run=0
update=0
repo_args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo|--head|--reviewed)
      [[ $# -ge 2 && -n "$2" ]] || { usage >&2; exit 2; }
      case "$1" in
        --repo) repo_args=(--repo "$2") ;;
        --head) expected_head=$2 ;;
        --reviewed) reviewed=$2 ;;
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
[[ -z "$reviewed" || "$reviewed" =~ ^[0-9a-f]{40}$ ]] || { printf 'agent-merge: --reviewed needs a full 40-character SHA\n' >&2; exit 2; }
[[ -z "$reviewed" || -n "$expected_head" ]] || { printf 'agent-merge: --reviewed needs --head\n' >&2; exit 2; }
pinned=${AGENT_MERGE_REPO:-}
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
if [[ -n "$pinned" ]]; then
  [[ "$pinned" =~ ^([A-Za-z0-9.-]+/)?[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] \
    || { printf 'agent-merge: AGENT_MERGE_REPO must be OWNER/NAME or HOST/OWNER/NAME\n' >&2; exit 2; }
  [[ ${#repo_args[@]} -eq 0 || "$(lower "${repo_args[1]}")" == "$(lower "$pinned")" ]] \
    || { printf 'agent-merge: AGENT_MERGE_REPO pins %s; --repo %s is not allowed\n' "$pinned" "${repo_args[1]}" >&2; exit 2; }
  repo_args=(--repo "$pinned")
fi
poll=${AGENT_MERGE_POLL_SECONDS:-10}
wait_limit=${AGENT_MERGE_WAIT_SECONDS:-600}
watch_every=${AGENT_MERGE_WATCH_SECONDS:-30}
[[ "$poll" =~ ^[0-9]+$ && "$wait_limit" =~ ^[0-9]+$ && "$watch_every" =~ ^[1-9][0-9]*$ ]] || { usage >&2; exit 2; }
attempts=$(( poll > 0 ? wait_limit / poll + 1 : 3 ))
api_args=()
export GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 NO_COLOR=1

work=$(mktemp -d "${TMPDIR:-/tmp}/agent-merge.XXXXXXXX")
top=
proof=

say() { printf 'agent-merge: %s\n' "$*" >&2; }
stop() { say "$*"; exit 1; }

trap 'rm -rf -- "$work"' EXIT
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
  # Why: --match-head-commit guards only the head, and a base switched
  # mid-run would merge into a branch nothing was checked against.
  [[ -z "$checked_base" || "$base_ref" == "$checked_base" ]] || stop "#$pr base changed from $checked_base to $base_ref while agent-merge ran; not merged"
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

conflict_stop() {
  stop "UPDATE: #$pr conflicts with $base_ref, so it cannot merge as it is. The developer must merge $base_ref into $head_ref and resolve the conflict by hand (never rebase or force-push) and push; --reviewed then tells whether the reviews still count. agent-merge resolves no conflicts."
}

# The changelog lines a side adds (+n) or removes (-n) between two commits,
# whatever their order. Headings may move on with the version.
changelog_change() {
  local old new
  old=$(git -C "$proof" show "$1:CHANGELOG.md") && new=$(git -C "$proof" show "$2:CHANGELOG.md") || return 1
  awk '
    /^[[:space:]]*(#|$)/ { next }
    { count[$0] += side }
    END { for (line in count) if (count[line]) print count[line] "\t" line }
  ' side=-1 <(printf '%s\n' "$old") side=1 <(printf '%s\n' "$new") | LC_ALL=C sort
}

# True when commit $1 holds what git makes of merging $3 into $2, or differs
# from it only in a conflicted CHANGELOG.md that keeps the branch's own change.
plain_merge() {
  local commit=$1 ours=$2 theirs=$3 merged tree base before after
  if merged=$(git -C "$proof" merge-tree --write-tree --name-only --no-messages "$ours" "$theirs"); then
    [[ "${merged%%$'\n'*}" == "$(git -C "$proof" rev-parse "$commit^{tree}")" ]]
    return
  fi
  tree=${merged%%$'\n'*}
  [[ "$tree" =~ ^[0-9a-f]{40,64}$ && "${merged#*$'\n'}" == CHANGELOG.md ]] || return 1
  [[ "$(git -C "$proof" diff-tree -r --name-only --no-renames "$tree" "$commit^{tree}")" == CHANGELOG.md ]] || return 1
  base=$(git -C "$proof" merge-base "$ours" "$theirs") || return 1
  before=$(changelog_change "$base" "$ours") && after=$(changelog_change "$theirs" "$commit") || return 1
  [[ "$before" == "$after" ]]
}

# Why: the proof runs in a repository of its own that only borrows the
# clone's objects, so no replace ref, merge driver or setting an agent left in
# the shared clone can change what git makes of a merge.
check_reviewed() {
  local remote tip commit=$head parents ours theirs
  [[ -n "$reviewed" && "$reviewed" != "$head" ]] || return 0
  top=$(git rev-parse --show-toplevel 2>/dev/null) || stop "run agent-merge inside a clone of the repository so it can check what was merged since $reviewed"
  find_remote
  git -C "$top" fetch --quiet --no-tags "$remote" \
    "+refs/heads/$base_ref:refs/remotes/$remote/$base_ref" \
    "+refs/heads/$head_ref:refs/remotes/$remote/$head_ref" >&2 || stop "git fetch $remote failed"
  tip=$(git -C "$top" rev-parse "refs/remotes/$remote/$base_ref")
  proof=$work/proof.git
  git init --quiet --bare "$proof"
  git -C "$top" rev-parse --path-format=absolute --git-path objects >"$proof/objects/info/alternates"
  while [[ "$commit" != "$reviewed" ]]; do
    parents=$(git -C "$proof" rev-list --parents -n 1 "$commit") || stop "cannot read commit $commit of #$pr"
    read -r _ ours theirs _ <<<"$parents"
    git -C "$proof" merge-base --is-ancestor "$theirs" "$tip" 2>/dev/null \
      || stop "REVIEW: $commit is not a merge of $base_ref, so the reviews of $reviewed do not cover the head $head of #$pr. Review it again."
    plain_merge "$commit" "$ours" "$theirs" \
      || stop "REVIEW: $commit holds more than the merge of $theirs into $ours, so the reviews of $reviewed do not cover the head $head of #$pr. Review it again."
    commit=$ours
  done
  say "only $base_ref was merged into #$pr since $reviewed, so its reviews still count"
}

# Why: GitHub counts skipped and neutral runs as passing required checks,
# while gh run watch --exit-status fails every conclusion but success.
passing() {
  [[ "$1" == success || "$1" == skipped || "$1" == neutral ]]
}

# Why: a repository without CI never gets a run, and waiting for one stopped
# every merge there; a pull request that adds a workflow still waits for it.
without_ci() {
  local count added
  count=$(gh_read api ${api_args[@]+"${api_args[@]}"} "repos/$slug/actions/workflows" --jq '.total_count') \
    || stop "cannot list the workflows of $slug"
  [[ "$count" =~ ^[0-9]+$ ]] || stop "gh returned no workflow count for $slug: $count"
  (( count == 0 )) || return 1
  added=$(gh_read api ${api_args[@]+"${api_args[@]}"} --paginate "repos/$slug/pulls/$pr/files" \
    --jq '.[].filename | select(startswith(".github/workflows/"))') || stop "cannot list the files of #$pr"
  [[ -z "$added" ]]
}

# Why: in a repository without CI or rulesets, agent-merge is the only
# check between an agent and main, so the list comes from the base branch.
read_allowlist() {
  local tip=$1 raw line
  allowlist=()
  allowlist_on=0
  if ! raw=$(gh api ${api_args[@]+"${api_args[@]}"} -H 'Accept: application/vnd.github.raw' \
    "repos/$slug/contents/.agents/merge-allowlist?ref=$tip" 2>"$work/gh.stderr"); then
    grep -q 'HTTP 404' "$work/gh.stderr" && return 0
    cat "$work/gh.stderr" >&2
    stop "cannot read .agents/merge-allowlist from $base_ref at $tip; not merged"
  fi
  allowlist_on=1
  while IFS= read -r line; do
    line=${line%$'\r'}
    line=${line#"${line%%[![:space:]]*}"}
    line=${line%"${line##*[![:space:]]}"}
    [[ -n "$line" && "$line" != '#'* ]] || continue
    [[ "$line" != *'*'* && "$line" != /* && "/$line/" != */../* ]] \
      || stop ".agents/merge-allowlist holds a pattern agent-merge does not match: $line; not merged"
    allowlist+=("$line")
  done <<<"$raw"
}

allowed() {
  local pattern
  for pattern in ${allowlist[@]+"${allowlist[@]}"}; do
    if [[ "$pattern" == */ ]]; then
      [[ "$1" == "$pattern"?* ]] && return 0
    else
      [[ "$1" == "$pattern" ]] && return 0
    fi
  done
  return 1
}

# Why: the base is read as a commit, so a tag or a ref that looks like the
# branch cannot stand in for it, and a 404 can only mean the file is absent.
check_allowlist() {
  local sha=$1 tip listing count changed pr_head path old outside=()
  [[ "$base_ref" =~ ^[A-Za-z0-9._/-]+$ ]] || stop "cannot check a base branch named $base_ref; not merged"
  tip=$(gh_read api ${api_args[@]+"${api_args[@]}"} "repos/$slug/git/ref/heads/$base_ref" --jq '.object.sha') \
    || stop "cannot read the tip of $base_ref; not merged"
  [[ "$tip" =~ ^[0-9a-f]{40}$ ]] || stop "gh returned no SHA for $base_ref: $tip"
  read_allowlist "$tip"
  (( allowlist_on )) || return 0
  listing=$(gh_read api ${api_args[@]+"${api_args[@]}"} "repos/$slug/compare/$tip...$sha" \
    --jq '(.files // error("the compare lists no files") | length), (.files[] | [.status, .filename, (.previous_filename // "")] | @tsv)') \
    || stop "cannot list the files $sha changes against $base_ref; not merged"
  count=${listing%%$'\n'*}
  [[ "$count" =~ ^[0-9]+$ ]] || stop "gh returned no file count for $sha: $count"
  (( count < 300 )) || stop "$sha changes $count files, more than GitHub's compare lists in full; not merged"
  [[ "$listing" == *$'\n'* ]] && listing=${listing#*$'\n'} || listing=
  [[ "$(grep -c . <<<"$listing")" == "$count" ]] || stop "the file list of $sha does not match its count $count; not merged"
  changed=$(gh_read pr view "$pr" "${repo_args[@]}" --json headRefOid,changedFiles --jq '[.headRefOid, .changedFiles] | @tsv') \
    || stop "cannot read how many files #$pr changes"
  IFS=$'\t' read -r pr_head changed <<<"$changed"
  [[ "$pr_head" == "$sha" ]] || stop "#$pr head moved from $sha to $pr_head while its files were listed; not merged"
  [[ "$changed" == "$count" ]] || stop "#$pr changes $changed files, but the compare of $sha against $base_ref lists $count; not merged"
  while IFS=$'\t' read -r _ path old; do
    allowed "$path" || outside+=("$path")
    [[ -z "$old" ]] || allowed "$old" || outside+=("$old")
  done <<<"$listing"
  [[ ${#outside[@]} -eq 0 ]] || stop "#$pr changes paths outside .agents/merge-allowlist: ${outside[*]}"
  say "every path $sha changes is on .agents/merge-allowlist"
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
      if (( try == 1 )) && without_ci; then
        say "$slug has no workflow, so there is no CI run to wait for"
        break
      fi
      (( try < attempts )) || stop "no workflow run appeared for $sha"
      sleep "$poll"
      try=$((try + 1))
      continue
    fi
    for id in "${fresh[@]}"; do
      runs+=("$id")
      (( ! dry_run )) || continue
      say "watching run $id"
      gh run watch "$id" "${repo_args[@]}" --exit-status --interval "$watch_every" >&2 && continue
      outcome=$(gh_read run view "$id" "${repo_args[@]}" --json status,conclusion --jq '[.status, .conclusion] | @tsv') || outcome=
      [[ "${outcome%%$'\t'*}" == completed ]] && passing "${outcome#*$'\t'}" || failed+=("$id")
    done
    (( ! dry_run )) || break
  done
  [[ ${#failed[@]} -eq 0 ]] || stop "checks failed on $sha: run ${failed[*]}; not merged"
  running=("${pending[@]-}")
}

checked_base=
read_settled_pr
checked_base=$base_ref
pin_repository
[[ -z "$pinned" || "$(lower "${repo_args[1]}")" == "$(lower "$pinned")" ]] || stop "#$pr resolves to ${repo_args[1]}, not the pinned $pinned; not merged"
[[ "$cross_repo" == false ]] || stop "#$pr comes from a fork; agent-merge merges only branches of $slug"
[[ -z "$expected_head" || "$head" == "$expected_head" ]] || stop "#$pr head is $head, not the expected $expected_head"
check_reviewed
for round in 1 2 3; do
  [[ "$pr_state" == OPEN ]] || stop "#$pr is $pr_state, not OPEN"
  case "$merge_state" in
    DRAFT) stop "#$pr is a draft" ;;
    UNKNOWN) stop "GitHub has not settled whether #$pr can merge; try again" ;;
    BEHIND) update_allowed "is behind"; update_branch ;;
    DIRTY) conflict_stop ;;
  esac
  sha=$head
  check_allowlist "$sha"
  watch_runs "$sha"
  if (( dry_run )); then
    printf 'Would merge #%s at %s after runs %s: gh pr merge %s --squash --match-head-commit %s --delete-branch\n' \
      "$pr" "$sha" "${runs[*]:-none}" "$pr" "$sha"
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
    line=$(gh_read pr view "$pr" "${repo_args[@]}" --json state,mergeCommit,headRefOid,baseRefName \
      --jq '[.state, (.mergeCommit.oid // ""), .headRefOid, .baseRefName] | @tsv') || stop "cannot read #$pr after merging"
    IFS=$'\t' read -r pr_state merge_commit merged_head merged_base <<<"$line"
    if [[ "$pr_state" == MERGED && -n "$merge_commit" ]] || (( merge_failed || try >= attempts )); then break; fi
    sleep "$poll"
    try=$((try + 1))
  done
  [[ "$pr_state" == MERGED ]] || stop "gh pr merge refused #$pr at $sha; it is $pr_state"
  [[ "$merged_base" == "$checked_base" ]] || stop "#$pr merged into $merged_base, not $checked_base, the base it was checked against; tell the owner"
  [[ "$merged_head" == "$sha" ]] || stop "#$pr merged at $merged_head, not at $sha, the head the checks ran on; not reported as merged"
  (( ! merge_failed )) || say "gh pr merge exited non-zero, but #$pr is MERGED; check its branch"
  printf 'Merged: %s\nHead: %s\nRuns: %s\nMerge commit: %s\n' "$pr_url" "$sha" "${runs[*]:-none}" "${merge_commit:-unknown}"
  exit 0
done
stop "$base_ref kept moving; #$pr is still not up to date after 3 rounds"
