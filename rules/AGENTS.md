# agy-fast Routing

`read_file` skips cloud review (~7ms); `edit_file`, `write_file`, shell & MCP incur ~1s serial review each. Pack N ops into 1 `agy-fast` call (`1/N` reviews & turns).

- **Read**: `1–2` known-small files `<=800L` → whole `read_file`; known ranges / `>800L` → ranged `read_file`; unknown-length / `>=3` large files → `quick_outline` (`mode: "skeleton"`) first; named symbols → `read_slices`.
- **Search**: `>=2` queries → pack all into 1 `batch_search`.
- **Edit**: `>=2` files, or edit/create + build/test → `apply_edits` (atomic default) with `verify`/`verifyCommands` (no `edit_file`→shell ping-pong). Single-file edits without verify stay on `edit_file`. Never write in Plan Mode.
- **Checks**: `>=2` cmds or `>10KB` logs → `run_checks` (`<=45s`; omit `outputMode` on builds/tests; never `sleep`/`until`/`while` poll loops; 1 cmd / stdout probe → `run_command`).
- **Hygiene**: Check `SessionStart` snapshot before `ls`/`git status`; plain `toolSummary`; no 2 parallel calls to the same `agy-fast` tool; read `Full output saved:` via ranged `read_file`/`batch_search`; split giant writes.
- **Subagents/swarm** (no MCP): `read_file` + `CLI:` from `SessionStart` (`agy-fast-mcp --cli --help`).
