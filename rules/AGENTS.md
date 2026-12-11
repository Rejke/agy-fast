# agy-fast Routing Rules

`read_file` skips cloud review (`~7ms`, `46KB/800L`); `edit_file`, `write_file`, shell & MCP incur `~1s` serial review each. Batch N ops into 1 `agy-fast` call (`1/N` reviews & turns).

| Task | Tool |
| :--- | :--- |
| `1–2` unknown files `<=800L` | `read_file` (parallel, whole file — omit `StartLine`/`EndLine`) |
| Known ranges or `>800L` sections | `read_file` (parallel `StartLine`/`EndLine`: `<=200L` pinpoint, `400–800L` contiguous; no 3+ re-reads) |
| Symbol bodies by name | `read_slices(symbols: ["path::fn,Cls.m"])` |
| Map `>=3` large files (`>300L`) or `1` `>800L` | `quick_outline` (`5–8` files, or `mode: "skeleton"` / `filter` up to 40) |
| `>=2` `text`/`regex`/`symbol`/`related`/`glob`/`fuzzy`/`git` queries | `batch_search` (pack all; `symbol`=def-first, `related`=imports/tests/co-change; `expand: "auto"` expands surgical hits, `"symbol"`/`enclosing: true` forces it; broad: `files_with_matches`/`count`) |
| `>=2` files, OR any edit/create + build/test (`verify`/`verifyCommands`) | `apply_edits` (NEVER 2 turns of `edit_file`/`write_file` → `run_command`/`run_checks`; 1-file multi-hunk without verify stays on native `edit_file(Edits)`; `bestEffort` auto `>=3`; omit unique bounds) |
| `>=2` independent shell cmds or `>10KB` noisy logs | `run_checks` (1 cmd or stdout probe → `run_command`; defaults `CI=1`; NEVER `outputMode: "full"` on builds/tests — omit for `compact`, `full` ONLY for exit-0 warnings; `failFast: true` for CI) |

## Hygiene
- Explicit `cwd` & plain `toolSummary`; never parallel-call the same `agy-fast` tool twice; no solo `update_steps`.
- Read `SessionStart` snapshot before `ls`/`git status`. Inspect `Full output saved:` spills via ranged `read_file`/`batch_search`.
- Never call `apply_edits` or write-side `run_checks` in read-only Plan Mode. Keep `verify`/`run_checks` `<=45s`; split giant writes (`3–5` large files/turn).
- **Subagents/swarm** (no MCP): ranged `read_file` + `CLI:` from `SessionStart` (or `agy-fast-mcp --cli <search|outline|slice|edit|check>`, `--cli --help`). Personal overrides: `rules/AGENTS.local.md`.
