import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsSync, { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectUtf16Bom } from "./fs-utils.js";
import {
  canonicalizeDirSync,
  isPluginInstallDir,
  isSameOrSubdir,
} from "./session-workspace.js";
import { isHomeOrSystemRoot } from "./snapshot.js";

export const SWARM_RULES_START_MARKER = "<!-- agy-fast:swarm-cli:start -->";
export const SWARM_RULES_END_MARKER = "<!-- agy-fast:swarm-cli:end -->";
export const SWARM_RULES_EXCLUDE_START = "# agy-fast:swarm-cli:start";
export const SWARM_RULES_EXCLUDE_END = "# agy-fast:swarm-cli:end";
export const SWARM_RULES_STATE_FILENAME = "swarm-rules-state.json";
export const SWARM_RULES_MAX_TRACKED = 200;
export const ANTIGRAVITY_RULE_CAP_BYTES = 24_000;
const SWARM_RULES_CONFIG_MAX_BYTES = 64 * 1024;
const GIT_CHECK_TIMEOUT_MS = 350;
const HARDENED_GIT_BASE_ARGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.external=",
  "-c",
  "gpg.program=false",
  "-c",
  "gpg.openpgp.program=false",
  "-c",
  "gpg.ssh.program=false",
  "-c",
  "gpg.x509.program=false",
];
const PLUGIN_ROOT_MANIFESTS = [
  "plugin.json",
  path.join(".antigravity-plugin", "plugin.json"),
  path.join(".gemini-plugin", "plugin.json"),
];

const DISABLED_VALUES = new Set(["0", "off", "false", "no"]);
const ENABLED_VALUES = new Set(["1", "on", "true", "yes"]);

export interface SwarmRulesTrackedEntry {
  workspaceDir: string;
  filePath: string;
  createdFile: boolean;
  excludePath?: string;
  excludeEntry?: string;
  updatedAt: string;
}

export interface SwarmRulesStateFile {
  version: 1;
  entries: SwarmRulesTrackedEntry[];
}

export type SwarmRulesSyncStatus =
  | "disabled"
  | "skipped-unsafe"
  | "skipped-symlink"
  | "skipped-binary"
  | "skipped-tracked"
  | "skipped-size-cap"
  | "unchanged"
  | "created"
  | "updated"
  | "error";

export interface SwarmRulesSyncResult {
  status: SwarmRulesSyncStatus;
  filePath?: string;
  excludeUpdated?: boolean;
}

export interface SwarmRulesCleanupResult {
  cleanedFiles: number;
  deletedFiles: number;
  cleanedExcludes: number;
  remainingEntries: number;
}

function getEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

function hasUnsafeControlChars(p: string): boolean {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}

function getPrivateHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "win32") {
    const userProfile = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const drive = getEnvValue(env, "HOMEDRIVE", platform);
    const homePath = getEnvValue(env, "HOMEPATH", platform);
    const driveHome = drive && homePath ? `${drive}${homePath}`.trim() : "";
    if (driveHome) return driveHome;
    const home = getEnvValue(env, "HOME", platform)?.trim();
    if (home) return home;
  } else {
    const home = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (home) return home;
  }
  try {
    const fallback = os.homedir()?.trim();
    return fallback || null;
  } catch {
    return null;
  }
}

function resolveGeminiBaseDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    return path.resolve(geminiHome);
  }
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  return path.join(path.resolve(home), ".gemini");
}

interface ResolvedCachePaths {
  cacheDir: string;
  strictDirs: string[];
}

function resolveCachePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedCachePaths | null {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir = path.resolve(customCache);
    return { cacheDir, strictDirs: [cacheDir] };
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base = path.resolve(geminiHome);
    const cacheParent = path.join(base, "cache");
    const cacheDir = path.join(cacheParent, "agy-fast");
    return { cacheDir, strictDirs: [base, cacheParent, cacheDir] };
  }
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, "agy-fast");
  return { cacheDir, strictDirs: [cacheParent, cacheDir] };
}

export function resolveSwarmRulesCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  return resolveCachePaths(env, platform)?.cacheDir ?? null;
}

export function parseSwarmRulesConfigValue(val: unknown): boolean | null {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    if (!norm) return null;
    if (ENABLED_VALUES.has(norm)) return true;
    if (DISABLED_VALUES.has(norm)) return false;
  }
  return null;
}

