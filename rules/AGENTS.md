# agy-fast Routing

AGY 1.6+: `read_file` & read-only MCP (`batch_search`, `quick_outline`, `read_slices`) skip Auto-mode cloud review; mutating calls (`edit_file`, `write_file`, shell, `apply_edits`, `run_checks`) add review & round-trips. Pack N ops into 1 call.

- **Read**: `1–2` known-small files `<=800L` → whole `read_file`; known ranges / `>800L` → ranged `read_file`; unknown-length / `>=3` large files → `quick_outline` (`mode: "skeleton"`) first; named symbols → `read_slices`.
- **Search**: `>=2` queries → pack all into 1 `batch_search`.
- **Edit**: `>=2` files or edit + build/test → `apply_edits` (atomic default) with `verify`/`verifyCommands`. Single-file edits without verify stay on `edit_file`. Never write in Plan Mode.
- **Checks**: `>=2` cmds or `>10KB` logs → `run_checks` (`<=45s`; omit `outputMode` on builds/tests; 1 cmd / stdout probe → `run_command`).
- **Hygiene**: Reuse `SessionStart` snapshot; plain `toolSummary`; no 2 parallel calls to the same tool; read `Full output saved:` via ranged `read_file`/`batch_search`; split giant writes.
- **Subagents/swarm** (no MCP): `read_file` + `CLI:` from `SessionStart` (`agy-fast-mcp --cli --help`).
