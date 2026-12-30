import { promises as fs } from "node:fs";
import path from "node:path";
import { DEFAULT_IGNORE_DIRS, toPosixPath } from "./fs-utils.js";
import { fuzzyScorePath } from "./fuzzy-match.js";
import { getOrBuildWorkspaceFileIndex } from "./workspace-cache.js";

const DEFAULT_MAX_SUGGESTIONS = 3;
const DEFAULT_SUGGEST_TIMEOUT_MS = 40;
const GENERIC_TOKENS = new Set([
  "index",
  "main",
  "test",
  "tests",
  "spec",
  "types",
  "utils",
  "util",
  "common",
  "helper",
  "helpers",
]);

export interface PathSuggestOptions {
  maxSuggestions?: number;
  timeoutMs?: number;
  allowDirs?: boolean;
}

const CASE_INSENSITIVE_FS =
  process.platform === "win32" || process.platform === "darwin";

function normPathKey(p: string): string {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function relativeNormalized(rootDir: string, candidatePath: string): string {
  if (!CASE_INSENSITIVE_FS) return path.relative(rootDir, candidatePath);
  return path.relative(rootDir.toLowerCase(), candidatePath.toLowerCase());
}

function relativePreservingTargetCase(rootDir: string, candidatePath: string): string {
  if (!CASE_INSENSITIVE_FS) return path.relative(rootDir, candidatePath);
  const relNorm = path.relative(rootDir.toLowerCase(), candidatePath.toLowerCase());
  if (
    relNorm === "" ||
    relNorm === ".." ||
    relNorm.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relNorm)
  ) {
    return relNorm;
  }
  const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  if (candidatePath.toLowerCase().startsWith(rootPrefix.toLowerCase())) {
    return candidatePath.slice(rootPrefix.length);
  }
  return path.relative(rootDir, candidatePath);
}