function isOwnedByCurrentUser(st: fsSync.Stats, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}

function verifyRealDirSync(dirPath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = fsSync.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (!isOwnedByCurrentUser(st, platform)) return false;
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultGeminiCachePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedCachePaths | null {
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, "agy-fast");
  return { cacheDir, strictDirs: [cacheParent, cacheDir] };
}

function readSafeSwarmRulesFlagFromPaths(
  resolved: ResolvedCachePaths,
  platform: NodeJS.Platform,
): boolean | null {
  for (const dir of resolved.strictDirs) {
    if (!verifyRealDirSync(dir, platform)) return null;
  }
  let realCacheDir: string;
  try {
    realCacheDir = fsSync.realpathSync(resolved.cacheDir);
  } catch {
    return null;
  }
  if (!verifyRealDirSync(realCacheDir, platform)) return null;
  const configPath = path.join(realCacheDir, "config.json");
  let st: fsSync.Stats;
  try {
    st = fsSync.lstatSync(configPath);
  } catch {
    return null;
  }
  if (
    st.isSymbolicLink() ||
    !st.isFile() ||
    !isOwnedByCurrentUser(st, platform) ||
    st.size > SWARM_RULES_CONFIG_MAX_BYTES
  ) {
    return null;
  }
  let fd: number | undefined;
  try {
    const noFollow =
      platform !== "win32" && typeof fsSync.constants.O_NOFOLLOW === "number"
        ? fsSync.constants.O_NOFOLLOW
        : 0;
    fd = fsSync.openSync(configPath, fsSync.constants.O_RDONLY | noFollow);
    const fdStat = fsSync.fstatSync(fd);
    if (
      !fdStat.isFile() ||
      !isOwnedByCurrentUser(fdStat, platform) ||
      fdStat.size > SWARM_RULES_CONFIG_MAX_BYTES
    ) {
      return null;
    }
    const buf = Buffer.alloc(fdStat.size);
    let offset = 0;
    while (offset < fdStat.size) {
      const n = fsSync.readSync(fd, buf, offset, fdStat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const parsed = JSON.parse(buf.subarray(0, offset).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parseSwarmRulesConfigValue((parsed as Record<string, unknown>).swarmRules);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function readSafeSwarmRulesFlag(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean | null {
  const resolved = resolveCachePaths(env, platform);
  if (!resolved) return null;
  const primary = readSafeSwarmRulesFlagFromPaths(resolved, platform);
  if (primary !== null) return primary;
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (!customCache && geminiHome) {
    const fallback = resolveDefaultGeminiCachePaths(env, platform);
    if (fallback && path.resolve(fallback.cacheDir) !== path.resolve(resolved.cacheDir)) {
      return readSafeSwarmRulesFlagFromPaths(fallback, platform);
    }
  }
  return null;
}

export function isSwarmRulesEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const rawEnv = getEnvValue(env, "AGY_FAST_SWARM_RULES", platform)?.trim().toLowerCase();
  if (rawEnv) {
    if (ENABLED_VALUES.has(rawEnv)) return true;
    if (DISABLED_VALUES.has(rawEnv)) return false;
  }
  const cfgVal = readSafeSwarmRulesFlag(env, platform);
  return cfgVal !== null ? cfgVal : true;
}

function isExecutableBinOnPath(
  binName: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const rawPath = getEnvValue(env, "PATH", platform) || "";
  if (!rawPath) return false;
  const sep = platform === "win32" ? ";" : ":";
  const dirs = rawPath
    .split(sep)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const candidates =
    platform === "win32"
      ? [`${binName}.cmd`, `${binName}.exe`, `${binName}.ps1`, binName]
      : [binName];
  for (const dir of dirs) {
    for (const file of candidates) {
      const full = path.join(dir, file);
      try {
        const st = fsSync.statSync(full);
        if (!st.isFile()) continue;
        if (platform !== "win32") {
          fsSync.accessSync(full, fsSync.constants.X_OK);
        }
        return true;
      } catch {
        // continue
      }
    }
  }
  return false;
}

export function resolveSwarmCliCommand(
  pluginDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (isExecutableBinOnPath("agy-fast-mcp", env, platform)) {
    return "agy-fast-mcp --cli";
  }
  const entry = path.join(path.resolve(pluginDir), "dist", "mcp-server.mjs");
  const entryPosix = entry.split(path.sep).join("/");
  const escaped =
    platform === "win32"
      ? entryPosix.replace(/"/g, '\\"')
      : entryPosix.replace(/(["\\$`])/g, "\\$1");
  return `node "${escaped}" --cli`;
}

export function renderWorkspaceSwarmRulesBlock(cliCmd: string): string {
  return [
    SWARM_RULES_START_MARKER,
    "## agy-fast Worker CLI (only when `mcp_agy-fast_fast_*` tools are absent)",
    "If `mcp_agy-fast_fast_*` MCP tools are NOT mounted (e.g., Swarm workers / subagents), batch multi-op calls via `run_command` instead of serial `rg`/`find`/multi-`edit_file` turns (keep parallel `read_file` for `<=3` known-small files or known line ranges):",
    `- \`${cliCmd} search --path <dir> --text "foo" --git "status --short"\` (per-query modifiers precede each query)`,
    `- \`${cliCmd} outline --skeleton a.ts b.ts\` (before reading \`>800\`-line or \`>=3\` unknown files)`,
    `- \`${cliCmd} slice a.ts:1-60 b.ts::Sym\` | \`${cliCmd} edit --stdin\` (omit \`startLine\`/\`endLine\` on unique blocks) | \`${cliCmd} check --compact "c1" "c2"\``,
    `If \`mcp_agy-fast_fast_*\` IS mounted, follow plugin rules instead (\`${cliCmd} --help\` for full flags).`,
    SWARM_RULES_END_MARKER,
  ].join("\n");
}

function detectEol(text: string | null): "\r\n" | "\n" {
  if (text && text.includes("\r\n")) return "\r\n";
  return "\n";
}

function findMarkedSpan(
  text: string,
  startMarker: string,
  endMarker: string,
): { start: number; end: number } | null {
  const start = text.indexOf(startMarker);
  if (start === -1) return null;
  const endPos = text.indexOf(endMarker, start + startMarker.length);
  if (endPos === -1) return null;
  return { start, end: endPos + endMarker.length };
}

export function upsertMarkedBlock(
  existing: string | null,
  block: string,
  startMarker: string = SWARM_RULES_START_MARKER,
  endMarker: string = SWARM_RULES_END_MARKER,
): { content: string; changed: boolean } {
  const eol = detectEol(existing);
  const normalizedBlock = block.replace(/\r?\n/g, eol);

  if (existing === null || existing.length === 0) {
    const content = `${normalizedBlock}${eol}`;
    return { content, changed: existing !== content };
  }

  const span = findMarkedSpan(existing, startMarker, endMarker);
  if (span) {
    const next = `${existing.slice(0, span.start)}${normalizedBlock}${existing.slice(span.end)}`;
    return { content: next, changed: next !== existing };
  }

  if (existing.trim().length === 0) {
    const content = `${normalizedBlock}${eol}`;
    return { content, changed: existing !== content };
  }

  const sep = existing.endsWith(`${eol}${eol}`)
    ? ""
    : existing.endsWith(eol)
      ? eol
      : `${eol}${eol}`;
  const content = `${existing}${sep}${normalizedBlock}${eol}`;
  return { content, changed: content !== existing };
}

export function stripMarkedBlock(
  existing: string,
  startMarker: string = SWARM_RULES_START_MARKER,
  endMarker: string = SWARM_RULES_END_MARKER,
): { content: string; removed: boolean; isEmpty: boolean } {
  const span = findMarkedSpan(existing, startMarker, endMarker);
  if (!span) {
    return { content: existing, removed: false, isEmpty: existing.trim().length === 0 };
  }
  const eol = detectEol(existing);
  const before = existing.slice(0, span.start).replace(/(?:\r?\n)+$/, "");
  const after = existing.slice(span.end).replace(/^(?:\r?\n)+/, "");
  let content = "";
  if (before && after) {
    content = `${before}${eol}${eol}${after}`;
    if (!content.endsWith(eol)) content += eol;
  } else if (before) {
    content = `${before}${eol}`;
  } else if (after) {
    content = after;
    if (!content.endsWith(eol)) content += eol;
  }
  return { content, removed: true, isEmpty: content.trim().length === 0 };
}

async function resolveGitRepoInfo(
  workspaceDir: string,
): Promise<{ repoRoot: string; gitCommonDir: string } | null> {
  let current = path.resolve(workspaceDir);
  for (let depth = 0; depth < 32; depth++) {
    const dotGit = path.join(current, ".git");
    try {
      const st = await fs.lstat(dotGit);
      let gitDir = "";
      if (st.isDirectory()) {
        gitDir = dotGit;
      } else if (st.isFile()) {
        const raw = await fs.readFile(dotGit, "utf8");
        const m = /^gitdir:\s*(.+)$/im.exec(raw.trim());
        if (m?.[1]) {
          gitDir = path.resolve(current, m[1].trim());
        }
      }
      if (gitDir) {
        let gitCommonDir = gitDir;
        try {
          const commonRaw = await fs.readFile(path.join(gitDir, "commondir"), "utf8");
          const trimmed = commonRaw.trim();
          if (trimmed) {
            gitCommonDir = path.resolve(gitDir, trimmed);
          }
        } catch {
          // Standard repo without commondir file
        }
        return { repoRoot: current, gitCommonDir };
      }
    } catch {
      // Not at this level
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function isGitTrackedFile(
  repoRoot: string,
  relPosixPath: string,
  timeoutMs = GIT_CHECK_TIMEOUT_MS,
): Promise<"tracked" | "untracked" | "unknown"> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [
        ...HARDENED_GIT_BASE_ARGS,
        "-C",
        repoRoot,
        "ls-files",
        "--error-unmatch",
        "--",
        relPosixPath,
      ],
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
        },
      },
      (err) => {
        if (!err) {
          resolve("tracked");
          return;
        }
        const code = (err as { code?: number | string | null }).code;
        if (code === 1) {
          resolve("untracked");
          return;
        }
        resolve("unknown");
      },
    );
  });
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await fs.writeFile(tmpPath, content, { encoding: "utf8", flag: "wx" });
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function ensureGitInfoExcludeEntry(
  gitCommonDir: string,
  relPosixPath: string,
): Promise<{ excludePath: string; entry: string; added: boolean } | null> {
  const escapedRel = relPosixPath.replace(/^\/+/, "").replace(/([*?[\]\\])/g, "\\$1");
  const entry = `/${escapedRel}`;
  const infoDir = path.join(gitCommonDir, "info");
  const excludePath = path.join(infoDir, "exclude");

  try {
    const infoStat = await fs.lstat(infoDir).catch(() => null);
    if (infoStat) {
      if (infoStat.isSymbolicLink() || !infoStat.isDirectory()) return null;
    } else {
      await fs.mkdir(infoDir, { recursive: true });
    }

    let existing: string | null = null;
    const exStat = await fs.lstat(excludePath).catch(() => null);
    if (exStat) {
      if (exStat.isSymbolicLink() || !exStat.isFile()) return null;
      existing = await fs.readFile(excludePath, "utf8");
    }

    if (existing !== null) {
      const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
      if (existingLines.has(entry)) {
        return { excludePath, entry, added: false };
      }
    }

    let managedEntries: string[] = [];
    if (existing !== null) {
      const span = findMarkedSpan(existing, SWARM_RULES_EXCLUDE_START, SWARM_RULES_EXCLUDE_END);
      if (span) {
        const body = existing
          .slice(span.start + SWARM_RULES_EXCLUDE_START.length, span.end - SWARM_RULES_EXCLUDE_END.length);
        managedEntries = body
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
      }
    }
    if (!managedEntries.includes(entry)) {
      managedEntries.push(entry);
    }
    const block = [
      SWARM_RULES_EXCLUDE_START,
      ...managedEntries,
      SWARM_RULES_EXCLUDE_END,
    ].join("\n");
    const upserted = upsertMarkedBlock(
      existing,
      block,
      SWARM_RULES_EXCLUDE_START,
      SWARM_RULES_EXCLUDE_END,
    );
    if (upserted.changed) {
      await writeFileAtomically(excludePath, upserted.content);
    }
    return { excludePath, entry, added: true };
  } catch {
    return null;
  }
}

export async function removeGitInfoExcludeEntry(
  excludePath: string,
  entry: string,
): Promise<boolean> {
  try {
    const exStat = await fs.lstat(excludePath).catch(() => null);
    if (!exStat || exStat.isSymbolicLink() || !exStat.isFile()) return false;
    const existing = await fs.readFile(excludePath, "utf8");
    const span = findMarkedSpan(existing, SWARM_RULES_EXCLUDE_START, SWARM_RULES_EXCLUDE_END);
    if (!span) return false;
    const body = existing.slice(
      span.start + SWARM_RULES_EXCLUDE_START.length,
      span.end - SWARM_RULES_EXCLUDE_END.length,
    );
    const remaining = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && l !== entry);
    if (remaining.length === 0) {
      const stripped = stripMarkedBlock(
        existing,
        SWARM_RULES_EXCLUDE_START,
        SWARM_RULES_EXCLUDE_END,
      );
      if (stripped.removed) {
        await writeFileAtomically(excludePath, stripped.content);
        return true;
      }
      return false;
    }
    const nextBlock = [
      SWARM_RULES_EXCLUDE_START,
      ...remaining,
      SWARM_RULES_EXCLUDE_END,
    ].join("\n");
    const upserted = upsertMarkedBlock(
      existing,
      nextBlock,
      SWARM_RULES_EXCLUDE_START,
      SWARM_RULES_EXCLUDE_END,
    );
    if (upserted.changed) {
      await writeFileAtomically(excludePath, upserted.content);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function isSafeSwarmRulesWorkspace(
  workspaceDir: string,
  pluginDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!workspaceDir || hasUnsafeControlChars(workspaceDir)) return false;
  const resolved = path.resolve(workspaceDir);
  try {
    const st = await fs.stat(resolved);
    if (!st.isDirectory()) return false;
  } catch {
    return false;
  }
  if (await isHomeOrSystemRoot(resolved, undefined, env)) return false;

  const canonWs = canonicalizeDirSync(resolved);
  try {
    const canonTmp = canonicalizeDirSync(os.tmpdir());
    const caseInsensitive = platform === "win32" || platform === "darwin";
    if (
      (caseInsensitive ? canonWs.toLowerCase() : canonWs) ===
      (caseInsensitive ? canonTmp.toLowerCase() : canonTmp)
    ) {
      return false;
    }
  } catch {
    // ignore tmpdir errors
  }

  if (
    isPluginInstallDir(resolved, pluginDir, env, {
      allowLinkedDevCheckout: false,
    })
  ) {
    return false;
  }

  // Skip Antigravity plugin repository roots: plugins load rules only from rules/
  // and root GEMINI.md triggers strict `agy plugin validate --strict` warnings.
  for (const relManifest of PLUGIN_ROOT_MANIFESTS) {
    const manifestStat = await fs.lstat(path.join(resolved, relManifest)).catch(() => null);
    if (manifestStat && manifestStat.isFile()) {
      return false;
    }
  }

  const geminiBase = resolveGeminiBaseDir(env, platform);
  if (geminiBase) {
    const canonGemini = canonicalizeDirSync(geminiBase);
    if (isSameOrSubdir(canonWs, canonGemini)) {
      return false;
    }
  }

  return true;
}

async function ensureVerifiedCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const resolved = resolveCachePaths(env, platform);
  if (!resolved) return null;
  try {
    await fs.mkdir(resolved.cacheDir, { recursive: true, mode: 0o700 });
    for (const dir of resolved.strictDirs) {
      if (!verifyRealDirSync(dir, platform)) return null;
    }
    const realCache = fsSync.realpathSync(resolved.cacheDir);
    if (!verifyRealDirSync(realCache, platform)) return null;
    return realCache;
  } catch {
    return null;
  }
}

async function recordTrackedSwarmRule(
  entry: SwarmRulesTrackedEntry,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const cacheDir = await ensureVerifiedCacheDir(env, platform);
  if (!cacheDir) return;
  const statePath = path.join(cacheDir, SWARM_RULES_STATE_FILENAME);
  let state: SwarmRulesStateFile = { version: 1, entries: [] };
  try {
    const st = await fs.lstat(statePath);
    if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st, platform)) {
      return;
    }
    if (st.size <= SWARM_RULES_CONFIG_MAX_BYTES * 4) {
      const parsed = JSON.parse(await fs.readFile(statePath, "utf8")) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as SwarmRulesStateFile).entries)
      ) {
        state = {
          version: 1,
          entries: (parsed as SwarmRulesStateFile).entries.filter(
            (e): e is SwarmRulesTrackedEntry =>
              Boolean(e && typeof e.filePath === "string" && typeof e.workspaceDir === "string"),
          ),
        };
      }
    }
  } catch {
    // fresh state
  }

  const caseInsensitive = platform === "win32" || platform === "darwin";
  const keyOf = (p: string) => (caseInsensitive ? path.resolve(p).toLowerCase() : path.resolve(p));
  const targetKey = keyOf(entry.filePath);
  const existing = state.entries.find((e) => keyOf(e.filePath) === targetKey);
  const merged: SwarmRulesTrackedEntry = existing
    ? {
        workspaceDir: entry.workspaceDir,
        filePath: entry.filePath,
        // Preserve original creation & exclude ownership flags across subsequent updates
        createdFile: existing.createdFile,
        ...(existing.excludePath || entry.excludePath
          ? { excludePath: existing.excludePath || entry.excludePath }
          : {}),
        ...(existing.excludeEntry || entry.excludeEntry
          ? { excludeEntry: existing.excludeEntry || entry.excludeEntry }
          : {}),
        updatedAt: entry.updatedAt,
      }
    : entry;

  const filtered = state.entries.filter((e) => keyOf(e.filePath) !== targetKey);
  filtered.unshift(merged);
  state.entries = filtered.slice(0, SWARM_RULES_MAX_TRACKED);
  await writeFileAtomically(statePath, `${JSON.stringify(state, null, 2)}\n`).catch(() => {});
}

export async function syncWorkspaceSwarmRules(options: {
  workspaceDir: string;
  pluginDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  forceEnable?: boolean;
}): Promise<SwarmRulesSyncResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  try {
    if (!options.forceEnable && !isSwarmRulesEnabled(env, platform)) {
      return { status: "disabled" };
    }

    if (!(await isSafeSwarmRulesWorkspace(options.workspaceDir, options.pluginDir, env, platform))) {
      return { status: "skipped-unsafe" };
    }

    const resolvedWs = path.resolve(options.workspaceDir);
    const realWs = await fs.realpath(resolvedWs).catch(() => resolvedWs);
    const geminiPath = path.join(resolvedWs, "GEMINI.md");
    const realGeminiPath = path.join(realWs, "GEMINI.md");

    let existingText: string | null = null;
    const stat = await fs.lstat(geminiPath).catch(() => null);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { status: "skipped-symlink", filePath: geminiPath };
      }
      if (stat.size > ANTIGRAVITY_RULE_CAP_BYTES) {
        return { status: "skipped-size-cap", filePath: geminiPath };
      }
      const rawBuf = await fs.readFile(geminiPath);
      if (detectUtf16Bom(rawBuf) !== null || rawBuf.includes(0)) {
        return { status: "skipped-binary", filePath: geminiPath };
      }
      existingText = rawBuf.toString("utf8");
    }

    const cliCmd = resolveSwarmCliCommand(options.pluginDir, env, platform);
    const block = renderWorkspaceSwarmRulesBlock(cliCmd);
    const upserted = upsertMarkedBlock(
      existingText,
      block,
      SWARM_RULES_START_MARKER,
      SWARM_RULES_END_MARKER,
    );

    // Fast path: already present and byte-identical -> 0 writes, 0 git subprocesses
    if (existingText !== null && !upserted.changed) {
      return { status: "unchanged", filePath: geminiPath };
    }

    if (Buffer.byteLength(upserted.content, "utf8") > ANTIGRAVITY_RULE_CAP_BYTES) {
      return { status: "skipped-size-cap", filePath: geminiPath };
    }

    const gitInfo = await resolveGitRepoInfo(realWs);
    let excludePath: string | undefined;
    let excludeEntry: string | undefined;
    let excludeUpdated = false;

    if (gitInfo) {
      const relPosix = path.relative(gitInfo.repoRoot, realGeminiPath).split(path.sep).join("/");
      const tracked = await isGitTrackedFile(gitInfo.repoRoot, relPosix);
      if (tracked !== "untracked") {
        return { status: "skipped-tracked", filePath: geminiPath };
      }
      if (existingText === null) {
        const exRes = await ensureGitInfoExcludeEntry(gitInfo.gitCommonDir, relPosix);
        if (!exRes) {
          return { status: "error", filePath: geminiPath };
        }
        if (exRes.added) {
          excludePath = exRes.excludePath;
          excludeEntry = exRes.entry;
          excludeUpdated = true;
        }
      }
    }

    await writeFileAtomically(geminiPath, upserted.content);
    await recordTrackedSwarmRule(
      {
        workspaceDir: resolvedWs,
        filePath: geminiPath,
        createdFile: existingText === null,
        ...(excludePath ? { excludePath } : {}),
        ...(excludeEntry ? { excludeEntry } : {}),
        updatedAt: new Date().toISOString(),
      },
      env,
      platform,
    );

    return {
      status: existingText === null ? "created" : "updated",
      filePath: geminiPath,
      excludeUpdated,
    };
  } catch {
    return { status: "error" };
  }
}

