#!/usr/bin/env python3
"""Retro ledger and notes: retrospective entries, and problems met on the way.

Standard library only. Run as `python3 -I scripts/ledger.py <command>`.

Ledger path, first match wins:
  1. environment variable RETRO_LEDGER
  2. key "ledger" in ~/.config/retro/config.json (XDG_CONFIG_HOME honored)
  3. .agents/retro.jsonl in the current git repository, if that file exists
  4. ${XDG_STATE_HOME:-~/.local/state}/retro/ledger.sqlite

A path ending in .jsonl is an append-only JSON Lines file, one entry per line,
meant to be committed with the project so the history is reviewable and
merges cleanly. Any other path is a SQLite database.

Notes (note, notes, problems, problem) can hold private context, so they
ignore the ledger settings above and always live in a SQLite database outside
the project: RETRO_NOTES (an absolute path), else item 4.
"""

import argparse
import json
import os
import re
import secrets
import stat
import sqlite3
import subprocess
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

GOALS = ("achieved", "partial", "not_achieved")
FIELDS = (
    "id",
    "created_at",
    "project",
    "harness",
    "goal",
    "helped",
    "friction",
    "changes",
    "candidates",
    "refs",
)
TEXT_FIELDS = ("helped", "friction", "changes", "candidates", "refs")
SCHEMA = """
CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY,
    created_at TEXT NOT NULL,
    project TEXT NOT NULL,
    harness TEXT,
    goal TEXT CHECK (goal IN ('achieved', 'partial', 'not_achieved')),
    helped TEXT,
    friction TEXT,
    changes TEXT,
    candidates TEXT,
    refs TEXT
)
"""
REPO_LEDGER = Path(".agents") / "retro.jsonl"
BUSY_TIMEOUT_SECONDS = 30
NOTE_TEXT_LIMIT = 2000
NOTE_TEXT_FIELDS = ("happened", "tried", "ran", "expected", "instead", "fix")
NOTE_FIELDS = (
    ("id", "created_at", "project", "ref", "source", "harness", "problem")
    + NOTE_TEXT_FIELDS
)
STATUSES = ("asked", "accepted", "rejected", "fixed")
NOTES_SCHEMA = (
    """
CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY,
    created_at TEXT NOT NULL,
    project TEXT NOT NULL,
    ref TEXT NOT NULL,
    source TEXT NOT NULL,
    harness TEXT,
    problem TEXT,
    happened TEXT,
    tried TEXT,
    ran TEXT,
    expected TEXT,
    instead TEXT,
    fix TEXT
)
""",
    """
CREATE TABLE IF NOT EXISTS problems (
    project TEXT NOT NULL,
    slug TEXT NOT NULL,
    status TEXT NOT NULL
        CHECK (status IN ('open', 'asked', 'accepted', 'rejected', 'fixed')),
    link TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project, slug)
)
""",
)
REPOSITORY = r"[a-z0-9][a-z0-9_-]{0,63}/(?!\.{1,2}(?:[#@]|$))[a-z0-9._-]{1,100}"
REF = re.compile(rf"({REPOSITORY})(?:#[1-9][0-9]{{0,9}}|@[a-z0-9][a-z0-9._-]{{0,39}})")
SLUG = re.compile(r"(?=.{1,60}$)[a-z0-9]+(?:-[a-z0-9]+)*")


class LedgerError(Exception):
    pass


def _env_dir(name, fallback):
    value = os.environ.get(name, "")
    return Path(value).expanduser() if value else Path.home() / fallback


def config_path():
    return _env_dir("XDG_CONFIG_HOME", ".config") / "retro" / "config.json"


