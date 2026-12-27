# agy-fast Routing

Pack N ops into 1 `agy-fast` call (`9600B` cap) instead of sequential edits or shell `find`/`grep` chains.

- **Read**: `1–2` known-small files `<=800L` → whole `read_file`; known ranges / `>800L` → ranged `read_file`; unknown-length / `>=3` large → `quick_outline` (`mode: "skeleton"`) first; symbols → `read_slices`.
- **Search**: Always use 1 `batch_search` (not `Bash`/`run_command` `find`/`grep`/`rg`) for repo discovery, caller tracing, or `>=2` queries; searches `.github/` & `.agents/` by default.
- **Edit**: `>=2` files or edit/create+build/test → `apply_edits` (atomic default) + `verify`/`verifyCommands`. Single-file edits without verify stay on `edit_file`. Never write in Plan Mode.
- **Checks**: `>=2` cmds or `>10KB` logs → `run_checks` (`60s`/cmd default, `150s` budget; omit `outputMode` on builds/tests; 1 cmd/stdout → `run_command`).
- **Hygiene**: Check `SessionStart` snapshot before `ls`/`git status`; plain `toolSummary`; no 2 parallel calls to same tool; inspect `Full output saved:` via ranged `read_file`/`batch_search`; split giant writes.
- **Subagents/swarm** (no MCP): `read_file` + `CLI:` from `SessionStart` (`agy-fast-mcp --cli --help`).
