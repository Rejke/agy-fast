# agy-fast Routing Rules

`read_file` skips cloud review (`~7ms`, `46KB/800L`); `edit_file`, `write_file`, shell & MCP incur `~1s` serial review each. Batch N ops into 1 `agy-fast` call (`1/N` reviews & turns).

| Task | Tool |
| :--- | :--- |
| `1–2` files `<=800L` or known ranges | `read_file` (parallel, `<=200L`/call; no 3+ re-reads) |
| Symbol bodies by name | `read_slices(symbols: ["path::fn,Cls.m"])` |
| Map `>=3` large files (`>300L`) or `1` `>800L` | `quick_outline` (`3–8` files, or `filter` up to 40) |
| `>=2` `text`/`regex`/`glob`/`fuzzy`/`git` queries | `batch_search` (pack all; auto-expands surgical hits to enclosing symbols, `expand: "symbol"` for wider hits; broad: `files_with_matches`/`count`) |
| `>=2` hunks/files, OR any edit/create + build/test (`verify`/`verifyCommands`) | `apply_edits` (NEVER 2 turns of `edit_file`/`write_file` → `run_command`/`run_checks`; `bestEffort` auto `>=3`; omit unique bounds) |
| `>=2` independent shell cmds or `>10KB` logs | `run_checks` (NEVER `outputMode: "full"` on builds/tests — omit for `compact`; `full` only for diagnostic stdout; `failFast: true` for CI) |

## Hygiene
- Explicit `cwd` & plain `toolSummary`; never parallel-call the same `agy-fast` tool twice; no solo `update_steps`.
- Read `SessionStart` snapshot before `ls`/`git status`. Inspect `Full output saved:` spills via ranged `read_file`/`batch_search`.
- Keep `verify`/`run_checks` `<=45s`; split giant writes (`3–5` large files/turn). On nested-arg corruption (`[]`/`null`), fall back to `edit_file`/`write_file`.
- **Subagents/swarm** (no MCP): ranged `read_file` + `CLI:` from `SessionStart` (or `agy-fast-mcp --cli <search|outline|slice|edit|check>`, `--cli --help`).
- Lazy mode: `call_mcp_tool(ServerName: "agy-fast_fast")`; overrides: `rules/AGENTS.local.md`.
