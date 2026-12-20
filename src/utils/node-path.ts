import { spawnSync } from "node:child_process";
import fsSync, { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";

const CONTROL_CHAR_RE = /[\0\r\n]/;
const EPHEMERAL_NODE_PATH_RE = /(?:^|[\\/])fnm_multishells?(?:[_\\/]|$)/i;
const HOMEBREW_CELLAR_NODE_RE = /^(.*)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/node$/;

export type NodePathSetting = string; // "auto" | "node" | absolute path

export interface ResolveNodeCommandOptions {
  modeOrPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  existingCommand?: string | null;
  probeNodeMajor?: (binPath: string) => number | null;
}

export interface ResolvedNodeCommand {
  command: string;
  source:
    | "explicit-bare"
    | "explicit-path"
    | "explicit-fallback-auto"
    | "path-symlink"
    | "homebrew-prefix"
    | "known-symlink"
    | "existing-command"
    | "exec-path"
    | "electron-fallback-node"
    | "agy-node"
    | "bare-fallback";
}

function getEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (env[key] !== undefined) return env[key];
  if (platform !== "win32") return undefined;
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

function getNodeHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const userProfile = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const hd = getEnvValue(env, "HOMEDRIVE", platform);
    const hp = getEnvValue(env, "HOMEPATH", platform);
    const driveHome = hd && hp ? `${hd}${hp}`.trim() : "";
    if (driveHome) return driveHome;
    const home = getEnvValue(env, "HOME", platform)?.trim();
    if (home) return home;
    return os.homedir();
  }
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}

export function expandHomePrefix(
  rawPath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  const home = getNodeHomeDir(env, platform);
  if (trimmed === "~") return home;
  if (
    trimmed.startsWith("~/") ||
    (platform === "win32" && trimmed.startsWith("~\\"))
  ) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Parses a persisted or env `nodePath` configuration value (`"auto"`, `"node"`/`"bare"`,
 * or an absolute executable path after optional `~/` expansion).
 */
export function parseNodePathPreference(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || CONTROL_CHAR_RE.test(trimmed)) {
    return "";
  }
  const lower = trimmed.toLowerCase();
  if (lower === "auto") return "auto";
  if (lower === "node" || lower === "bare") return "node";
  const expanded = expandHomePrefix(trimmed, env, platform);
  if (!expanded || CONTROL_CHAR_RE.test(expanded) || !path.isAbsolute(expanded)) {
    return "";
  }
  return path.normalize(expanded);
}

