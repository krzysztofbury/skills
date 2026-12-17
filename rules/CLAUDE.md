## Claude Code

These rules apply only to Claude Code and are appended to its generated rules
file (`~/.claude/CLAUDE.md` or `~/.claude/AGENTS.md`) by `scripts/install.sh`.

- In a REPL or code-mode script, write a character itself or build it
  (`String.fromCharCode(0x2014)` in JavaScript, `chr(0x2014)` in Python),
  never as a `\uXXXX` escape: Claude Code's auto-mode safety check cannot read
  escaped code and refuses to run it.
- Prefer Claude Code's per-session scratchpad directory for disposable files:
  the `block-dangerous.sh` hook recognizes it automatically so cleanup runs
  without prompting.
