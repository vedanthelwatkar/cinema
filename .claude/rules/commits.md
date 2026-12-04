# Commits and repo hygiene

- Commit messages are a **single line**. No body.
- **Never** add a `Co-Authored-By` trailer or a "Generated with …" line.
- **No mention of Claude, Claude Code or Anthropic anywhere in the repo**:
  committed files, commit messages, branch names, PR titles/descriptions.
- `CLAUDE.md` and `.claude/` are excluded via `.git/info/exclude` (not
  `.gitignore`, so the word stays out of the repo). Never commit them.
- Before every commit, grep the staged files (binaries included) for
  `claude|anthropic` and stop if anything matches.
