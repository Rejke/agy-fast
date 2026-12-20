export type RulesProfile = "default" | "compact";

export const COMPACT_RULES_MARKER = "<!-- agy-fast:rules-profile=compact -->";

export function parseRulesProfile(raw: unknown): RulesProfile | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "default" || v === "compact") return v;
  return null;
}

export function detectInstalledRulesProfile(content: string | null | undefined): RulesProfile {
  if (typeof content === "string" && content.includes(COMPACT_RULES_MARKER)) {
    return "compact";
  }
  return "default";
}

/**
 * Compact (~2.5 KB vs ~7.6 KB default) Antigravity plugin rules preset (`--rules-profile compact`).
 * Drops duplicated Quick Schemas while preserving all core safety, anti-blind-read,
 * unique-target omit-bounds, image TTFT, corruption circuit-breaker, and Swarm CLI guardrails.
 */
export function renderCompactPluginRules(): string {
  return [
    "# agy-fast Compact Rules",
    COMPACT_RULES_MARKER,
    "",
    "Every extra round-trip replays context and adds ~1.1-1.5s cloud review per MCP/edit/shell call (`read_file` is local, ~7ms, 46 KB/800 lines). Minimize turns, batch work, keep outputs tight.",
    "",
    "## 1. Parallelism & Hygiene",
    "- **Parallelize & reuse snapshot**: Issue independent reads/searches/checks in one turn. Reuse `[agy-fast startup snapshot]` instead of `ls`/`git status`. Merge shell probes into one compound or inline heredoc `run_command` (no write-then-run).",
    "- **Avoid spills & empty turns**: Print counts/failure summaries (`git status --short && git diff --stat`). Read `Full output saved:` spill paths via ranged `read_file`/`batch_search`. Piggyback `update_steps` on real tool calls (never solo turns) and stop once checks pass.",
    "",
    "## 2. `agy-fast` Routing (8800B cap)",
    'Call `mcp_agy-fast_fast_*` directly with brief `toolSummary` when eager (or `call_mcp_tool` with `ServerName: "agy-fast_fast"` when lazy; never read `mcp/agy-fast_fast/*.json`). Pass abs `cwd`; avoid 2 parallel calls to the same tool:',
    '- **`batch_search`**: Pack `>=2` text/regex/symbol/related/glob/fuzzy/read-only git queries. Use `files_with_matches`/`count` for broad scans, `type: "symbol"` (`enclosing: true` for defs), `type: "related"` for importers/tests.',
    '- **`quick_outline` + `read_file`**: Known-small `<=800`-line files (cap `<=3`, no `glob` fan-out) -> parallel whole `read_file`. Unknown/`>800`-line/`>=3` files -> `quick_outline(mode: "skeleton")` or `batch_search` first, then ranged `read_file` (`<=200` pinpoint, `400-800` contiguous; no re-reads). `read_slices` only for `symbols` or `<=120`-line slices.',
    "- **`apply_edits`**: Pack `>=2` files, `>=2` hunks, or edit + `<=45s` `verify`. **Omit `startLine`/`endLine` on unique targets** (bounds only for duplicates). Atomic default (opt-in `bestEffort`); skip in Plan Mode; 1 small edit -> `edit_file`. On nested corruption (`boolean`/`null`/empty `edits`), **do NOT retry**—fall back to `edit_file`/`write_file`.",
    "- **`run_checks`**: Pack `>=2` independent non-interactive checks (`compact`, `CI=1`, `<=45s`). Single cmds / stdout probes -> `run_command`.",
    "",
    "## 3. Images & Subagents",
    "- **`>150k` / bulk images**: Delegate image audits to a subagent returning text-only findings.",
    "- **Subagents / Swarm (no MCP/rules)**: In every read/edit/QA brief, pass `agy-fast-mcp --cli <search|outline|slice|edit|check>` (never MCP names alone; `outline --skeleton`/`search` first).",
    "",
    "> Personal overrides: `rules/AGENTS.local.md` (`---\\ntrigger: always_on\\n---`, preserved on updates).",
    "",
  ].join("\n");
}
