import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpStdioServer, type McpToolDefinition } from "./protocol/mcp.js";
import { MCP_CALL_BUDGET_SEC } from "./utils/exec-utils.js";
import {
  detectNonWorkspaceCwd,
  inferCwdFromAllAbsoluteToolArgs,
  isExplicitAbsoluteOrHomePath,
} from "./utils/mcp-cwd.js";
import {
  readSavedEditsFormatSync,
  resolveHostCompat,
  shouldAlwaysLoadTools,
  type EditsFormatMode,
  type ResolvedHostCompat,
} from "./utils/host-compat.js";
import { runApplyEdits, type ApplyEditsInput } from "./tools/apply-edits.js";
import { runBatchSearch, type BatchSearchInput } from "./tools/batch-search.js";
import {
  runQuickOutline,
  runReadSlices,
  type QuickOutlineInput,
  type ReadSlicesInput,
} from "./tools/read-slices.js";
import { runChecks, type RunChecksInput } from "./tools/run-checks.js";
import { detectPluginInstallDir } from "./utils/session-workspace.js";

const SERVER_VERSION = "0.4.0";
const DEFAULT_PLUGIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const ALL_MCP_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
] as const;

export type AgyFastToolName = (typeof ALL_MCP_TOOLS)[number];
const ALL_MCP_TOOL_SET = new Set<string>(ALL_MCP_TOOLS);

export type SchemaCompatMode = "standard" | "minimal";

export interface AgyFastServerOptions {
  env?: NodeJS.ProcessEnv;
  configEditsFormat?: EditsFormatMode;
  schemaCompat?: SchemaCompatMode;
  processCwd?: () => string;
  pluginRoot?: string;
  tools?: readonly AgyFastToolName[] | ReadonlySet<AgyFastToolName>;
}

export function parseToolFilter(
  raw: string,
  sourceLabel = "--tools",
): Set<AgyFastToolName> {
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Error(
      `Invalid ${sourceLabel} value "${raw}". Expected comma-separated tool names from: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  const invalid = parts.filter((p) => !ALL_MCP_TOOL_SET.has(p));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in ${sourceLabel}: ${invalid.join(", ")}. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  return new Set(parts as AgyFastToolName[]);
}

function normalizeProvidedTools(
  tools: Iterable<AgyFastToolName>,
): Set<AgyFastToolName> {
  const list = [...tools];
  if (list.length === 0) {
    throw new Error(
      `Invalid options.tools value (empty). Expected at least one tool from: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  const invalid = list.filter((name) => !ALL_MCP_TOOL_SET.has(name));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in options.tools: ${invalid.join(", ")}. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  return new Set(list);
}

const MINIMAL_SCHEMA_STRIPPED_KEYWORDS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "multipleOf",
]);

export function parseSchemaCompatMode(raw: unknown): SchemaCompatMode | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "standard" || v === "minimal") return v;
  return null;
}

/**
 * Recursively strips JSON Schema range/length constraint keywords (minimum,
 * maximum, minItems, maxItems, etc.) while preserving schema structure and
 * property names (including properties literally named "pattern"). Runtime
 * argument validation inside every tool remains unchanged.
 */
