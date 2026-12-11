# Commits and repo hygiene

- Commit messages are a **single line**. No body.
- **Never** add a `Co-Authored-By` trailer or a "Generated with …" line.
- Commit messages, branch names and PR titles/descriptions **never mention Claude, Claude
  Code or Anthropic**.
- `CLAUDE.md` and `.claude/` (skills, agents, rules, `settings.json`) are **tracked on
  purpose**, so the tooling comes with every clone, master included.
- `.claude/progress/`, `.claude/settings.local.json` and `.claude/rules/*.local.md` stay
  local: `.claude/.gitignore` lists them (the root `.gitignore` can't name this folder), and
  `.git/info/exclude` repeats them. Never commit them.
- Outside `CLAUDE.md` and `.claude/`, no committed file mentions Claude or Anthropic.
  Before every commit, grep the staged files (binaries included) **excluding those two
  paths** for `claude|anthropic` and stop if anything matches.
