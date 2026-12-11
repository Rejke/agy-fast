# agy-fast Routing

`read_file` skips cloud review (~7ms); `edit_file`, `write_file`, shell & MCP incur ~1s serial review each. Pack N ops into 1 `agy-fast` call (`1/N` reviews & turns).

- **Read**: `1–2` files `<=800L` → whole `read_file`; known ranges / `>800L` → ranged `read_file`; `>=3` large files or `1` `>800L` → `quick_outline`; named symbols → `read_slices`.
- **Search**: `>=2` queries → pack all into 1 `batch_search`.
- **Edit**: `>=2` files, OR any edit/create + build/test → `apply_edits` with `verify`/`verifyCommands` (never 2 turns of `edit_file`/`write_file` → shell). Single-file edits without verify stay on `edit_file`. Never write in Plan Mode.
- **Checks**: `>=2` cmds or `>10KB` logs → `run_checks` (keep `<=45s`; omit `outputMode` on builds/tests; 1 cmd / stdout probe → `run_command`).
- **Hygiene**: Check `SessionStart` snapshot before `ls`/`git status`; plain `toolSummary`; never 2 parallel calls to the same `agy-fast` tool; read `Full output saved:` via ranged `read_file`/`batch_search`; split giant writes (`3–5` large files/turn).
- **Subagents/swarm** (no MCP): `read_file` + `CLI:` from `SessionStart` (`agy-fast-mcp --cli --help`).