export function sanitizeSchemaToMinimalSubset(
  node: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (MINIMAL_SCHEMA_STRIPPED_KEYWORDS.has(key)) continue;
    if (
      key === "properties" &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(
        value as Record<string, unknown>,
      )) {
        props[propName] =
          propSchema !== null &&
          typeof propSchema === "object" &&
          !Array.isArray(propSchema)
            ? sanitizeSchemaToMinimalSubset(propSchema as Record<string, unknown>)
            : propSchema;
      }
      out.properties = props;
    } else if (
      key === "items" &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      out.items = sanitizeSchemaToMinimalSubset(value as Record<string, unknown>);
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        item !== null && typeof item === "object" && !Array.isArray(item)
          ? sanitizeSchemaToMinimalSubset(item as Record<string, unknown>)
          : item,
      );
    } else if (value !== null && typeof value === "object") {
      out[key] = sanitizeSchemaToMinimalSubset(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

type ParsedServerCliArgs =
  | { ok: true; help: true }
  | {
      ok: true;
      help: false;
      schemaCompat?: SchemaCompatMode;
      tools?: Set<AgyFastToolName>;
    }
  | { ok: false; error: string };

export function parseMcpServerCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedServerCliArgs {
  let schemaCompat: SchemaCompatMode | undefined;
  let tools: Set<AgyFastToolName> | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      return { ok: true, help: true };
    }
    if (arg === "--tools" || arg.startsWith("--tools=")) {
      let rawTools: string;
      if (arg.startsWith("--tools=")) {
        rawTools = arg.slice("--tools=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          return {
            ok: false,
            error: `Missing value after --tools. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`,
          };
        }
        rawTools = next;
        i++;
      }
      try {
        tools = parseToolFilter(rawTools, "--tools");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      continue;
    }
    if (arg === "--schema-compat" || arg.startsWith("--schema-compat=")) {
      const rawValue = arg.startsWith("--schema-compat=")
        ? arg.slice("--schema-compat=".length)
        : argv[++i];
      if (rawValue === undefined || !rawValue.trim()) {
        return {
          ok: false,
          error: "Missing value for --schema-compat (expected: standard | minimal).",
        };
      }
      const parsed = parseSchemaCompatMode(rawValue);
      if (!parsed) {
        return {
          ok: false,
          error: `Invalid --schema-compat value ${JSON.stringify(rawValue)} (expected: standard | minimal).`,
        };
      }
      schemaCompat = parsed;
      continue;
    }
    return {
      ok: false,
      error: `Unknown argument ${JSON.stringify(arg)}. Run with --help for usage.`,
    };
  }
  if (tools === undefined) {
    const envTools = env.AGY_FAST_TOOLS?.trim();
    if (envTools) {
      try {
        tools = parseToolFilter(envTools, "AGY_FAST_TOOLS");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }
  return { ok: true, help: false, schemaCompat, tools };
}

export function parseServerCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { help: boolean; schemaCompat?: SchemaCompatMode; tools?: Set<AgyFastToolName> } {
  const parsed = parseMcpServerCliArgs(argv, env);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  if (parsed.help) {
    return { help: true };
  }
  return {
    help: false,
    schemaCompat: parsed.schemaCompat,
    tools: parsed.tools,
  };
}

export function printMcpServerHelp(): void {
  process.stdout.write(
    [
      "agy-fast MCP stdio server",
      "",
      "Usage:",
      "  agy-fast-mcp [--tools <tool1,tool2,...>] [--schema-compat <standard|minimal>]",
      "  agy-fast mcp [--tools <tool1,tool2,...>] [--schema-compat <standard|minimal>]",
      "  agy-fast-mcp --cli <search|outline|slice|edit|check> [args...]",
      "",
      "Options:",
      "  --tools <list>",
      "      Comma-separated subset of MCP tools to expose",
      `      (valid: ${ALL_MCP_TOOLS.join(", ")}; env: AGY_FAST_TOOLS).`,
      "  --schema-compat <standard|minimal>",
      "      Schema keyword profile for tools/list (env: AGY_FAST_SCHEMA_COMPAT).",
      "      'minimal' strips numeric/array range keywords (minimum/maximum/minItems/maxItems)",
      "      for strict JSON Schema subset hosts while keeping all runtime checks intact.",
      "  -h, --help",
      "      Show this help message.",
      "",
    ].join("\n"),
  );
}

function detectPluginInstallCwd(
  env: NodeJS.ProcessEnv,
  currentCwd: string,
  scriptPluginRoot: string,
): string | null {
  return detectPluginInstallDir(currentCwd, scriptPluginRoot, env);
}

const ALWAYS_LOAD_TOOL_META = { "antigravity/alwaysLoad": true } as const;
const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
} as const;

function buildApplyEditsToolDefinition(
  compat: ResolvedHostCompat,
): McpToolDefinition {
  const preferStringEdits = compat.editsFormat === "string";
  const editsSchema = preferStringEdits
    ? {
        type: "string",
        description:
          'JSON array string (1-50): [{"path","hunks"?:[{"target","replacement","startLine"?,"endLine"?,"replaceAll"?}],"create"?,"overwrite"?}]. hunks XOR create; overwrite replaces. Arrays work too.',
      }
    : {
        type: "array",
        description: "1-50 file ops (one per file).",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            hunks: {
              type: "array",
              description: "Target/replacement hunks (XOR create).",
              items: {
                type: "object",
                properties: {
                  target: { type: "string" },
                  replacement: { type: "string" },
                  startLine: { type: "integer" },
                  endLine: { type: "integer" },
                  replaceAll: { type: "boolean" },
                },
                required: ["target", "replacement"],
              },
            },
            create: { type: "string", description: "New file text (XOR hunks)." },
            overwrite: { type: "boolean", description: "Overwrite existing file with create." },
          },
          required: ["path"],
        },
      };

  const baseDesc = `Edit+verify/verifyCommands (CI=1). One edits entry per file. Omit line bounds for a unique target. Atomic default (opt-in bestEffort), dryRun, diff. <=9600B. Abs cwd.`;

  return {
    name: "apply_edits",
    description: baseDesc,
    _meta: { ...ALWAYS_LOAD_TOOL_META },
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Abs workspace root." },
        edits: editsSchema,
        dryRun: { type: "boolean" },
        bestEffort: { type: "boolean" },
        diff: { type: "boolean" },
        verify: {
          type: ["string", "object"],
          description: "Cmd string or {command,cwd?,timeoutSec?} (XOR verifyCommands).",
          properties: {
            command: { type: "string" },
            cwd: { type: "string" },
            timeoutSec: {
              type: "integer",
              minimum: 1,
              maximum: MCP_CALL_BUDGET_SEC,
            },
          },
          required: ["command"],
        },
        verifyCommands: preferStringEdits
          ? {
              type: "string",
              description:
                'JSON array string of check specs: [{"name"?,"command","cwd"?,"timeoutSec"?}] (arrays work too).',
            }
          : {
              type: "array",
              description: "Ordered checks (XOR verify).",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  command: { type: "string" },
                  cwd: { type: "string" },
                  timeoutSec: { type: "integer" },
                },
                required: ["command"],
              },
            },
        verifyFailFast: { type: "boolean" },
        verifyTimeoutSec: {
          type: "integer",
          minimum: 1,
          maximum: MCP_CALL_BUDGET_SEC,
        },
        maxVerifyChars: { type: "integer" },
      },
      required: ["edits"],
    },
  };
}