function isWithinResolvedDir(rootDir: string, candidatePath: string): boolean {
  const rel = relativeNormalized(rootDir, candidatePath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSameOrWithinResolvedDir(rootDir: string, candidatePath: string): boolean {
  const rel = relativeNormalized(rootDir, candidatePath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function stripExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(0, idx) : name;
}

function extOf(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx).toLowerCase() : "";
}

function splitIdentifierTokens(name: string): string[] {
  const stem = stripExt(name);
  const spaced = stem
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return spaced
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2);
}

/**
 * Bounded Damerau-Levenshtein (optimal string alignment) distance.
 * Returns `maxDist + 1` as soon as the row minimum exceeds `maxDist`.
 */
export function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev2 = new Array<number>(n + 1).fill(0);
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let val = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      );
      if (
        i > 1 &&
        j > 1 &&
        ai === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === bj
      ) {
        val = Math.min(val, prev2[j - 2]! + 1);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2;
    prev2 = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

/**
 * Scores similarity between a missing basename and a candidate basename.
 * Returns -1 when below the anti-noise threshold (zero false positives).
 */
function scoreBasenameSimilarity(queryBase: string, candBase: string): number {
  const qLower = queryBase.toLowerCase();
  const cLower = candBase.toLowerCase();
  if (qLower === cLower) return 2000;

  const qStem = stripExt(qLower);
  const cStem = stripExt(cLower);
  const qExt = extOf(qLower);
  const cExt = extOf(cLower);
  if (qStem.length >= 2 && qStem === cStem) {
    // Same stem, different extension (e.g. `.js` vs `.ts`)
    return 1850;
  }

  let best = -1;

  // 1. Typo / transposition / single-char insert-delete on full basename or stem
  const maxLen = Math.max(qLower.length, cLower.length);
  if (maxLen >= 3 && maxLen <= 64) {
    const allowed = Math.min(3, Math.max(1, Math.floor(maxLen * 0.35)));
    const dist = boundedEditDistance(qLower, cLower, allowed);
    if (dist <= allowed && maxLen - dist >= 2) {
      best = Math.max(best, 1750 - dist * 160);
    }
  }
  const maxStemLen = Math.max(qStem.length, cStem.length);
  if (maxStemLen >= 3 && maxStemLen <= 64) {
    const allowedStem = Math.min(3, Math.max(1, Math.floor(maxStemLen * 0.35)));
    const stemDist = boundedEditDistance(qStem, cStem, allowedStem);
    if (stemDist <= allowedStem && maxStemLen - stemDist >= 2) {
      const extBonus = qExt && qExt === cExt ? 60 : 0;
      best = Math.max(best, 1620 - stemDist * 160 + extBonus);
    }
  }

  // 2. Tight subsequence match (abbreviation or omitted segment, e.g. `fuzzy.ts` -> `fuzzy-match.ts`)
  if (qLower.length >= 3) {
    const sub = fuzzyScorePath(queryBase, candBase);
    if (sub >= 980) {
      best = Math.max(best, sub + 200);
    }
    if (qStem.length >= 3) {
      const stemSub = fuzzyScorePath(qStem, cStem);
      if (stemSub >= 1020) {
        const extBonus = qExt && qExt === cExt ? 60 : 0;
        best = Math.max(best, stemSub + 140 + extBonus);
      }
    }
  }

  // 3. Multi-word identifier token overlap (e.g. `VoucherSettlementService.java` -> `VoucherService.java`)
  const qTokens = splitIdentifierTokens(queryBase);
  const cTokens = splitIdentifierTokens(candBase);
  if (qTokens.length >= 1 && cTokens.length >= 1) {
    const cSet = new Set(cTokens);
    const shared = qTokens.filter((t) => cSet.has(t));
    const meaningfulShared = shared.filter((t) => t.length >= 3 && !GENERIC_TOKENS.has(t));
    const unionSize = new Set([...qTokens, ...cTokens]).size;
    const jaccard = unionSize > 0 ? shared.length / unionSize : 0;
    const sameExt = Boolean(qExt && qExt === cExt);
    if (
      meaningfulShared.length >= 2 ||
      (meaningfulShared.length >= 1 &&
        meaningfulShared[0]!.length >= 4 &&
        sameExt &&
        jaccard >= 0.34)
    ) {
      best = Math.max(
        best,
        1050 + meaningfulShared.length * 90 + Math.round(jaccard * 200) + (sameExt ? 50 : 0),
      );
    }
  }

  return best;
}

function scoreFullPathCandidate(
  queryRelPosix: string,
  queryBase: string,
  candRelPosix: string,
): number {
  const slashIdx = candRelPosix.lastIndexOf("/");
  const candBase = slashIdx === -1 ? candRelPosix : candRelPosix.slice(slashIdx + 1);
  const baseScore = scoreBasenameSimilarity(queryBase, candBase);
  const queryDir = queryRelPosix.includes("/")
    ? queryRelPosix.slice(0, queryRelPosix.lastIndexOf("/"))
    : "";
  const candDir = slashIdx === -1 ? "" : candRelPosix.slice(0, slashIdx);

  if (baseScore >= 0) {
    let dirBonus = 0;
    if (queryDir && candDir) {
      if (queryDir.toLowerCase() === candDir.toLowerCase()) {
        dirBonus = 220;
      } else {
        const dirFuzzy = fuzzyScorePath(queryDir, candDir);
        if (dirFuzzy >= 950) dirBonus = 110;
        else if (
          boundedEditDistance(queryDir.toLowerCase(), candDir.toLowerCase(), 2) <= 2
        ) {
          dirBonus = 140;
        }
      }
    }
    return baseScore + dirBonus;
  }

  // Fallback for full-path subsequence when query has explicit directory segments
  if (queryRelPosix.includes("/") && queryRelPosix.length >= 6) {
    const fullFuzzy = fuzzyScorePath(queryRelPosix, candRelPosix);
    if (fullFuzzy >= 1030) return fullFuzzy;
  }
  return -1;
}

function isGitInternalRel(relPosix: string): boolean {
  return relPosix.split("/").some((seg) => seg.toLowerCase() === ".git");
}

async function resolveSafeSymlinkCandidate(
  absEntryPath: string,
  realCwd: string,
  allowDirs: boolean,
): Promise<boolean> {
  try {
    const realEntry = await fs.realpath(absEntryPath);
    if (!isWithinResolvedDir(realCwd, realEntry)) return false;
    const realRelPosix = toPosixPath(path.relative(realCwd, realEntry));
    if (!realRelPosix || isGitInternalRel(realRelPosix)) return false;
    const st = await fs.stat(realEntry);
    if (st.isDirectory()) {
      return allowDirs && !DEFAULT_IGNORE_DIRS.has(path.basename(realEntry));
    }
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Finds the nearest existing ancestor of `startDir` (up to `resolvedCwd`) and
 * returns its realpath, plus whether `startDir` itself existed.
 */
async function resolveNearestAncestorRealpath(
  startDir: string,
  resolvedCwd: string,
): Promise<{ exactExists: boolean; realPath: string } | null> {
  let cur = startDir;
  let exact = true;
  while (isSameOrWithinResolvedDir(resolvedCwd, cur)) {
    try {
      const rp = await fs.realpath(cur);
      const st = await fs.stat(rp);
      if (!st.isDirectory()) return null;
      return { exactExists: exact, realPath: rp };
    } catch (err) {
      if (!isEnoentError(err)) return null;
      exact = false;
      if (path.relative(resolvedCwd, cur) === "") return null;
      const next = path.dirname(cur);
      if (next === cur) return null;
      cur = next;
    }
  }
  return null;
}

/**
 * Suggests up to `maxSuggestions` similar workspace-relative POSIX paths when
 * `absTargetPath` fails with `ENOENT`. Strictly confined to `baseCwd` (never
 * scans or reveals paths outside the workspace).
 */
export async function suggestSimilarPaths(
  absTargetPath: string,
  baseCwd: string,
  options: PathSuggestOptions = {},
): Promise<string[]> {
  const maxSuggestions = options.maxSuggestions ?? DEFAULT_MAX_SUGGESTIONS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SUGGEST_TIMEOUT_MS;
  const allowDirs = options.allowDirs ?? false;

  const resolvedCwd = path.resolve(baseCwd);
  const resolvedTarget = path.resolve(absTargetPath);
  if (!isWithinResolvedDir(resolvedCwd, resolvedTarget)) {
    return [];
  }

  const relPosix = toPosixPath(relativePreservingTargetCase(resolvedCwd, resolvedTarget));
  if (!relPosix || isGitInternalRel(relPosix)) {
    return [];
  }
  const relPosixKey = normPathKey(relPosix);

  const targetBase = path.basename(resolvedTarget);
  if (!targetBase || targetBase === "." || targetBase === "..") {
    return [];
  }
  const includeHidden =
    targetBase.startsWith(".") ||
    relPosix.split("/").some((seg) => seg.startsWith(".") && seg !== ".agents");

  let realCwd: string;
  try {
    realCwd = await fs.realpath(resolvedCwd);
  } catch {
    return [];
  }

  // Verify the nearest existing ancestor does not symlink-escape outside `realCwd`.
  // Abort immediately on boundary escape without falling through to Tier 2.
  const parentDir = path.dirname(resolvedTarget);
  const ancestorInfo = await resolveNearestAncestorRealpath(parentDir, resolvedCwd);
  if (!ancestorInfo || !isSameOrWithinResolvedDir(realCwd, ancestorInfo.realPath)) {
    return [];
  }

  // Tier 1: Fast sibling scan in parent directory (~0.5-1 ms)
  const tier1Candidates: Array<{ path: string; score: number }> = [];
  if (ancestorInfo?.exactExists) {
    try {
      const realParent = ancestorInfo.realPath;
      const entries = await fs.readdir(realParent, { withFileTypes: true });
      const rawParentRel = toPosixPath(relativePreservingTargetCase(resolvedCwd, parentDir));
      const realParentRel = isSameOrWithinResolvedDir(realCwd, realParent)
        ? toPosixPath(relativePreservingTargetCase(realCwd, realParent))
        : rawParentRel;
      // Prefer canonical on-disk directory casing when no in-workspace symlink changed the path.
      const parentRel =
        normPathKey(rawParentRel) === normPathKey(realParentRel)
          ? realParentRel
          : rawParentRel;
      const symlinkChecks: Array<Promise<{ path: string; score: number } | null>> = [];

      for (const ent of entries) {
        if (ent.name.toLowerCase() === ".git") continue;
        if (!includeHidden && ent.name.startsWith(".") && ent.name !== ".agents") continue;
        const relCand = parentRel ? `${parentRel}/${ent.name}` : ent.name;
        if (normPathKey(relCand) === relPosixKey || isGitInternalRel(relCand)) continue;

        if (ent.isSymbolicLink()) {
          const score = scoreBasenameSimilarity(targetBase, ent.name);
          if (score >= 0) {
            const absEnt = path.join(realParent, ent.name);
            symlinkChecks.push(
              resolveSafeSymlinkCandidate(absEnt, realCwd, allowDirs).then((ok) =>
                ok ? { path: relCand, score: score + 220 } : null,
              ),
            );
          }
          continue;
        }
        if (ent.isDirectory()) {
          if (!allowDirs || DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
        } else if (!ent.isFile()) {
          continue;
        }
        const score = scoreBasenameSimilarity(targetBase, ent.name);
        if (score >= 0) {
          tier1Candidates.push({ path: relCand, score: score + 220 });
        }
      }

      if (symlinkChecks.length > 0) {
        const verified = await Promise.all(symlinkChecks);
        for (const item of verified) {
          if (item) tier1Candidates.push(item);
        }
      }
    } catch {
      // Parent dir unreadable; proceed to Tier 2
    }
  }

  if (tier1Candidates.length > 0) {
    tier1Candidates.sort(
      (a, b) => b.score - a.score || a.path.length - b.path.length || compareCodeUnits(a.path, b.path),
    );
    // Strong sibling hit avoids scanning the workspace
    if (tier1Candidates[0]!.score >= 1650) {
      return tier1Candidates.slice(0, maxSuggestions).map((c) => c.path);
    }
  }

  // Tier 2: Bounded workspace file index fallback (cached up to 5s)
  const index = await getOrBuildWorkspaceFileIndex(resolvedCwd, {
    includeHidden,
    maxFiles: 4_000,
    maxDirs: 600,
    timeoutMs,
  });

  const merged = new Map<string, { path: string; score: number }>();
  for (const item of tier1Candidates) {
    const key = normPathKey(item.path);
    const prev = merged.get(key);
    if (!prev || item.score > prev.score) {
      merged.set(key, { path: item.path, score: item.score });
    }
  }

  const seenDirs = allowDirs ? new Set<string>() : null;
  for (const fileRel of index.files) {
    const fileKey = normPathKey(fileRel);
    if (fileKey === relPosixKey || isGitInternalRel(fileRel)) continue;
    const score = scoreFullPathCandidate(relPosix, targetBase, fileRel);
    if (score >= 0) {
      const prev = merged.get(fileKey);
      if (!prev || score > prev.score) {
        merged.set(fileKey, { path: fileRel, score });
      } else if (prev.path !== fileRel && prev.path.toLowerCase() === fileRel.toLowerCase()) {
        // Prefer canonical on-disk casing from Tier 2 walk while keeping the higher score.
        merged.set(fileKey, { path: fileRel, score: prev.score });
      }
    }
    if (seenDirs) {
      let cur = fileRel;
      while (cur.includes("/")) {
        cur = cur.slice(0, cur.lastIndexOf("/"));
        const curKey = normPathKey(cur);
        if (seenDirs.has(curKey)) break;
        seenDirs.add(curKey);
        if (curKey === relPosixKey || isGitInternalRel(cur)) continue;
        const dirScore = scoreFullPathCandidate(relPosix, targetBase, cur);
        if (dirScore >= 0) {
          const prev = merged.get(curKey);
          if (!prev || dirScore > prev.score) {
            merged.set(curKey, { path: cur, score: dirScore });
          } else if (prev.path !== cur && prev.path.toLowerCase() === cur.toLowerCase()) {
            merged.set(curKey, { path: cur, score: prev.score });
          }
        }
      }
    }
  }

  if (merged.size === 0) return [];
  return [...merged.values()]
    .sort((a, b) => b.score - a.score || a.path.length - b.path.length || compareCodeUnits(a.path, b.path))
    .slice(0, maxSuggestions)
    .map((item) => item.path);
}

export function isEnoentError(err: unknown): boolean {
  return (
    Boolean(err) &&
    typeof err === "object" &&
    (err as NodeJS.ErrnoException).code === "ENOENT"
  );
}

export async function formatDidYouMeanSuffix(
  absTargetPath: string,
  baseCwd: string,
  options?: PathSuggestOptions,
): Promise<string> {
  try {
    const suggestions = await suggestSimilarPaths(absTargetPath, baseCwd, options);
    if (suggestions.length === 0) return "";
    return ` (did you mean: ${suggestions.join(", ")}?)`;
  } catch {
    return "";
  }
}
