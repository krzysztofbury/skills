#!/usr/bin/env bash
# Exercises ledger.py, its entries and its notes, against temporary databases.
# No network; does not touch the user's real ledger, notes or config.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ledger="$script_dir/ledger.py"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
trap 'exit 130' INT TERM

export RETRO_LEDGER="$tmp/nested/dir/ledger.sqlite"
export RETRO_NOTES="$tmp/unused/notes.sqlite"
export XDG_CONFIG_HOME="$tmp/config"
export PYTHONDONTWRITEBYTECODE=1

run() { python3 -I "$ledger" "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
json_len() { python3 -I -c 'import json, sys; print(len(json.load(sys.stdin)))'; }
json_field() { python3 -I -c 'import json, sys; print(json.load(sys.stdin)[int(sys.argv[1])][sys.argv[2]])' "$1" "$2"; }

[ "$(run path)" = "$RETRO_LEDGER" ] || fail "path does not honor RETRO_LEDGER"

# Reads never create anything: list and search on a missing ledger are empty.
[ "$(run list --json | json_len)" = "0" ] || fail "list on a missing ledger"
run search anything | tail -n 1 | grep -qx "matches: 0" || fail "search on a missing ledger"
[ ! -e "$tmp/nested" ] || fail "list or search created the ledger directory"

id1="$(run add --project proj-a --harness codex --goal achieved \
  --helped "ran tests first" --friction "Lint autofix stripped an import" \
  --changes "none" --candidates "lint-strip x1")"
[ "$id1" = "1" ] || fail "first id was '$id1'"
[ -f "$RETRO_LEDGER" ] || fail "database file not created"

run add --project proj-b --harness claude-code --goal partial \
  --friction "flaky network test" --changes "AGENTS.md: retry rule" >/dev/null
run add --project proj-a --goal not_achieved \
  --friction "stale PR head merged" --candidates "LINT-STRIP x2" >/dev/null

if run add --project proj-a --goal maybe >/dev/null 2>&1; then
  fail "invalid --goal accepted"
fi

[ "$(run list --json | json_len)" = "3" ] || fail "list did not return 3 rows"
[ "$(run list --json | json_field 0 id)" = "3" ] || fail "list not newest first"
[ "$(run list --limit 1 --json | json_len)" = "1" ] || fail "--limit ignored"
[ "$(run list --project proj-a --json | json_len)" = "2" ] || fail "--project filter"
run list | grep -q "AGENTS.md: retry rule" || fail "text list output"

[ "$(run search lint-strip --json | json_len)" = "2" ] || fail "case-insensitive search"
[ "$(run search NETWORK --json | json_field 0 project)" = "proj-b" ] || fail "search friction"
[ "$(run search retry --json | json_len)" = "1" ] || fail "search changes"
[ "$(run search "ran tests" --json | json_len)" = "0" ] || fail "search must skip helped"
[ "$(run search % --json | json_len)" = "0" ] || fail "% must be literal"
[ "$(run search lint --project proj-b --json | json_len)" = "0" ] || fail "search --project"
run search lint-strip | tail -n 1 | grep -qx "matches: 2" || fail "search footer"

# Config file is used when RETRO_LEDGER is unset.
mkdir -p "$XDG_CONFIG_HOME/retro"
printf '{"ledger": "%s"}\n' "$tmp/from-config.sqlite" >"$XDG_CONFIG_HOME/retro/config.json"
[ "$(env -u RETRO_LEDGER python3 -I "$ledger" path)" = "$tmp/from-config.sqlite" ] \
  || fail "config ledger key ignored"

# Default path when neither is set, run outside any repository ledger.
rm "$XDG_CONFIG_HOME/retro/config.json"
[ "$(cd "$tmp" && env -u RETRO_LEDGER XDG_STATE_HOME="$tmp/state" python3 -I "$ledger" path)" \
  = "$tmp/state/retro/ledger.sqlite" ] || fail "XDG_STATE_HOME default"

# JSON Lines backend: same commands, entries kept one per line.
export RETRO_LEDGER="$tmp/repo/.agents/retro.jsonl"
[ "$(run list --json | json_len)" = "0" ] || fail "jsonl list on a missing file"
[ ! -e "$tmp/repo" ] || fail "jsonl read created the directory"
jid="$(run add --project proj-a --goal partial --friction "stale PR head merged" \
  --changes "none" --refs "owner/repo#12")"
[ "${#jid}" = "8" ] || fail "jsonl id was '$jid'"
run add --project proj-b --goal achieved --candidates "Stale PR x2" >/dev/null
[ "$(wc -l <"$RETRO_LEDGER" | tr -d ' ')" = "2" ] || fail "jsonl not one line per entry"
[ "$(run list --json | json_len)" = "2" ] || fail "jsonl list"
[ "$(run list --project proj-a --json | json_field 0 refs)" = "owner/repo#12" ] || fail "jsonl refs"
[ "$(run search STALE --json | json_len)" = "2" ] || fail "jsonl case-insensitive search"
run search stale | tail -n 1 | grep -qx "matches: 2" || fail "jsonl search footer"

# In a git repository with .agents/retro.jsonl, that file is the default.
git -C "$tmp/repo" init -q
[ "$(cd "$tmp/repo" && env -u RETRO_LEDGER python3 -I "$ledger" path)" \
  = "$(cd "$tmp/repo" && pwd -P)/.agents/retro.jsonl" ] || fail "repo ledger default"

# A planted link must never redirect writes outside the repository.
mkdir -p "$tmp/evil/.agents" && git -C "$tmp/evil" init -q
printf 'keep\n' >"$tmp/victim"
ln -s "$tmp/victim" "$tmp/evil/.agents/retro.jsonl"
if (cd "$tmp/evil" && env -u RETRO_LEDGER python3 -I "$ledger" add --project p --goal achieved) >/dev/null 2>&1; then
  fail "symlinked repo ledger accepted"
fi
[ "$(cat "$tmp/victim")" = "keep" ] || fail "symlink target was written"

# Notes. Each test runs in its own subshell on its own store, and every failure
# is reported, not only the first.
mode() { python3 -I -c 'import os, sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$1"; }
sql() { python3 -I -c 'import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.executescript(sys.argv[2]); c.close()' "$1" "$2"; }
note() { run note --source developer --happened "it broke" "$@"; }
# "slug:count:status" per problem, on one line.
problems() {
  run problems --json "$@" | python3 -I -c 'import json, sys
print(" ".join("{problem}:{count}:{status}".format(**p) for p in json.load(sys.stdin)))'
}
eq() { [ "$2" = "$3" ] || fail "$1: got '$2', want '$3'"; }
# Returns once another process holds the database, which it does for a second.
hold_lock() {
  python3 -I -c 'import pathlib, sqlite3, sys, time
c = sqlite3.connect(sys.argv[1], isolation_level=None)
c.execute("BEGIN EXCLUSIVE")
pathlib.Path("locked").touch()
time.sleep(1)
c.execute("COMMIT")' "$1" &
  local lock=$!
  while [ ! -e locked ] && kill -0 "$lock" 2>/dev/null; do sleep 0.05; done
}
refused() { if run "$@" >/dev/null 2>&1; then fail "accepted: $*"; fi; }

test_note_records_every_field() {
  run note --ref acme/app#12 --source developer --problem stale-head \
    --happened "it's; DROP TABLE notes" --tried "merge" --ran "git push" \
    --expected "a merge" --instead "rebased" --fix "check the head" --harness codex
  run notes --json | python3 -I -c 'import json, sys
(n,) = json.load(sys.stdin)
assert n.pop("created_at")
want = dict(id=1, project="acme/app", ref="acme/app#12", source="developer", harness="codex",
            problem="stale-head", happened="it\x27s; DROP TABLE notes", tried="merge", ran="git push",
            expected="a merge", instead="rebased", fix="check the head")
assert n == want, n' || fail "stored note differs"
}

test_repeated_counts_distinct_refs() {
  note --ref acme/app#1 --problem twice-on-one
  note --ref ACME/App#1 --problem Twice-On-One
  note --ref acme/app#1 --problem on-two
  note --ref acme/app@release-day --problem on-two
  note --ref acme/other#1 --problem twice-on-one
  eq "repeated" "$(problems --min 2)" "on-two:2:open"
  eq "by project" "$(problems --project acme/other)" "twice-on-one:1:open"
}

test_accepts_and_refuses_refs() {
  local ref
  for ref in acme/app#1 acme/app@q3-cleanup acme/my.app_x-y#4200000000; do
    note --ref "$ref" --problem p || fail "refused: $ref"
  done
  for ref in acme/app 'acme/app#' acme/app#0 acme/app#01 acme/app#1x app#1 '#1' 'acme/app@' \
    'acme/app@two words' acme/app@-x acme/app#1@x a/b/c#1 acme/..#1 acme/.@x \
    https://github.com/acme/app/issues/1 $'acme/app#1\nx' ''; do
    refused note --source developer --happened x --problem p --ref "$ref"
  done
  eq "stored" "$(run notes --json | json_len)" "3"
}

test_none_is_a_note_but_no_problem() {
  run note --ref acme/app#3 --source retro --none
  eq "notes" "$(run notes --ref acme/app#3 --json | json_len)" "1"
  eq "problems" "$(problems --all)" ""
  run notes --ref acme/app#3 | grep -q "nothing found" || fail "text for --none"
  refused note --ref acme/app#3 --source retro --none --problem p
  refused note --ref acme/app#3 --source retro --none --fix x
  refused note --ref acme/app#3 --source retro
  refused note --ref acme/app#3 --source retro --problem p
  refused note --ref acme/app#3 --source retro --problem p --happened " "
}

test_notes_filters() {
  note --ref acme/app#1 --problem p
  note --ref acme/app#11 --problem p
  note --ref acme/app#1 --project acme/tools --problem p
  eq "by ref" "$(run notes --ref Acme/app#1 --json | json_len)" "2"
  eq "by project" "$(run notes --project acme/tools --json | json_field 0 ref)" "acme/app#1"
  eq "by both" "$(run notes --ref acme/app#11 --project acme/tools --json | json_len)" "0"
}

test_decided_problem_is_not_offered_again() {
  local status
  for status in accepted rejected; do
    note --ref acme/app#1 --problem "$status-one"
    note --ref acme/app#2 --problem "$status-one"
    run problem "$status-one" --project acme/app --status "$status"
    note --ref acme/app#3 --problem "$status-one"
  done
  eq "offered" "$(problems)" ""
  eq "known" "$(problems --all | tr ' ' '\n' | sort | xargs)" "accepted-one:3:accepted rejected-one:3:rejected"
}

test_asked_problem_stays_listed() {
  note --ref acme/app#1 --problem p
  note --ref acme/app#1 --project acme/other --problem p
  run problem p --project acme/app --status asked --link https://user:pw@example.com/q/1
  note --ref acme/app#2 --problem p
  eq "asked" "$(problems --project acme/app)" "p:2:asked"
  sql "$RETRO_NOTES" "UPDATE problems SET updated_at = '2026-01-02T03:04:05+00:00'"
  note --ref acme/app#3 --problem p
  eq "asked at" "$(run problems --project acme/app --json | json_field 0 status_at)" "2026-01-02T03:04:05+00:00"
  eq "never asked" "$(run problems --project acme/other --json | json_field 0 status_at)" "None"
  eq "other project" "$(problems --project acme/other)" "p:1:open"
  eq "link" "$(run problems --project acme/app --json | json_field 0 link)" "https://example.com/q/1"
}

test_new_note_reopens_a_fixed_problem() {
  note --ref acme/app#1 --problem p
  run problem p --project acme/app --status accepted --link https://example.com/i/9
  run problem p --project acme/app --status fixed
  eq "fixed" "$(problems)" ""
  run note --ref acme/app#2 --source retro --none
  note --ref acme/app#2 --problem other
  note --ref acme/app#2 --project acme/other --problem p
  eq "still fixed" "$(problems --project acme/app)" "other:1:open"
  note --ref acme/app#2 --problem p
  eq "reopened" "$(problems --project acme/app --min 2)" "p:2:open"
  eq "link kept" "$(run problems --min 2 --json | json_field 0 link)" "https://example.com/i/9"
}

test_problem_refuses_what_nobody_noted() {
  note --ref acme/app#1 --problem p
  run problem p --project acme/app --status asked
  refused problem typo --project acme/app --status fixed
  refused problem p --project acme/other --status fixed
  refused problem p --project acme/app --status open
  refused problem p --project acme/app --status fixed --link 'javascript:alert(1)'
  eq "unchanged" "$(problems --all)" "p:1:asked"
}

test_reads_create_nothing() {
  eq "notes" "$(run notes --json)" "[]"
  eq "problems" "$(run problems --json)" "[]"
  [ ! -e "$(dirname "$RETRO_NOTES")" ] || fail "a read created the store"
}

test_store_ignores_the_ledger_setting() {
  mkdir -p "$PWD/repo/.agents"
  git -C "$PWD/repo" init -q
  : >"$PWD/repo/.agents/retro.jsonl"
  export RETRO_LEDGER="$PWD/repo/.agents/retro.jsonl" XDG_STATE_HOME="$PWD/state"
  (cd repo && env -u RETRO_NOTES python3 -I "$ledger" note --ref acme/app#1 --source session --none)
  [ -f state/retro/ledger.sqlite ] || fail "note not in the default store"
  [ ! -s repo/.agents/retro.jsonl ] || fail "note written to the repository"
  if RETRO_NOTES=notes.sqlite note --ref acme/app#1 --problem p 2>/dev/null; then fail "relative path accepted"; fi
  if RETRO_NOTES="$PWD/n.jsonl" note --ref acme/app#1 --problem p 2>/dev/null; then fail ".jsonl accepted"; fi
}

test_store_stays_out_of_repositories() {
  mkdir -p repo/.agents repo/sub plain/.agents
  git -C repo init -q
  : >plain/.agents/retro.jsonl
  ln -s "$PWD/plain/.agents/retro.jsonl" to-jsonl.sqlite
  ln -s "$PWD/repo/sub" to-repo
  local path
  for path in to-jsonl.sqlite repo/notes.sqlite repo/sub/new/notes.sqlite to-repo/notes.sqlite; do
    RETRO_NOTES="$PWD/$path" refused note --ref acme/app#1 --source session --none
  done
  [ ! -s plain/.agents/retro.jsonl ] || fail "note written through a link to a .jsonl file"
  eq "repository" "$(git -C repo status --porcelain)" ""
  ln -s "$PWD/plain/real.sqlite" link.sqlite
  RETRO_NOTES="$PWD/plain/real.sqlite" note --ref acme/app#1 --problem p
  RETRO_NOTES="$PWD/link.sqlite" note --ref acme/app#2 --problem p
  eq "through a good link" "$(RETRO_NOTES="$PWD/plain/real.sqlite" problems)" "p:2:open"
}

test_unrelated_file_is_left_alone() {
  umask 022
  echo "my shopping list" >list.txt
  RETRO_NOTES="$PWD/list.txt" refused note --ref acme/app#1 --source session --none
  eq "unrelated file" "$(mode list.txt) $(cat list.txt)" "0o644 my shopping list"
}

# Exit status of ledger.py, or "hung" after ten seconds.
status_of() {
  python3 -I -c 'import subprocess, sys
try:
    print(subprocess.run(sys.argv[1:], capture_output=True, timeout=10).returncode)
except subprocess.TimeoutExpired:
    print("hung")' python3 -I "$ledger" "$@"
}

test_unreachable_store_is_an_error() {
  mkfifo pipe.sqlite pipe.jsonl
  mkdir directory.sqlite closed
  ln -s "$PWD/missing.sqlite" dangling.sqlite
  ln -s "$PWD/missing-dir" dangling-dir
  : >closed/store.sqlite
  chmod 000 closed
  local store stores="pipe.sqlite directory.sqlite dangling.sqlite dangling-dir/n.sqlite"
  # Why: root reads every directory, so the case proves nothing there.
  [ "$(id -u)" = 0 ] || stores="$stores closed/store.sqlite"
  local got=""
  for store in $stores; do
    export RETRO_NOTES="$PWD/$store" RETRO_LEDGER="$PWD/$store"
    got="$got $store:$(status_of notes)$(status_of problems)$(status_of note --ref acme/app#1 --source x --none)$(status_of list)"
  done
  chmod 700 closed
  export RETRO_LEDGER="$PWD/pipe.jsonl"
  got="$got pipe.jsonl:$(status_of list)"
  local want=""
  for store in $stores; do want="$want $store:1111"; done
  eq "exit statuses" "$got" "$want pipe.jsonl:1"
  [ ! -e missing.sqlite ] && [ ! -e missing-dir ] || fail "a dangling link was followed"
}

test_old_ledger_upgrades_once() {
  sql "$PWD/old.sqlite" "CREATE TABLE entries (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL,
    project TEXT NOT NULL, harness TEXT, goal TEXT, helped TEXT, friction TEXT, changes TEXT, candidates TEXT);"
  export RETRO_LEDGER="$PWD/old.sqlite"
  local n pids=()
  hold_lock "$RETRO_LEDGER"
  for n in $(seq 1 20); do
    run add --project p --goal achieved --refs "acme/app#$n" &
    pids+=("$!")
  done
  for n in "${pids[@]}"; do wait "$n" || fail "a concurrent add failed"; done
  eq "entries" "$(run list --json | json_len)" "20"
}

test_store_is_private() {
  umask 022
  mkdir shared
  export RETRO_NOTES="$PWD/shared/a/b/notes.sqlite"
  note --ref acme/app#1 --problem p
  eq "modes" "$(mode shared) $(mode shared/a) $(mode shared/a/b) $(mode "$RETRO_NOTES")" "0o755 0o700 0o700 0o600"
  RETRO_LEDGER="$PWD/entries/ledger.sqlite" run add --project p --goal achieved
  eq "entries store" "$(mode entries) $(mode entries/ledger.sqlite)" "0o700 0o600"
}

test_existing_ledger_keeps_working() {
  umask 022
  sql "$PWD/old.sqlite" "CREATE TABLE entries (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL,
    project TEXT NOT NULL, harness TEXT, goal TEXT, helped TEXT, friction TEXT, changes TEXT, candidates TEXT);
    INSERT INTO entries (created_at, project, friction) VALUES ('2026-01-01', 'p', 'old entry');"
  export RETRO_LEDGER="$PWD/old.sqlite" RETRO_NOTES="$PWD/old.sqlite"
  eq "no notes yet" "$(run notes --json) $(run problems --json)" "[] []"
  eq "mode before" "$(mode old.sqlite)" "0o644"
  note --ref acme/app#1 --problem p
  eq "mode after a note" "$(mode old.sqlite)" "0o600"
  eq "old entry" "$(run list --json | json_field 0 friction)" "old entry"
  run add --project p --goal achieved --refs acme/app#1
  eq "entries" "$(run list --json | json_len)" "2"
  eq "notes" "$(problems)" "p:1:open"
}

test_writers_wait_for_each_other() {
  local n pids=()
  for n in $(seq 1 20); do
    note --ref "acme/app#$n" --problem p >/dev/null &
    pids+=("$!")
  done
  for n in "${pids[@]}"; do wait "$n" || fail "a concurrent first write failed"; done
  eq "all kept" "$(problems)" "p:20:open"
  hold_lock "$RETRO_NOTES"
  note --ref acme/app#21 --problem p || fail "did not wait for the lock"
  eq "after the lock" "$(problems)" "p:21:open"
}

test_text_is_listed_as_data() {
  note --ref acme/app#1 --problem p --tried $'a\n#9 forged | line\e[31m\xe2\x80\xa8b'
  run notes | grep -qx '  tried: a #9 forged | line \[31m b' || fail "control characters listed: $(run notes)"
  note --ref acme/app#2 --problem p --tried "$(printf '%2000s' '' | tr ' ' x)"
  refused note --ref acme/app#3 --source developer --problem p --happened "$(printf '%2001s' '' | tr ' ' x)"
  refused note --ref acme/app#3 --source developer --problem p --happened $'\xff'
  eq "stored" "$(run notes --json | json_len)" "2"
}

failed=0
for name in $(compgen -A function test_); do
  mkdir "$tmp/$name"
  # Why: calling the subshell in a condition would turn errexit off inside it.
  set +e
  (
    set -e
    cd "$tmp/$name"
    export RETRO_NOTES="$PWD/store/notes.sqlite"
    "$name" >/dev/null
  )
  status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    echo "FAIL: $name" >&2
    failed=1
  fi
done
[ "$failed" = 0 ] || exit 1

echo "ledger_test: ok"