function toComparePath(p: string, platform: NodeJS.Platform): string {
  const normalized = path.resolve(p);
  return platform === "win32" || platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

function safeRealpath(targetPath: string): string | null {
  try {
    return typeof fsSync.realpathSync.native === "function"
      ? fsSync.realpathSync.native(targetPath)
      : fsSync.realpathSync(targetPath);
  } catch {
    return null;
  }
}

export function isExecutableFileSync(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const st = fsSync.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      fsSync.accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true if the path lives inside an ephemeral per-session directory such as
 * `fnm_multishells` or the OS temp directory so copied configs never pin dead paths.
 */
export function isEphemeralNodePath(
  candidatePath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalized = path.resolve(candidatePath);
  if (EPHEMERAL_NODE_PATH_RE.test(normalized)) {
    return true;
  }
  const cmp = toComparePath(normalized, platform);
  const tmpRoots = new Set<string>();
  const envTmp = getEnvValue(env, "TMPDIR", platform) || getEnvValue(env, "TEMP", platform);
  if (envTmp) {
    tmpRoots.add(toComparePath(envTmp, platform));
    const realEnvTmp = safeRealpath(envTmp);
    if (realEnvTmp) tmpRoots.add(toComparePath(realEnvTmp, platform));
  } else {
    const osTmp = os.tmpdir();
    if (osTmp) {
      tmpRoots.add(toComparePath(osTmp, platform));
      const realTmp = safeRealpath(osTmp);
      if (realTmp) tmpRoots.add(toComparePath(realTmp, platform));
    }
  }
  for (const root of tmpRoots) {
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (cmp.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export function isElectronNodeProcess(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const raw = getEnvValue(env, "ELECTRON_RUN_AS_NODE", platform)?.trim().toLowerCase();
  return Boolean(raw && raw !== "0" && raw !== "false");
}

function getPathEntries(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const rawPath = getEnvValue(env, "PATH", platform) || "";
  const entries: string[] = [];
  for (const raw of rawPath.split(path.delimiter)) {
    let entry = raw.trim();
    if (!entry) continue;
    if (
      platform === "win32" &&
      entry.startsWith('"') &&
      entry.endsWith('"') &&
      entry.length >= 2
    ) {
      entry = entry.slice(1, -1).trim();
    }
    entry = expandHomePrefix(entry, env, platform);
    if (entry && path.isAbsolute(entry)) {
      entries.push(entry);
    }
  }
  return entries;
}

export function defaultProbeNodeMajor(binPath: string): number | null {
  try {
    const args = ["-p", "process.versions.node"];
    const baseOpts = {
      encoding: "utf8" as const,
      timeout: 3000,
      windowsHide: true,
    };
    const res =
      process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binPath)
        ? spawnSync(
            "cmd.exe",
            [
              "/d",
              "/s",
              "/c",
              `"${[binPath, ...args].map((s) => `"${String(s).replace(/"/g, '""')}"`).join(" ")}"`,
            ],
            { ...baseOpts, windowsVerbatimArguments: true },
          )
        : spawnSync(binPath, args, baseOpts);
    if (res.error || res.status !== 0) return null;
    const match = /^v?(\d+)\.\d+\.\d+/.exec((res.stdout || "").trim());
    if (!match) return null;
    const major = Number.parseInt(match[1]!, 10);
    return Number.isInteger(major) ? major : null;
  } catch {
    return null;
  }
}

function isAgyNodeWrapperPath(candidatePath: string): boolean {
  const base = path.basename(candidatePath).toLowerCase();
  return base === "agy-node" || base === "agy-node.cmd";
}

function listPosixNvmNodeCandidates(home: string): string[] {
  const nvmDir = path.join(home, ".nvm", "versions", "node");
  try {
    const dirs = fsSync
      .readdirSync(nvmDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^v?\d+\.\d+\.\d+$/.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => {
        const pa = a.replace(/^v/, "").split(".").map(Number);
        const pb = b.replace(/^v/, "").split(".").map(Number);
        for (let i = 0; i < 3; i++) {
          if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
        }
        return 0;
      });
    return dirs.map((d) => path.join(nvmDir, d, "bin", "node"));
  } catch {
    return [];
  }
}

function getKnownPosixNodePaths(home: string): string[] {
  return [
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    "/home/linuxbrew/.linuxbrew/bin/node",
    "/opt/local/bin/node",
    "/usr/bin/node",
    path.join(home, ".nvm", "current", "bin", "node"),
    path.join(home, ".local", "share", "fnm", "aliases", "default", "bin", "node"),
    path.join(home, ".local", "bin", "node"),
    path.join(home, ".volta", "bin", "node"),
  ];
}

function getKnownWindowsNodePaths(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
): string[] {
  const out: string[] = [];
  const nvmSym = getEnvValue(env, "NVM_SYMLINK", platform)?.trim();
  if (nvmSym) out.push(path.join(nvmSym, "node.exe"));
  const progFiles = getEnvValue(env, "ProgramFiles", platform)?.trim();
  if (progFiles) out.push(path.join(progFiles, "nodejs", "node.exe"));
  const progFilesX86 = getEnvValue(env, "ProgramFiles(x86)", platform)?.trim();
  if (progFilesX86) out.push(path.join(progFilesX86, "nodejs", "node.exe"));
  const localAppData = getEnvValue(env, "LOCALAPPDATA", platform)?.trim();
  if (localAppData) out.push(path.join(localAppData, "Programs", "nodejs", "node.exe"));
  out.push(path.join(home, "scoop", "apps", "nodejs", "current", "node.exe"));
  out.push(path.join(home, "scoop", "apps", "nodejs-lts", "current", "node.exe"));
  return out;
}

function findMatchingPathNode(
  execRealCmp: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const names = platform === "win32" ? ["node.exe"] : ["node"];
  for (const dir of getPathEntries(env, platform)) {
    for (const name of names) {
      const cand = path.join(dir, name);
      if (isEphemeralNodePath(cand, env, platform)) continue;
      if (!isExecutableFileSync(cand, platform)) continue;
      const real = safeRealpath(cand);
      if (real && toComparePath(real, platform) === execRealCmp) {
        return cand;
      }
    }
  }
  return null;
}

function findHomebrewStableNode(
  execReal: string,
  execRealCmp: string,
  platform: NodeJS.Platform,
): string | null {
  if (platform === "win32") return null;
  const normalizedReal = execReal.replace(/\\/g, "/");
  const m = HOMEBREW_CELLAR_NODE_RE.exec(normalizedReal);
  if (!m) return null;
  const prefix = m[1]!;
  const pkg = m[2]!;
  for (const cand of [
    path.join(prefix, "bin", "node"),
    path.join(prefix, "opt", pkg, "bin", "node"),
  ]) {
    if (!isExecutableFileSync(cand, platform)) continue;
    const real = safeRealpath(cand);
    if (real && toComparePath(real, platform) === execRealCmp) {
      return cand;
    }
  }
  return null;
}

/**
 * Resolves a stable, upgrade-resilient absolute path to Node.js >= 20 for copied
 * `mcp_config.json` and `hooks.json` so GUI hosts with minimal `$PATH` can spawn agy-fast.
 */
export function resolveAutoNodeCommand(
  options: Omit<ResolveNodeCommandOptions, "modeOrPath"> = {},
): ResolvedNodeCommand {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const home = getNodeHomeDir(env, platform);
  const probeMajor = options.probeNodeMajor ?? defaultProbeNodeMajor;
  const existingCommand =
    typeof options.existingCommand === "string" && options.existingCommand.trim()
      ? options.existingCommand.trim()
      : null;

  if (!isElectronNodeProcess(env, platform) && execPath && path.isAbsolute(execPath)) {
    const execReal = safeRealpath(execPath) ?? path.resolve(execPath);
    const execRealCmp = toComparePath(execReal, platform);

    const pathMatch = findMatchingPathNode(execRealCmp, env, platform);
    if (pathMatch) {
      return { command: pathMatch, source: "path-symlink" };
    }

    const brewMatch = findHomebrewStableNode(execReal, execRealCmp, platform);
    if (brewMatch) {
      return { command: brewMatch, source: "homebrew-prefix" };
    }

    const knownPaths =
      platform === "win32"
        ? getKnownWindowsNodePaths(env, home, platform)
        : getKnownPosixNodePaths(home);
    for (const cand of knownPaths) {
      if (!isExecutableFileSync(cand, platform)) continue;
      const real = safeRealpath(cand);
      if (real && toComparePath(real, platform) === execRealCmp) {
        return { command: cand, source: "known-symlink" };
      }
    }

    if (
      existingCommand &&
      path.isAbsolute(existingCommand) &&
      !isEphemeralNodePath(existingCommand, env, platform) &&
      isExecutableFileSync(existingCommand, platform)
    ) {
      const existingReal = safeRealpath(existingCommand);
      if (existingReal && toComparePath(existingReal, platform) === execRealCmp) {
        return { command: existingCommand, source: "existing-command" };
      }
    }

    const safeExec = isEphemeralNodePath(execPath, env, platform) ? execReal : execPath;
    if (isExecutableFileSync(safeExec, platform)) {
      return { command: safeExec, source: "exec-path" };
    }
  }

  // Running inside Electron (e.g. via agy-node): search for a standalone Node >= 20 binary
  // first so mcp_config.json never invokes an Electron GUI binary without ELECTRON_RUN_AS_NODE=1.
  const standaloneCandidates: string[] = [];
  if (
    existingCommand &&
    path.isAbsolute(existingCommand) &&
    !isAgyNodeWrapperPath(existingCommand) &&
    !isEphemeralNodePath(existingCommand, env, platform)
  ) {
    standaloneCandidates.push(existingCommand);
  }
  const pathNames = platform === "win32" ? ["node.exe"] : ["node"];
  for (const dir of getPathEntries(env, platform)) {
    for (const name of pathNames) {
      const cand = path.join(dir, name);
      if (!isEphemeralNodePath(cand, env, platform)) {
        standaloneCandidates.push(cand);
      }
    }
  }
  if (platform === "win32") {
    standaloneCandidates.push(...getKnownWindowsNodePaths(env, home, platform));
  } else {
    standaloneCandidates.push(...getKnownPosixNodePaths(home), ...listPosixNvmNodeCandidates(home));
  }

  const seen = new Set<string>();
  for (const cand of standaloneCandidates) {
    const key = toComparePath(cand, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isExecutableFileSync(cand, platform)) continue;
    const major = probeMajor(cand);
    if (major !== null && major >= 20) {
      return { command: cand, source: "electron-fallback-node" };
    }
  }

  // Last resort under Electron: use Antigravity's agy-node wrapper script (which sets ELECTRON_RUN_AS_NODE=1)
  const agyCandidates: string[] = [];
  const envAgyNode = getEnvValue(env, "ANTIGRAVITY_NODE_PATH", platform)?.trim();
  if (envAgyNode && path.isAbsolute(envAgyNode)) {
    agyCandidates.push(envAgyNode);
  }
  if (platform === "darwin") {
    agyCandidates.push(
      path.join(home, "Library", "Application Support", "Antigravity", "bin", "agy-node"),
    );
  } else if (platform === "win32") {
    const appData = getEnvValue(env, "APPDATA", platform)?.trim();
    if (appData) agyCandidates.push(path.join(appData, "Antigravity", "bin", "agy-node.cmd"));
  } else {
    agyCandidates.push(path.join(home, ".antigravity", "bin", "agy-node"));
  }
  for (const cand of agyCandidates) {
    if (!isExecutableFileSync(cand, platform)) continue;
    const major = probeMajor(cand);
    if (major !== null && major >= 20) {
      return { command: cand, source: "agy-node" };
    }
  }

  return { command: "node", source: "bare-fallback" };
}

/**
 * Resolves the `command` value to write into copied `mcp_config.json` and `hooks.json`
 * according to the effective `nodePath` setting (`"auto"`, `"node"`, or an explicit path).
 */
export function resolveNodeCommandForPlugin(
  options: ResolveNodeCommandOptions = {},
): ResolvedNodeCommand {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const rawMode = typeof options.modeOrPath === "string" ? options.modeOrPath.trim() : "";
  const mode = parseNodePathPreference(rawMode, env, platform) || "auto";

  if (mode === "node") {
    return { command: "node", source: "explicit-bare" };
  }

  if (mode !== "auto") {
    if (isExecutableFileSync(mode, platform)) {
      const execReal = !isElectronNodeProcess(env, platform) ? safeRealpath(execPath) : null;
      const modeReal = safeRealpath(mode);
      if (
        execReal &&
        modeReal &&
        toComparePath(execReal, platform) === toComparePath(modeReal, platform)
      ) {
        return { command: mode, source: "explicit-path" };
      }
      const probeMajor = options.probeNodeMajor ?? defaultProbeNodeMajor;
      const major = probeMajor(mode);
      if (major !== null && major >= 20) {
        return { command: mode, source: "explicit-path" };
      }
    }
    const autoRes = resolveAutoNodeCommand(options);
    return { command: autoRes.command, source: "explicit-fallback-auto" };
  }

  return resolveAutoNodeCommand(options);
}

function escapePosixSingleQuoted(str: string): string {
  return String(str).replace(/'/g, "'\\''");
}

const POSIX_HOOK_TAIL_MARKER = '; [ -n "$N" ] && exec "$N" ';
const POSIX_HOOK_END_SUFFIX = " || printf '{}'";

/**
 * Extracts the Node CLI arguments (e.g. `-e "..."`) from either the repository's bare
 * `node -e "..."` hook command or a previously rewritten POSIX/Windows hook command.
 */
export function extractSessionStartNodeArgs(command: string): string | null {
  if (typeof command !== "string") return null;
  const trimmed = command.trim();
  const bareMatch = /^node\s+([\s\S]+)$/.exec(trimmed);
  if (bareMatch?.[1]) {
    return bareMatch[1];
  }
  const winMatch = /^call\s+"[^"]+"\s+([\s\S]+)$/.exec(trimmed);
  if (winMatch?.[1]) {
    return winMatch[1];
  }
  const markerIdx = trimmed.indexOf(POSIX_HOOK_TAIL_MARKER);
  if (markerIdx !== -1 && trimmed.endsWith(POSIX_HOOK_END_SUFFIX)) {
    const start = markerIdx + POSIX_HOOK_TAIL_MARKER.length;
    const end = trimmed.length - POSIX_HOOK_END_SUFFIX.length;
    if (end > start) {
      return trimmed.slice(start, end);
    }
  }
  return null;
}

/**
 * Renders the `SessionStart` hook shell command for a copied install using `nodeCommand`:
 * - `"node"` emits bare `node <args>`
 * - Windows emits `call "<nodeCommand>" <args>` (avoiding `cmd /c` outer-quote stripping)
 * - POSIX tries the pinned executable first, then common Node paths / `$ANTIGRAVITY_NODE_PATH`, failing open with `{}`
 */
export function renderSessionStartHookCommand(
  nodeArgs: string,
  nodeCommand: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (nodeCommand === "node") {
    return `node ${nodeArgs}`;
  }
  if (CONTROL_CHAR_RE.test(nodeCommand)) {
    throw new Error(`Unsafe control character in Node executable path: ${nodeCommand}`);
  }
  if (platform === "win32") {
    if (nodeCommand.includes('"')) {
      throw new Error(`Unsafe quote character in Windows Node executable path: ${nodeCommand}`);
    }
    return `call "${nodeCommand}" ${nodeArgs}`;
  }
  const quoted = `'${escapePosixSingleQuoted(nodeCommand)}'`;
  return (
    `N=${quoted}; ` +
    `[ -f "$N" ] && [ -x "$N" ] || { ` +
    `N=''; ` +
    `for c in "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node /home/linuxbrew/.linuxbrew/bin/node /opt/local/bin/node /usr/bin/node "\${HOME:+$HOME/.local/bin/node}" "\${HOME:+$HOME/.volta/bin/node}" "\${HOME:+$HOME/.local/share/fnm/aliases/default/bin/node}" "\${HOME:+$HOME/.nvm/current/bin/node}" "\${ANTIGRAVITY_NODE_PATH:-}" "\${HOME:+$HOME/Library/Application Support/Antigravity/bin/agy-node}"; do ` +
    `[ -n "$c" ] && [ -f "$c" ] && [ -x "$c" ] && N="$c" && break; ` +
    `done; :; }; ` +
    `[ -n "$N" ] && exec "$N" ${nodeArgs}${POSIX_HOOK_END_SUFFIX}`
  );
}