def ledger_path():
    env = os.environ.get("RETRO_LEDGER", "")
    if env:
        return Path(env).expanduser()
    cfg = config_path()
    if cfg.is_file():
        try:
            data = json.loads(cfg.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise LedgerError(f"cannot read {cfg}: {exc}") from exc
        if not isinstance(data, dict):
            raise LedgerError(f"{cfg} must contain a JSON object")
        value = data.get("ledger")
        if value:
            if not isinstance(value, str):
                raise LedgerError(f'{cfg}: "ledger" must be a string path')
            return Path(value).expanduser()
    top = _git("rev-parse", "--show-toplevel")
    if top:
        candidate = Path(top) / REPO_LEDGER
        if candidate.is_file():
            root = Path(top).resolve()
            if candidate.is_symlink() or root not in candidate.resolve().parents:
                raise LedgerError(
                    f"{candidate} is a link or leaves the repository; refusing it"
                )
            return candidate
    return default_store_path()


def default_store_path():
    return _env_dir("XDG_STATE_HOME", ".local/state") / "retro" / "ledger.sqlite"


def notes_path():
    env = os.environ.get("RETRO_NOTES", "")
    path = Path(env).expanduser() if env else default_store_path()
    if not path.is_absolute():
        raise LedgerError(
            f"notes path {path} is relative and could land in a repository;"
            " use an absolute path"
        )
    target = Path(os.path.realpath(path))
    if is_jsonl(path) or is_jsonl(target):
        raise LedgerError(f"notes are kept in SQLite, not in a .jsonl file: {path}")
    for directory in target.parents:
        if (directory / ".git").exists():
            raise LedgerError(
                f"notes path {path} is inside the git repository {directory};"
                " set RETRO_NOTES to a path outside every repository"
            )
    return path


def is_jsonl(path):
    return path.suffix == ".jsonl"


def store_exists(path):
    """False only when nothing is there; a store that cannot be used is an error."""
    try:
        mode = os.stat(path).st_mode
    except FileNotFoundError:
        for part in (path, *path.parents):
            if part.is_symlink() and not part.exists():
                raise LedgerError(f"{part} is a link to a missing target") from None
        return False
    if not stat.S_ISREG(mode):
        raise LedgerError(f"{path} is not a regular file")
    return True


def jsonl_rows():
    """All entries of a JSON Lines ledger; a missing file has none."""
    path = ledger_path()
    if not store_exists(path):
        return []
    rows = []
    with path.open(encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except ValueError as exc:
                raise LedgerError(f"{path}:{number}: not JSON: {exc}") from exc
            if not isinstance(item, dict):
                raise LedgerError(f"{path}:{number}: entry must be an object")
            rows.append({key: item.get(key) for key in FIELDS})
    return rows


def jsonl_append(entry):
    path = ledger_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o644)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise LedgerError(f"{path} is not a regular file")
    with os.fdopen(fd, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry, ensure_ascii=False, sort_keys=False) + "\n")


def create_private(path):
    """Create a missing database file as 0600, and each missing directory as 0700."""
    if store_exists(path):
        return
    missing = [d for d in (path.parent, *path.parent.parents) if not d.exists()]
    for directory in reversed(missing):
        directory.mkdir(mode=0o700, exist_ok=True)
    os.close(os.open(path, os.O_RDWR | os.O_CREAT, 0o600))


@contextmanager
def notes_transaction():
    """One write to the notes store: all of it lands, or none of it."""
    path = notes_path()
    create_private(path)
    conn = sqlite3.connect(
        str(path), timeout=BUSY_TIMEOUT_SECONDS, isolation_level=None
    )
    try:
        # Why: a read lock upgraded later can fail at once, past the busy timeout.
        conn.execute("BEGIN IMMEDIATE")
        # Why: only now is the file known to be a database, not an unrelated file.
        if os.name == "posix" and os.stat(path).st_mode & 0o077:
            os.chmod(path, 0o600)
        for statement in NOTES_SCHEMA:
            conn.execute(statement)
        yield conn
        conn.execute("COMMIT")
    finally:
        conn.close()


def connect():
    """Open the ledger for writing, creating it on first use."""
    path = ledger_path()
    create_private(path)
    conn = sqlite3.connect(str(path), timeout=BUSY_TIMEOUT_SECONDS)
    conn.row_factory = sqlite3.Row
    # Why: two writers that both miss the column would both add it.
    conn.execute("BEGIN IMMEDIATE")
    conn.execute(SCHEMA)
    columns = {row[1] for row in conn.execute("PRAGMA table_info(entries)")}
    if "refs" not in columns:
        conn.execute("ALTER TABLE entries ADD COLUMN refs TEXT")
    conn.commit()
    return conn


def read_rows(sql, params):
    """Ledger entries of a read-only query."""
    return [
        {key: row.get(key) for key in FIELDS}
        for row in query(ledger_path(), sql, params)
    ]


def query(path, sql, params):
    """Run a query read-only. A missing database has no rows; nothing is created."""
    if not store_exists(path):
        return []
    conn = sqlite3.connect(
        f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=BUSY_TIMEOUT_SECONDS
    )
    conn.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in conn.execute(sql, params).fetchall()]
    except sqlite3.OperationalError as error:
        if "no such table" in str(error):
            return []
        raise
    finally:
        conn.close()


