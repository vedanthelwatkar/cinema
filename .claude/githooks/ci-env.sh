#!/usr/bin/env bash
# Sourced by the local gate runner (`make pipe`). Sets the values that CI reads from repository
# variables, so the hygiene and file checks run locally with the same word lists. The tooling
# words and paths live here because only CLAUDE.md and .claude/ may contain them; the other
# organisations' names come from the local-only rule file, as in the hooks.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
_names="$(other_names_regex)"
export HYGIENE_PATTERN="${TOOL_WORDS}${_names:+|$_names}"
export HYGIENE_PATTERN_ALL_FILES="${_names}"
export TOOLING_PATHS="CLAUDE.md .claude"
export LOCAL_ONLY_GLOBS=".claude/progress/* .claude/settings.local.json"
unset _names