export function createAgyFastServer(
  options: AgyFastServerOptions = {},
): McpStdioServer {
  const env = options.env ?? process.env;
  const getProcessCwd = options.processCwd ?? (() => process.cwd());
  const scriptPluginRoot = options.pluginRoot ?? DEFAULT_PLUGIN_ROOT;
  const savedEditsFormat =
    options.configEditsFormat ?? readSavedEditsFormatSync(env);
  const selectedTools =
    options.tools !== undefined ? normalizeProvidedTools(options.tools) : undefined;
  const shouldRegister = (name: AgyFastToolName): boolean =>
    !selectedTools || selectedTools.has(name);
  const schemaCompat: SchemaCompatMode =
    options.schemaCompat ??
    parseSchemaCompatMode(env.AGY_FAST_SCHEMA_COMPAT) ??
    "standard";
  const applySchemaCompat = (def: McpToolDefinition): McpToolDefinition =>
    schemaCompat === "minimal"
      ? { ...def, inputSchema: sanitizeSchemaToMinimalSubset(def.inputSchema) }
      : def;
  let hostCompat = resolveHostCompat({
    env,
    configEditsFormat: savedEditsFormat,
  });

  // agy starts plugin servers in the plugin directory; resolve omitted or relative
  // tool `cwd` values against the first valid workspace root without mutating process.cwd().
  // Never silently fall back to the installed plugin directory, the filesystem root or the
  // home directory when roots/list is unavailable.
  let defaultCwd: string | undefined;

  const resolveToolArgs = <T extends { cwd?: string }>(
    toolName: AgyFastToolName,
    args: Record<string, unknown>,
  ): { ok: true; value: T } | { ok: false; error: string } => {
    if (args.cwd !== undefined && args.cwd !== null && typeof args.cwd !== "string") {
      return {
        ok: false,
        error: `Error: 'cwd' must be a string path (received ${Array.isArray(args.cwd) ? "array" : typeof args.cwd}).`,
      };
    }
    const rawCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
    if (!rawCwd) {
      if (defaultCwd) {
        return {
          ok: true,
          value: { ...args, cwd: defaultCwd } as unknown as T,
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot,
      );
      if (pluginFallbackDir) {
        const inferred = inferCwdFromAllAbsoluteToolArgs(
          toolName,
          args,
          process.platform,
          env,
        );
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred } as unknown as T,
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). Pass the active workspace root explicitly in 'cwd'.`,
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        const inferred = inferCwdFromAllAbsoluteToolArgs(
          toolName,
          args,
          process.platform,
          env,
        );
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred } as unknown as T,
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. Pass the active workspace root explicitly in 'cwd'.`,
        };
      }
      return {
        ok: true,
        value: { ...args, cwd: undefined } as unknown as T,
      };
    }
    if (!isExplicitAbsoluteOrHomePath(rawCwd)) {
      if (defaultCwd) {
        return {
          ok: true,
          value: { ...args, cwd: path.resolve(defaultCwd, rawCwd) } as unknown as T,
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot,
      );
      if (pluginFallbackDir) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). Received relative cwd: ${JSON.stringify(rawCwd)}.`,
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. Received relative cwd: ${JSON.stringify(rawCwd)}.`,
        };
      }
    }
    return { ok: true, value: { ...args, cwd: rawCwd } as unknown as T };
  };

  let alwaysLoadTools = shouldAlwaysLoadTools(undefined, env);

  const server = new McpStdioServer({
    name: "agy-fast",
    version: SERVER_VERSION,
    toolDefinitionMeta: () =>
      alwaysLoadTools ? { "anthropic/alwaysLoad": true } : undefined,
    onInitialize: ({ clientInfo }) => {
      alwaysLoadTools = shouldAlwaysLoadTools(clientInfo?.name, env);
      hostCompat = resolveHostCompat({
        clientInfo,
        env,
        configEditsFormat: savedEditsFormat,
      });
    },
    shouldRequestRoots: (_toolName, args) => {
      const rawCwd = args.cwd;
      if (rawCwd !== undefined && rawCwd !== null && typeof rawCwd !== "string") {
        return false;
      }
      if (typeof rawCwd !== "string" || !rawCwd.trim()) return true;
      return !isExplicitAbsoluteOrHomePath(rawCwd);
    },
    onWorkspaceRoots: (paths) => {
      defaultCwd = undefined;
      for (const candidate of paths) {
        try {
          if (fs.statSync(candidate).isDirectory()) {
            defaultCwd = candidate;
            return;
          }
        } catch {
          // Ignore nonexistent or inaccessible root paths
        }
      }
    },
  });

  if (shouldRegister("batch_search")) {
    server.registerTool(
    applySchemaCompat({
      name: "batch_search",
      description:
        "Prefer over shell find/grep for discovery & symbol/caller tracing. Parallel text|regex|symbol|related|fuzzy|glob|git(ro); includes .github/.agents. outputMode (not type): content|files_with_matches|count. path/cwd, expand=auto|symbol, enclosing. Skips lockfiles/*.min.*/*.map. Abs cwd; <=9600B.",
      annotations: { ...READ_ONLY_TOOL_ANNOTATIONS },
      _meta: { ...ALWAYS_LOAD_TOOL_META },
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", description: "Abs workspace root." },
          queries: {
            type: "array",
            description: "1-20 parallel queries.",
            minItems: 1,
            maxItems: 20,
            items: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: ["text", "regex", "glob", "fuzzy", "git", "symbol", "related"],
                },
                pattern: { type: "string" },
                path: { type: "string", description: "Subdir/file scope (overrides cwd)." },
                cwd: { type: "string" },
                glob: { type: "string" },
                multiline: { type: "boolean" },
                outputMode: {
                  type: "string",
                  enum: ["content", "files_with_matches", "count"],
                  description: "Output mode (not type).",
                },
                fileType: { type: "string" },
                sortBy: { type: "string", enum: ["path", "mtime"] },
                caseSensitive: { type: "boolean" },
                contextLines: { type: "integer", minimum: 0 },
                maxResults: { type: "integer", minimum: 1, maximum: 200 },
                expand: { type: "string", enum: ["auto", "none", "symbol"] },
                enclosing: { type: "boolean" },
              },
              required: ["type", "pattern"],
            },
          },
          maxChars: { type: "integer", minimum: 500, maximum: 9600 },
        },
        required: ["queries"],
      },
    }),
    async (args) => {
      const resolved = resolveToolArgs<BatchSearchInput>("batch_search", args);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      return runBatchSearch(resolved.value);
    },
  );
  }

  if (shouldRegister("apply_edits")) {
    server.registerTool(
    () => applySchemaCompat(buildApplyEditsToolDefinition(hostCompat)),
    async (args) => {
      const resolved = resolveToolArgs<ApplyEditsInput>("apply_edits", args);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      return runApplyEdits(resolved.value);
    },
  );
  }

  if (shouldRegister("read_slices")) {
    server.registerTool(
    applySchemaCompat({
      name: "read_slices",
      description:
        "Direct symbol bodies ('path::fn,Cls.m'/'path#sym'), filterable outlines (prefer 5-8), & <=120L slices. >150 known lines -> parallel read_file (46KB/call, 0 check). Abs cwd if no roots. lineRanges: 'path:s-e,s2-e2'. maxChars=9400 (9600B max).",
      annotations: { ...READ_ONLY_TOOL_ANNOTATIONS },
      _meta: { ...ALWAYS_LOAD_TOOL_META },
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", description: "Abs workspace root." },
          symbols: {
            type: "array",
            description: "'path::fn,Cls.m' or 'path#sym'.",
            maxItems: 30,
            items: { type: "string" },
          },
          outlines: {
            type: "array",
            description: "File paths to outline.",
            maxItems: 40,
            items: { type: "string" },
          },
          filter: { type: "string" },
          slices: {
            type: "array",
            maxItems: 30,
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                ranges: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "array",
                    minItems: 2,
                    maxItems: 2,
                    items: { type: "integer", minimum: 1 },
                  },
                },
              },
              required: ["path", "ranges"],
            },
          },
          lineRanges: {
            type: "array",
            description: "Range specs: 'path:s-e,s2-e2'.",
            maxItems: 30,
            items: { type: "string" },
          },
          maxChars: { type: "integer", minimum: 1000, maximum: 9600 },
        },
      },
    }),
    async (args) => {
      const resolved = resolveToolArgs<ReadSlicesInput>("read_slices", args);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      return runReadSlices(resolved.value);
    },
  );
  }

  if (shouldRegister("quick_outline")) {
    server.registerTool(
    applySchemaCompat({
      name: "quick_outline",
      description:
        "Symbol outlines or signatures-only skeleton (mode='skeleton') for large files (TS/JS/HTML/Vue/Svelte/CSS/Py/GD/Go/Rust/Java/MD/JSON/YAML; prefer 5-8 files, or filter/skeleton up to 40) before ranged read_file or read_slices(symbols). Abs cwd if no roots/list. maxChars=9400 (9600B max).",
      annotations: { ...READ_ONLY_TOOL_ANNOTATIONS },
      _meta: { ...ALWAYS_LOAD_TOOL_META },
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", description: "Abs workspace root." },
          paths: {
            type: "array",
            description: "1-40 file paths.",
            minItems: 1,
            maxItems: 40,
            items: { type: "string" },
          },
          mode: {
            type: "string",
            enum: ["outline", "skeleton"],
            description: "outline (default) or skeleton (signatures).",
          },
          filter: { type: "string" },
          maxChars: { type: "integer", minimum: 1000, maximum: 9600 },
        },
        required: ["paths"],
      },
    }),
    async (args) => {
      const resolved = resolveToolArgs<QuickOutlineInput>("quick_outline", args);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      return runQuickOutline(resolved.value);
    },
  );
  }

  if (shouldRegister("run_checks")) {
    server.registerTool(
    applySchemaCompat({
      name: "run_checks",
      description:
        `Batch >=2 tests, builds, lints, or pass/fail checks (for 1 command or stdout inspection, use run_command; parallel run_command for full-stdout). CI=1 (override: empty CI=). 'compact' default (1-line pass summary + fails); use 'full' ONLY to inspect passing (exit-0) warnings. failFast, concurrency=4, ${MCP_CALL_BUDGET_SEC}s budget. Abs cwd; <=9600B.`,
      _meta: { ...ALWAYS_LOAD_TOOL_META },
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", description: "Abs workspace root." },
          commands: {
            type: "array",
            description: "1-12 check commands.",
            minItems: 1,
            maxItems: 12,
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                command: { type: "string" },
                cwd: { type: "string" },
                timeoutSec: { type: "integer", minimum: 1, maximum: MCP_CALL_BUDGET_SEC },
              },
              required: ["command"],
            },
          },
          concurrency: { type: "integer", minimum: 1, maximum: 8 },
          timeoutSec: {
            type: "integer",
            description: "Per-cmd timeout (default 60s, max 150s).",
            minimum: 1,
            maximum: MCP_CALL_BUDGET_SEC,
          },
          outputMode: {
            type: "string",
            enum: ["compact", "full"],
            description: "compact (default) or full (pass warnings).",
          },
          failFast: { type: "boolean" },
          maxChars: { type: "integer", minimum: 500, maximum: 9600 },
        },
        required: ["commands"],
      },
    }),
    async (args) => {
      const resolved = resolveToolArgs<RunChecksInput>("run_checks", args);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      return runChecks(resolved.value);
    },
  );
  }

  return server;
}
