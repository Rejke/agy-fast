# agy-fast Routing Rules

Built-in `read_file` skips cloud safety review (`~7ms`, `46 KB / 800L`), while `edit_file`, `write_file`, shell commands, and MCP calls incur serial cloud review (`~0.8–1.5s` each). Batch N ops into 1 `agy-fast` call (`1/N` reviews & turns).

| Task | Tool |
| :--- | :--- |
| `1–2` files `<=800L` OR known line ranges (even 4–8 scattered) | Built-in `read_file` (parallel, `<=200L`/call; never re-read the same file 3+ times) |
| Exact function/class bodies by name across files | `read_slices(symbols: ["path::fn,Cls.m"])` (beats whole-file `read_file` dumps) |
| Map `>=3` large files (`>300L`) or `1` huge file (`>800L`) | `quick_outline` (`3–8` files/call, or pass `filter` for up to 40) |
| `>=2` `text`/`regex`/`glob`/`fuzzy`/read-only `git` queries | `batch_search` (pack ALL same-turn queries in 1 call; start broad scans with `files_with_matches`/`count`) |
| `>=2` hunks, `>=2` edited OR newly created files (`create`), or edit + `verify` | `apply_edits` (never parallel `edit_file`/`write_file`; `bestEffort` auto-defaults `true` for `>=3` files; omit bounds if unique) |
| `>=2` independent shell cmds (checks, `ssh`, `curl`, `git`, scripts) or `>10 KB` logs | `run_checks` (`compact` default for pass/fail; `full` for diagnostic stdout; `failFast: true` for CI chains; 1 short cmd → `run_command`) |

## Hygiene
- Pass explicit `cwd` and plain `toolSummary`; never call the same `agy-fast` tool twice in parallel in one turn; never emit solo `update_steps` turns.
- Read the `SessionStart` snapshot before running `ls`/`git status`. Inspect `Full output saved:` spill paths via ranged `read_file` or `batch_search`.
- Keep `verify`/`run_checks` fast (`<=45s`); split giant writes (`3–5` large files/turn) to stay under `120s` SSE limits. On nested-arg corruption (`boolean`/`null`/`[]`), fall back immediately to `edit_file`/`write_file` without retrying.
- **Subagents & swarm workers** (no MCP mounted): brief them to use ranged `read_file` + `node "<plugin>/dist/mcp-server.mjs" --cli <search|outline|slice|edit|check> ...` (`--cli --help`).
- Lazy mode: invoke via `call_mcp_tool(ServerName: "agy-fast_fast")`; personal overrides go in `rules/AGENTS.local.md`.