async function cleanupTrackedSwarmRulesFromCachePaths(
  resolved: ResolvedCachePaths,
  platform: NodeJS.Platform,
  result: SwarmRulesCleanupResult,
): Promise<void> {
  for (const dir of resolved.strictDirs) {
    if (!verifyRealDirSync(dir, platform)) return;
  }
  let realCache: string;
  try {
    realCache = fsSync.realpathSync(resolved.cacheDir);
  } catch {
    return;
  }
  const statePath = path.join(realCache, SWARM_RULES_STATE_FILENAME);
  let state: SwarmRulesStateFile | null = null;
  try {
    const st = await fs.lstat(statePath);
    if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st, platform)) {
      return;
    }
    const parsed = JSON.parse(await fs.readFile(statePath, "utf8")) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as SwarmRulesStateFile).entries)
    ) {
      state = parsed as SwarmRulesStateFile;
    }
  } catch {
    return;
  }
  if (!state) return;

  const remaining: SwarmRulesTrackedEntry[] = [];
  for (const entry of state.entries) {
    if (!entry || typeof entry.filePath !== "string") continue;
    try {
      const st = await fs.lstat(entry.filePath).catch(() => null);
      if (st && !st.isSymbolicLink() && st.isFile()) {
        const raw = await fs.readFile(entry.filePath, "utf8");
        const stripped = stripMarkedBlock(raw, SWARM_RULES_START_MARKER, SWARM_RULES_END_MARKER);
        if (stripped.removed) {
          if (entry.createdFile && stripped.isEmpty) {
            await fs.unlink(entry.filePath);
            result.deletedFiles++;
          } else {
            await writeFileAtomically(entry.filePath, stripped.content);
            result.cleanedFiles++;
          }
        }
      }
      if (entry.excludePath && entry.excludeEntry) {
        if (await removeGitInfoExcludeEntry(entry.excludePath, entry.excludeEntry)) {
          result.cleanedExcludes++;
        }
      }
    } catch {
      remaining.push(entry);
    }
  }

  result.remainingEntries += remaining.length;
  if (remaining.length === 0) {
    await fs.unlink(statePath).catch(() => {});
  } else {
    await writeFileAtomically(
      statePath,
      `${JSON.stringify({ version: 1, entries: remaining }, null, 2)}\n`,
    ).catch(() => {});
  }
}

export async function cleanupTrackedSwarmRules(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<SwarmRulesCleanupResult> {
  const result: SwarmRulesCleanupResult = {
    cleanedFiles: 0,
    deletedFiles: 0,
    cleanedExcludes: 0,
    remainingEntries: 0,
  };
  const resolved = resolveCachePaths(env, platform);
  if (!resolved) return result;
  await cleanupTrackedSwarmRulesFromCachePaths(resolved, platform, result);

  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (!customCache && geminiHome) {
    const fallback = resolveDefaultGeminiCachePaths(env, platform);
    if (fallback && path.resolve(fallback.cacheDir) !== path.resolve(resolved.cacheDir)) {
      await cleanupTrackedSwarmRulesFromCachePaths(fallback, platform, result);
    }
  }
  return result;
}