def _git(*args):
    try:
        out = subprocess.run(
            ["git", *args],
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return out.stdout.strip() if out.returncode == 0 else ""


def _strip_credentials(url):
    """Drop user:password@ from an http(s) remote so tokens never reach the ledger."""
    parts = urlsplit(url)
    if parts.scheme in ("http", "https") and "@" in parts.netloc:
        host = parts.netloc.rsplit("@", 1)[1]
        return urlunsplit((parts.scheme, host, parts.path, parts.query, parts.fragment))
    return url


def detect_project():
    """Remote URL of origin when available, else the git toplevel path."""
    remote = _git("remote", "get-url", "origin")
    project = _strip_credentials(remote) if remote else _git(
        "rev-parse", "--show-toplevel"
    )
    if not project:
        raise LedgerError(
            "cannot detect project: not in a git repository; pass --project"
        )
    return project


def _like(pattern):
    escaped = (
        pattern.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    )
    return f"%{escaped}%"


def _emit(rows, as_json, footer=None):
    items = [dict(row) for row in rows]
    if as_json:
        print(json.dumps(items, indent=2, ensure_ascii=False))
        return
    for item in items:
        print(
            f"#{item['id']} {item['created_at']} | {item['harness'] or '-'}"
            f" | {item['project']} | goal: {item['goal'] or '-'}"
        )
        for key in TEXT_FIELDS:
            if item[key]:
                print(f"  {key}: {item[key]}")
    if footer is not None:
        print(footer)


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def cmd_add(args):
    project = args.project or detect_project()
    created_at = _now()
    values = {key: getattr(args, key) for key in ("harness", "goal") + TEXT_FIELDS}
    if is_jsonl(ledger_path()):
        new_id = secrets.token_hex(4)
        entry = {"id": new_id, "created_at": created_at, "project": project}
        entry.update({key: value for key, value in values.items() if value})
        jsonl_append(entry)
    else:
        with connect() as conn:
            cur = conn.execute(
                "INSERT INTO entries (created_at, project, harness, goal, helped,"
                " friction, changes, candidates, refs)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (created_at, project) + tuple(values.values()),
            )
            new_id = cur.lastrowid
        conn.close()
    if args.json:
        print(json.dumps({"id": new_id, "created_at": created_at, "project": project}))
    else:
        print(new_id)


def _newest_first(rows):
    return sorted(rows, key=lambda row: row["created_at"] or "", reverse=True)


def cmd_list(args):
    if is_jsonl(ledger_path()):
        rows = [r for r in jsonl_rows() if not args.project or r["project"] == args.project]
        _emit(_newest_first(rows)[: args.limit], args.json)
        return
    sql = "SELECT * FROM entries"
    params = []
    if args.project:
        sql += " WHERE project = ?"
        params.append(args.project)
    sql += " ORDER BY created_at DESC, id DESC LIMIT ?"
    params.append(args.limit)
    rows = read_rows(sql, params)
    _emit(rows, args.json)


def cmd_search(args):
    if is_jsonl(ledger_path()):
        needle = args.pattern.casefold()
        rows = [
            r
            for r in jsonl_rows()
            if (not args.project or r["project"] == args.project)
            and any(needle in (r[key] or "").casefold() for key in TEXT_FIELDS[1:4])
        ]
        rows = _newest_first(rows)
        _emit(rows, args.json, footer=f"matches: {len(rows)}")
        return
    like = _like(args.pattern)
    sql = (
        "SELECT * FROM entries WHERE (friction LIKE ? ESCAPE '\\'"
        " OR changes LIKE ? ESCAPE '\\' OR candidates LIKE ? ESCAPE '\\')"
    )
    params = [like, like, like]
    if args.project:
        sql += " AND project = ?"
        params.append(args.project)
    sql += " ORDER BY created_at DESC, id DESC"
    rows = read_rows(sql, params)
    _emit(rows, args.json, footer=f"matches: {len(rows)}")


def cmd_path(_args):
    print(ledger_path())


def ref_arg(value):
    ref = value.strip().lower()
    if not REF.fullmatch(ref):
        raise argparse.ArgumentTypeError(
            f"{value!r} is neither owner/repo#N nor owner/repo@short-label"
        )
    return ref


def project_arg(value):
    project = value.strip().lower()
    if not re.fullmatch(REPOSITORY, project):
        raise argparse.ArgumentTypeError(f"{value!r} is not owner/repo")
    return project


def slug_arg(value):
    slug = value.strip().lower()
    if not SLUG.fullmatch(slug):
        raise argparse.ArgumentTypeError(
            f"{value!r} is not a slug: letters, digits and single hyphens, up to 60"
        )
    return slug


def text_arg(value):
    text = value.strip()
    if len(text) > NOTE_TEXT_LIMIT:
        raise argparse.ArgumentTypeError(
            f"{len(text)} characters; summarize it in at most {NOTE_TEXT_LIMIT}"
        )
    try:
        text.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise argparse.ArgumentTypeError("not valid UTF-8 text") from exc
    return text or None


def link_arg(value):
    link = value.strip()
    try:
        parts = urlsplit(link)
        valid = parts.scheme in ("http", "https") and parts.hostname
    except ValueError:
        valid = False
    if not valid or not link.isprintable() or " " in link:
        raise argparse.ArgumentTypeError("not an http(s) URL")
    return _strip_credentials(link)


def count_arg(value):
    try:
        count = int(value)
    except ValueError:
        count = 0
    if count < 1:
        raise argparse.ArgumentTypeError(f"{value!r} is not a number of 1 or more")
    return count


def cmd_note(args):
    details = {key: getattr(args, key) for key in ("problem",) + NOTE_TEXT_FIELDS}
    if args.none and any(value is not None for value in details.values()):
        raise LedgerError("--none records that nothing was found; drop the other details")
    if not args.none and not (args.problem and args.happened):
        raise LedgerError("a note needs --problem and --happened, or --none")
    project = args.project or REF.fullmatch(args.ref).group(1)
    with notes_transaction() as conn:
        cur = conn.execute(
            "INSERT INTO notes (created_at, project, ref, source, harness, problem,"
            " happened, tried, ran, expected, instead, fix)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (_now(), project, args.ref, args.source, args.harness)
            + tuple(details.values()),
        )
        conn.execute(
            "UPDATE problems SET status = 'open', updated_at = ?"
            " WHERE project = ? AND slug = ? AND status = 'fixed'",
            (_now(), project, args.problem),
        )
    print(cur.lastrowid)


def _one_line(text):
    """Stored text on one line, so it cannot pose as another line of the listing."""
    return " ".join("".join(c if c.isprintable() else " " for c in text).split())


def cmd_notes(args):
    rows = query(
        notes_path(),
        f"SELECT {', '.join(NOTE_FIELDS)} FROM notes"
        " WHERE (? IS NULL OR ref = ?) AND (? IS NULL OR project = ?)"
        " ORDER BY id DESC",
        (args.ref, args.ref, args.project, args.project),
    )
    if args.json:
        print(json.dumps(rows, indent=2, ensure_ascii=False))
        return
    for row in rows:
        print(
            f"#{row['id']} {row['created_at']} | {row['ref']} | {row['source']}"
            f" | {row['problem'] or 'nothing found'}"
        )
        if row["project"] != REF.fullmatch(row["ref"]).group(1):
            print(f"  project: {row['project']}")
        for key in ("harness",) + NOTE_TEXT_FIELDS:
            if row[key]:
                print(f"  {key}: {_one_line(row[key])}")
    print(f"notes: {len(rows)}")


def cmd_problems(args):
    rows = query(
        notes_path(),
        "SELECT n.project, n.problem, COALESCE(p.status, 'open') AS status, p.link,"
        " p.updated_at AS status_at,"
        " COUNT(DISTINCT n.ref) AS count, GROUP_CONCAT(DISTINCT n.ref) AS refs,"
        " MIN(n.created_at) AS first_at, MAX(n.created_at) AS last_at"
        " FROM notes n"
        " LEFT JOIN problems p ON p.project = n.project AND p.slug = n.problem"
        " WHERE n.problem IS NOT NULL AND (? IS NULL OR n.project = ?)"
        " AND (? OR COALESCE(p.status, 'open') IN ('open', 'asked'))"
        " GROUP BY n.project, n.problem HAVING COUNT(DISTINCT n.ref) >= ?"
        " ORDER BY COUNT(DISTINCT n.ref) DESC, last_at DESC, n.project, n.problem",
        (args.project, args.project, args.all, args.min),
    )
    for row in rows:
        row["refs"] = sorted(row["refs"].split(","))
    if args.json:
        print(json.dumps(rows, indent=2, ensure_ascii=False))
        return
    for row in rows:
        link = f" | {row['link']}" if row["link"] else ""
        print(
            f"{row['problem']} | {row['project']} | {row['status']}"
            f" | refs: {row['count']} ({', '.join(row['refs'])}){link}"
        )
    print(f"problems: {len(rows)}")


def cmd_problem(args):
    with notes_transaction() as conn:
        known = conn.execute(
            "SELECT 1 FROM notes WHERE project = ? AND problem = ? LIMIT 1",
            (args.project, args.slug),
        ).fetchone()
        if not known:
            raise LedgerError(f"no note names problem {args.slug} in {args.project}")
        conn.execute(
            "INSERT INTO problems (project, slug, status, link, updated_at)"
            " VALUES (?, ?, ?, ?, ?)"
            " ON CONFLICT (project, slug) DO UPDATE SET status = excluded.status,"
            " link = COALESCE(excluded.link, link), updated_at = excluded.updated_at",
            (args.project, args.slug, args.status, args.link, _now()),
        )
    print(f"{args.slug} | {args.project} | {args.status}")


def build_parser():
    parser = argparse.ArgumentParser(
        prog="ledger.py", description="Retro ledger (JSON Lines or SQLite)."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    add = sub.add_parser("add", help="record one retro entry")
    add.add_argument(
        "--project",
        help="project id; default: git remote origin URL, else git toplevel path",
    )
    add.add_argument("--harness", help="for example claude-code, codex, opencode")
    add.add_argument("--goal", choices=GOALS, help="session goal outcome")
    add.add_argument("--helped", help="practice that helped")
    add.add_argument("--friction", help="problem and confirmed cause or hypothesis")
    add.add_argument("--changes", help="files actually changed, or none")
    add.add_argument("--candidates", help="pattern and occurrence count, or none")
    add.add_argument("--refs", help="issue or pull request links the entry is about")
    add.add_argument("--json", action="store_true", help="print JSON")
    add.set_defaults(func=cmd_add)

    lst = sub.add_parser("list", help="show recent entries, newest first")
    lst.add_argument("--project", help="exact project id to filter on")
    lst.add_argument("--limit", type=int, default=20, help="default 20")
    lst.add_argument("--json", action="store_true", help="print JSON")
    lst.set_defaults(func=cmd_list)

    srch = sub.add_parser(
        "search",
        help="case-insensitive substring search over friction, changes, candidates",
    )
    srch.add_argument("pattern", help="text to look for (no wildcards needed)")
    srch.add_argument("--project", help="exact project id to filter on")
    srch.add_argument("--json", action="store_true", help="print JSON")
    srch.set_defaults(func=cmd_search)

    pth = sub.add_parser("path", help="print the resolved ledger path")
    pth.set_defaults(func=cmd_path)

    note = sub.add_parser("note", help="note a problem met during work, outside the project")
    note.add_argument(
        "--ref",
        type=ref_arg,
        required=True,
        help="owner/repo#N, or owner/repo@short-label for work without an issue",
    )
    note.add_argument(
        "--source",
        type=slug_arg,
        required=True,
        help="who notes it: a role such as developer, or session",
    )
    note.add_argument("--problem", type=slug_arg, help="slug; reuse one from problems --all")
    note.add_argument("--happened", type=text_arg, help="what got in the way")
    note.add_argument("--tried", type=text_arg, help="what you were trying to do")
    note.add_argument("--ran", type=text_arg, help="the command or step")
    note.add_argument("--expected", type=text_arg, help="what should have happened")
    note.add_argument("--instead", type=text_arg, help="what you did instead")
    note.add_argument("--fix", type=text_arg, help="what would prevent it")
    note.add_argument("--harness", type=text_arg, help="for example claude-code, codex")
    note.add_argument(
        "--project", type=project_arg, help="owner/repo; default: the one in --ref"
    )
    note.add_argument(
        "--none", action="store_true", help="a retro looked and found nothing"
    )
    note.set_defaults(func=cmd_note)

    notes = sub.add_parser("notes", help="show notes, newest first")
    notes.add_argument("--ref", type=ref_arg, help="only this issue or label")
    notes.add_argument("--project", type=project_arg, help="only this owner/repo")
    notes.add_argument("--json", action="store_true", help="print JSON")
    notes.set_defaults(func=cmd_notes)

    probs = sub.add_parser(
        "problems", help="open problems with the number of distinct refs behind each"
    )
    probs.add_argument("--project", type=project_arg, help="only this owner/repo")
    probs.add_argument(
        "--min", type=count_arg, default=1, help="least distinct refs; 2 means repeated"
    )
    probs.add_argument(
        "--all", action="store_true", help="include accepted, rejected and fixed ones"
    )
    probs.add_argument("--json", action="store_true", help="print JSON")
    probs.set_defaults(func=cmd_problems)

    prob = sub.add_parser("problem", help="record what became of a noted problem")
    prob.add_argument("slug", type=slug_arg)
    prob.add_argument("--project", type=project_arg, required=True, help="owner/repo")
    prob.add_argument("--status", choices=STATUSES, required=True)
    prob.add_argument("--link", type=link_arg, help="the issue or answer behind it")
    prob.set_defaults(func=cmd_problem)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        args.func(args)
    except (LedgerError, sqlite3.Error, OSError) as exc:
        print(f"ledger.py: error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
