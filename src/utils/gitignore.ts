import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Precedence tier matching ripgrep's ignore hierarchy:
 * 0 = `.gitignore` and `.git/info/exclude`
 * 1 = `.ignore`
 * 2 = `.rgignore` (highest precedence, overrides nested `.ignore`/`.gitignore`)
 */
export type IgnoreRulePriority = 0 | 1 | 2;

interface CharClassToken {
  kind: "class";
  negated: boolean;
  singles: Set<number>;
  ranges: Array<[number, number]>;
}

type SegmentCharToken =
  | { kind: "star" }
  | { kind: "qmark" }
  | { kind: "lit"; code: number }
  | CharClassToken;

type PatternSegment =
  | { kind: "globstar"; requireOne: boolean }
  | { kind: "seg"; tokens: SegmentCharToken[] };

export interface GitignoreRule {
  /** Directory prefix (POSIX relative to walk root, "" for root). */
  baseDir: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  priority: IgnoreRulePriority;
  /** Compiled linear-time segment pattern (no backtracking RegExp). */
  segments: PatternSegment[];
  /** Original raw pattern for debugging/testing. */
  raw: string;
}

const IGNORE_FILENAMES = [".gitignore", ".ignore", ".rgignore"] as const;
const NON_GIT_IGNORE_FILENAMES = [".ignore", ".rgignore"] as const;

export const MAX_IGNORE_FILE_BYTES = 256 * 1024;
export const MAX_IGNORE_PATTERN_LENGTH = 1024;
export const MAX_IGNORE_RULES_PER_FILE = 4096;
export const DEFAULT_MAX_IGNORE_CACHE_ENTRIES = 4096;

export function ignorePriorityForFilename(fileName: string): IgnoreRulePriority {
  if (fileName === ".rgignore") return 2;
  if (fileName === ".ignore") return 1;
  return 0;
}

function stripUnescapedTrailingSpaces(line: string): string {
  let end = line.length;
  // gitignore(5): strip trailing ASCII spaces only (never tabs `\t`) unless escaped.
  while (end > 0 && line[end - 1] === " ") {
    let bs = 0;
    for (let k = end - 2; k >= 0 && line[k] === "\\"; k--) bs++;
    if (bs % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

function stripUnescapedTrailingSlashes(pat: string): { pat: string; dirOnly: boolean } {
  let end = pat.length;
  let dirOnly = false;
  while (end > 0 && pat[end - 1] === "/") {
    let bs = 0;
    for (let k = end - 2; k >= 0 && pat[k] === "\\"; k--) bs++;
    if (bs % 2 === 1) break;
    dirOnly = true;
    end--;
  }
  return { pat: pat.slice(0, end), dirOnly };
}

/**
 * Split a gitignore pattern into slash-separated raw segments while keeping
 * `[...]` character classes intact and respecting backslash escapes.
 */
function splitPatternSegments(pat: string): string[] {
  const segs: string[] = [];
  let start = 0;
  let i = 0;
  while (i < pat.length) {
    const ch = pat[i]!;
    if (ch === "\\" && i + 1 < pat.length) {
      i += 2;
      continue;
    }
    if (ch === "[") {
      const close = findClosingBracket(pat, i);
      if (close !== -1) {
        i = close + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "/") {
      segs.push(pat.slice(start, i));
      start = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  segs.push(pat.slice(start));
  return segs;
}

/**
 * Find the closing `]` of a gitignore `[...]` character class, handling leading
 * `!`/`^`, leading literal `]`, and backslash-escaped characters like `\]`.
 */
function findClosingBracket(str: string, openIdx: number): number {
  let i = openIdx + 1;
  if (i < str.length && (str[i] === "!" || str[i] === "^")) i++;
  if (i < str.length && str[i] === "]") i++;
  while (i < str.length) {
    const ch = str[i]!;
    if (ch === "\\" && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (ch === "]") return i;
    i++;
  }
  return -1;
}

function parseCharClass(seg: string, openIdx: number, closeIdx: number): CharClassToken {
  let i = openIdx + 1;
  let negated = false;
  if (i < closeIdx && (seg[i] === "!" || seg[i] === "^")) {
    negated = true;
    i++;
  }
  const singles = new Set<number>();
  const ranges: Array<[number, number]> = [];

  const readUnit = (): { code: number; escaped: boolean } => {
    if (seg[i] === "\\" && i + 1 < closeIdx) {
      const code = seg.charCodeAt(i + 1);
      i += 2;
      return { code, escaped: true };
    }
    const code = seg.charCodeAt(i);
    i += 1;
    return { code, escaped: false };
  };

  while (i < closeIdx) {
    const first = readUnit();
    // Range `a-z` only when followed by an unescaped `-` and another unit before `]`
    if (i + 1 < closeIdx && seg[i] === "-") {
      i += 1; // consume `-`
      const second = readUnit();
      const lo = Math.min(first.code, second.code);
      const hi = Math.max(first.code, second.code);
      ranges.push([lo, hi]);
    } else {
      singles.add(first.code);
    }
  }

  return { kind: "class", negated, singles, ranges };
}

function tokenizeSegment(seg: string): SegmentCharToken[] {
  const tokens: SegmentCharToken[] = [];
  let i = 0;
  while (i < seg.length) {
    const ch = seg[i]!;
    if (ch === "\\" && i + 1 < seg.length) {
      tokens.push({ kind: "lit", code: seg.charCodeAt(i + 1) });
      i += 2;
      continue;
    }
    if (ch === "*") {
      // Collapse consecutive `*` (including `**` inside a segment such as `foo**` or `a**b`)
      // into a single intra-segment wildcard so it never crosses `/` and never backtracks.
      if (tokens.length === 0 || tokens[tokens.length - 1]!.kind !== "star") {
        tokens.push({ kind: "star" });
      }
      i += 1;
      continue;
    }
    if (ch === "?") {
      tokens.push({ kind: "qmark" });
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = findClosingBracket(seg, i);
      if (close !== -1) {
        tokens.push(parseCharClass(seg, i, close));
        i = close + 1;
        continue;
      }
      tokens.push({ kind: "lit", code: 91 /* '[' */ });
      i += 1;
      continue;
    }
    tokens.push({ kind: "lit", code: seg.charCodeAt(i) });
    i += 1;
  }
  return tokens;
}

function matchSingleCharToken(tok: SegmentCharToken, code: number): boolean {
  if (tok.kind === "lit") return tok.code === code;
  if (tok.kind === "qmark") return code !== 47;
  if (tok.kind === "class") {
    // Character classes in gitignore(5) never match `/`.
    if (code === 47) return false;
    let hit = tok.singles.has(code);
    if (!hit) {
      for (let r = 0; r < tok.ranges.length; r++) {
        const range = tok.ranges[r]!;
        if (code >= range[0] && code <= range[1]) {
          hit = true;
          break;
        }
      }
    }
    return tok.negated ? !hit : hit;
  }
  return false;
}

/**
 * Iterative two-pointer wildmatch on a single path segment.
 * Guaranteed O(P * T) worst-case time (zero recursion, zero catastrophic backtracking).
 */
function matchSegment(tokens: readonly SegmentCharToken[], str: string): boolean {
  let ti = 0;
  let si = 0;
  let starTi = -1;
  let starSi = -1;

  while (si < str.length) {
    const tok = ti < tokens.length ? tokens[ti] : undefined;
    if (tok && tok.kind === "star") {
      starTi = ti++;
      starSi = si;
    } else if (tok && matchSingleCharToken(tok, str.charCodeAt(si))) {
      ti++;
      si++;
    } else if (starTi !== -1) {
      ti = starTi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }

  while (ti < tokens.length && tokens[ti]!.kind === "star") {
    ti++;
  }
  return ti === tokens.length;
}

/**
 * Iterative two-pointer globstar matcher across slash-separated path segments.
 * Guaranteed O(P * S) segment comparisons (zero catastrophic backtracking).
 */
function matchSegments(
  patSegs: readonly PatternSegment[],
  pathSegs: readonly string[],
): boolean {
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = -1;

  while (si < pathSegs.length) {
    const pseg = pi < patSegs.length ? patSegs[pi] : undefined;
    if (pseg && pseg.kind === "globstar") {
      if (pseg.requireOne) {
        // Trailing `/**`: matches iff at least one remaining path segment exists (`si < pathSegs.length`).
        return true;
      }
      starPi = pi++;
      starSi = si;
    } else if (pseg && matchSegment(pseg.tokens, pathSegs[si]!)) {
      pi++;
      si++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }

  while (pi < patSegs.length) {
    const tail = patSegs[pi]!;
    if (tail.kind !== "globstar" || tail.requireOne) break;
    pi++;
  }
  return pi === patSegs.length;
}

function compilePatternSegments(
  pat: string,
  anchored: boolean,
): PatternSegment[] | null {
  const rawSegs = splitPatternSegments(pat).filter((s, _idx, arr) => {
    // Drop redundant empty segments from consecutive slashes (e.g. `a//b`),
    // preserving single-segment empty rejection below.
    return s.length > 0 || arr.length === 1;
  });
  if (rawSegs.length === 0 || (rawSegs.length === 1 && rawSegs[0] === "")) {
    return null;
  }

  const compiled: PatternSegment[] = [];
  if (!anchored && rawSegs.length > 1) {
    compiled.push({ kind: "globstar", requireOne: false });
  }

  for (let i = 0; i < rawSegs.length; i++) {
    const seg = rawSegs[i]!;
    if (seg === "**") {
      const isTrailing = i === rawSegs.length - 1 && rawSegs.length > 1;
      const prev = compiled[compiled.length - 1];
      if (prev && prev.kind === "globstar") {
        // Collapse consecutive `**/` segments into one; preserve `requireOne` if trailing.
        if (isTrailing) prev.requireOne = true;
      } else {
        compiled.push({ kind: "globstar", requireOne: isTrailing });
      }
    } else {
      compiled.push({ kind: "seg", tokens: tokenizeSegment(seg) });
    }
  }

  return compiled.length > 0 ? compiled : null;
}

/**
 * Parse `.gitignore` / `.ignore` / `.rgignore` contents into linear-time matcher rules.
 * `baseDir` is the POSIX path of the directory containing the ignore file,
 * relative to the walk root (`""` for the walk root itself, or an ancestor prefix
 * when loaded above `searchRoot`).
 */
export function parseGitignoreRules(
  content: string,
  baseDir: string,
  priority: IgnoreRulePriority = 0,
): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  const normBase = baseDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  // Strip UTF-8 BOM at the start of Windows-edited ignore files.
  const stripped = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines = stripped.split(/\r?\n/);

  for (const rawLine of lines) {
    if (rules.length >= MAX_IGNORE_RULES_PER_FILE) break;
    const trimmed = stripUnescapedTrailingSpaces(rawLine);
    if (!trimmed) continue;
    if (trimmed.length > MAX_IGNORE_PATTERN_LENGTH) continue;
    if (trimmed.startsWith("#")) continue;

    let pat = trimmed;
    let negated = false;
    if (pat.startsWith("!")) {
      negated = true;
      pat = pat.slice(1);
    }
    if (!pat) continue;

    const trailing = stripUnescapedTrailingSlashes(pat);
    const dirOnly = trailing.dirOnly;
    pat = trailing.pat;
    if (!pat) continue;

    let anchored = false;
    if (pat.startsWith("/")) {
      anchored = true;
      pat = pat.slice(1);
      if (!pat) continue;
    } else {
      // Gitignore semantics: any unescaped slash (after stripping trailing slashes) anchors to baseDir.
      const segs = splitPatternSegments(pat);
      if (segs.length > 1) {
        anchored = true;
      }
    }

    // Handle one or more leading `**/` — unanchored match below baseDir.
    while (pat.startsWith("**/")) {
      anchored = false;
      pat = pat.slice(3);
    }
    if (!pat) continue;

    const segments = compilePatternSegments(pat, anchored);
    if (!segments) continue;

    rules.push({
      baseDir: normBase,
      negated,
      dirOnly,
      anchored,
      priority,
      segments,
      raw: trimmed,
    });
  }

  return rules;
}

function testRule(rule: GitignoreRule, targetPath: string, isDir: boolean): boolean {
  if (rule.dirOnly && !isDir) return false;
  let rel = targetPath;
  if (rule.baseDir) {
    const prefix = `${rule.baseDir}/`;
    if (!rel.startsWith(prefix)) return false;
    rel = rel.slice(prefix.length);
  }
  if (!rel) return false;

  // Fast path: unanchored single-segment rule (e.g. `*.tmp`, `node_modules`) matches basename only.
  if (!rule.anchored && rule.segments.length === 1) {
    const only = rule.segments[0]!;
    if (only.kind === "globstar") return true;
    const lastSlash = rel.lastIndexOf("/");
    const base = lastSlash === -1 ? rel : rel.slice(lastSlash + 1);
    return matchSegment(only.tokens, base);
  }

  return matchSegments(rule.segments, rel.split("/"));
}

/**
 * Evaluate gitignore rules against `relPosix` (relative to `rootPrefix` when ancestor rules exist).
 * Enforces ripgrep precedence across directories: `.rgignore` (2) > `.ignore` (1) > `.gitignore` (0).
 * Within the same priority tier, later (deeper / later-line) rules win.
 */
export function isGitignored(
  relPosix: string,
  isDir: boolean,
  rules: readonly GitignoreRule[],
  rootPrefix = "",
): boolean {
  if (rules.length === 0) return false;
  const fullRel = rootPrefix ? `${rootPrefix}/${relPosix}` : relPosix;
  let ignored = false;
  let matchedPriority = -1;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!;
    if (rule.priority < matchedPriority) continue;
    if (testRule(rule, fullRel, isDir)) {
      matchedPriority = rule.priority;
      ignored = !rule.negated;
    }
  }
  return ignored;
}

export interface IgnoreIoOptions {
  /** Optional shared per-call parsed ignore-file cache. */
  ignoreCache?: Map<string, Promise<GitignoreRule[]>>;
  /** Optional cap on `ignoreCache` size (default 4096). */
  maxIgnoreCacheEntries?: number;
  /** Optional absolute epoch ms deadline; skip remaining I/O once exceeded. */
  deadline?: number | null;
  /** Optional concurrency gate (e.g. walkFiles semaphore) wrapping filesystem reads. */
  runBoundedIo?: <T>(fn: () => Promise<T>) => Promise<T | null>;
}

type IgnoreReadResult =
  | { status: "ok"; text: string }
  | { status: "missing" }
  | { status: "aborted" };

/**
 * Tracks in-flight cache promises that aborted due to a caller's deadline/truncation
 * so neither subsequent nor concurrently-awaiting sibling queries ever inherit `[]`.
 */
const abortedIgnorePromises = new WeakSet<Promise<GitignoreRule[]>>();

function isDeadlineExpired(deadline?: number | null): boolean {
  return deadline !== undefined && deadline !== null && Date.now() >= deadline;
}

async function runIo<T>(
  fn: () => Promise<T>,
  ioOpts?: IgnoreIoOptions,
): Promise<T | null> {
  if (isDeadlineExpired(ioOpts?.deadline)) return null;
  if (ioOpts?.runBoundedIo) {
    return ioOpts.runBoundedIo(fn);
  }
  return fn();
}

async function readIgnoreFileSafe(
  filePath: string,
  ioOpts?: IgnoreIoOptions,
): Promise<IgnoreReadResult> {
  const res = await runIo(async (): Promise<IgnoreReadResult> => {
    try {
      const st = await fs.stat(filePath);
      if (!st.isFile() || st.size > MAX_IGNORE_FILE_BYTES) {
        return { status: "missing" };
      }
      return { status: "ok", text: await fs.readFile(filePath, "utf8") };
    } catch {
      return { status: "missing" };
    }
  }, ioOpts);
  return res ?? { status: "aborted" };
}

/**
 * Resolve `.git/info/exclude` path(s) for standard `.git/` directories,
 * linked git worktrees (`.git` file -> `gitdir` -> `commondir`), and submodules.
 */
async function resolveGitExcludePaths(
  gitRoot: string,
  ioOpts?: IgnoreIoOptions,
): Promise<string[]> {
  const res = await runIo(async () => {
    const dotGit = path.join(gitRoot, ".git");
    try {
      const st = await fs.stat(dotGit);
      if (st.isDirectory()) {
        return [path.join(dotGit, "info", "exclude")];
      }
      if (!st.isFile() || st.size > 8192) return [];
      const ptr = await fs.readFile(dotGit, "utf8");
      const m = /^gitdir:\s*(.+)$/im.exec(ptr.trim());
      if (!m?.[1]) return [];
      const gitDir = path.resolve(gitRoot, m[1].trim());
      const out: string[] = [];
      // Linked git worktrees point to the shared repo via `<gitdir>/commondir`.
      try {
        const commonFile = path.join(gitDir, "commondir");
        const cst = await fs.stat(commonFile);
        if (cst.isFile() && cst.size <= 8192) {
          const commonRel = (await fs.readFile(commonFile, "utf8")).trim();
          if (commonRel) {
            const commonDir = path.resolve(gitDir, commonRel);
            out.push(path.join(commonDir, "info", "exclude"));
          }
        }
      } catch {
        // Submodule or standalone gitdir without `commondir`.
      }
      const localExclude = path.join(gitDir, "info", "exclude");
      if (!out.includes(localExclude)) {
        out.push(localExclude);
      }
      return out;
    } catch {
      return [];
    }
  }, ioOpts);
  return res ?? [];
}

/**
 * Locate the enclosing git repository root (directory containing `.git`) walking upward
 * from `startDir` using only `fs.stat` (zero `fs.readdir` calls).
 */
export async function findGitRoot(
  startDir: string,
  ioOpts?: IgnoreIoOptions,
): Promise<string | null> {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 64; depth++) {
    if (isDeadlineExpired(ioOpts?.deadline)) return null;
    const found = await runIo(async () => {
      try {
        await fs.stat(path.join(cur, ".git"));
        return true;
      } catch {
        return false;
      }
    }, ioOpts);
    if (found) return cur;
    if (found === null) return null;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

export interface AncestorIgnoreContext {
  inGitRepo: boolean;
  /** POSIX path of searchRoot relative to ancestor root ("" if equal or none). */
  rootPrefix: string;
  /** Rules from `.git/info/exclude` and ancestor ignore files strictly above searchRoot. */
  rules: GitignoreRule[];
}

/**
 * Load ignore rules strictly above `searchRoot` up to the enclosing git repo root
 * (or up to `boundaryRoot` for `.ignore`/`.rgignore` when outside a git repo).
 * Rules inside `searchRoot` itself are loaded lazily during `walkFiles` traversal using
 * already-read directory entries (zero extra `fs.readdir` syscalls).
 */
export async function loadAncestorIgnoreContext(
  searchRoot: string,
  ignoreCacheOrOpts?: Map<string, Promise<GitignoreRule[]>> | IgnoreIoOptions,
  boundaryRoot?: string,
): Promise<AncestorIgnoreContext> {
  const ioOpts: IgnoreIoOptions =
    ignoreCacheOrOpts instanceof Map
      ? { ignoreCache: ignoreCacheOrOpts }
      : (ignoreCacheOrOpts ?? {});
  const resolved = path.resolve(searchRoot);
  const gitRoot = await findGitRoot(resolved, ioOpts);

  if (gitRoot) {
    const excludePaths = await resolveGitExcludePaths(gitRoot, ioOpts);
    const rules: GitignoreRule[] = [];
    for (const excludePath of excludePaths) {
      if (isDeadlineExpired(ioOpts.deadline)) break;
      rules.push(...(await loadSingleIgnoreFile(excludePath, "", 0, ioOpts)));
    }
    if (gitRoot === resolved) {
      return { rootPrefix: "", rules, inGitRepo: true };
    }
    const relToRoot = path.relative(gitRoot, resolved).split(path.sep).join("/");
    if (!relToRoot || relToRoot === "." || relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
      return { rootPrefix: "", rules, inGitRepo: true };
    }

    const segments = relToRoot.split("/");
    let curDir = gitRoot;
    let curRel = "";
    for (let i = 0; i < segments.length; i++) {
      if (isDeadlineExpired(ioOpts.deadline)) break;
      for (const fileName of IGNORE_FILENAMES) {
        if (isDeadlineExpired(ioOpts.deadline)) break;
        const loaded = await loadSingleIgnoreFile(
          path.join(curDir, fileName),
          curRel,
          ignorePriorityForFilename(fileName),
          ioOpts,
        );
        rules.push(...loaded);
      }
      curDir = path.join(curDir, segments[i]!);
      curRel = curRel ? `${curRel}/${segments[i]!}` : segments[i]!;
    }

    return { rootPrefix: relToRoot, rules, inGitRepo: true };
  }

  // Non-git fallback: when `path: "subdir"` is scoped inside `cwd` (`boundaryRoot`),
  // still honor `.ignore` and `.rgignore` from `boundaryRoot` down to parent of `searchRoot`.
  if (boundaryRoot) {
    const resolvedBoundary = path.resolve(boundaryRoot);
    const relToBoundary = path.relative(resolvedBoundary, resolved).split(path.sep).join("/");
    if (
      relToBoundary &&
      relToBoundary !== "." &&
      !relToBoundary.startsWith("..") &&
      !path.isAbsolute(relToBoundary)
    ) {
      const rules: GitignoreRule[] = [];
      const segments = relToBoundary.split("/");
      let curDir = resolvedBoundary;
      let curRel = "";
      for (let i = 0; i < segments.length; i++) {
        if (isDeadlineExpired(ioOpts.deadline)) break;
        for (const fileName of NON_GIT_IGNORE_FILENAMES) {
          if (isDeadlineExpired(ioOpts.deadline)) break;
          const loaded = await loadSingleIgnoreFile(
            path.join(curDir, fileName),
            curRel,
            ignorePriorityForFilename(fileName),
            ioOpts,
          );
          rules.push(...loaded);
        }
        curDir = path.join(curDir, segments[i]!);
        curRel = curRel ? `${curRel}/${segments[i]!}` : segments[i]!;
      }
      return { rootPrefix: relToBoundary, rules, inGitRepo: false };
    }
  }

  return { rootPrefix: "", rules: [], inGitRepo: false };
}

export async function loadSingleIgnoreFile(
  filePath: string,
  baseDir: string,
  priorityOrCache?: IgnoreRulePriority | Map<string, Promise<GitignoreRule[]>>,
  ioOptsArg?: IgnoreIoOptions,
): Promise<GitignoreRule[]> {
  let priority: IgnoreRulePriority = 0;
  let ioOpts: IgnoreIoOptions = ioOptsArg ?? {};
  if (priorityOrCache instanceof Map) {
    ioOpts = { ...ioOpts, ignoreCache: priorityOrCache };
  } else if (typeof priorityOrCache === "number") {
    priority = priorityOrCache;
  }

  const ignoreCache = ioOpts.ignoreCache;
  const maxEntries = ioOpts.maxIgnoreCacheEntries ?? DEFAULT_MAX_IGNORE_CACHE_ENTRIES;
  const cacheKey = `${filePath}\0${baseDir}\0${priority}`;

  while (true) {
    const cached = ignoreCache?.get(cacheKey);
    if (!cached) break;
    const cachedRules = await cached;
    if (!abortedIgnorePromises.has(cached)) {
      return cachedRules;
    }
    // Cached load was aborted by another query's truncation/deadline; ensure evicted
    // and retry under this caller's own budget if still active.
    if (ignoreCache?.get(cacheKey) === cached) {
      ignoreCache.delete(cacheKey);
    }
    if (isDeadlineExpired(ioOpts.deadline)) return [];
  }

  if (isDeadlineExpired(ioOpts.deadline)) return [];

  let p!: Promise<GitignoreRule[]>;
  p = readIgnoreFileSafe(filePath, ioOpts).then((res) => {
    if (res.status === "aborted") {
      abortedIgnorePromises.add(p);
      if (ignoreCache?.get(cacheKey) === p) {
        ignoreCache.delete(cacheKey);
      }
      return [];
    }
    return res.status === "ok" ? parseGitignoreRules(res.text, baseDir, priority) : [];
  });
  if (ignoreCache && ignoreCache.size < maxEntries) {
    ignoreCache.set(cacheKey, p);
  }
  return p;
}

/**
 * Load `.gitignore`, `.ignore`, `.rgignore` files present in `dir` based on already-read
 * entry names (zero extra `fs.readdir` syscalls).
 */
export async function loadDirIgnoreRules(
  dir: string,
  baseDir: string,
  presentNames: ReadonlySet<string>,
  ignoreCacheOrOpts?: Map<string, Promise<GitignoreRule[]>> | IgnoreIoOptions,
): Promise<GitignoreRule[]> {
  const ioOpts: IgnoreIoOptions =
    ignoreCacheOrOpts instanceof Map
      ? { ignoreCache: ignoreCacheOrOpts }
      : (ignoreCacheOrOpts ?? {});
  const found: (typeof IGNORE_FILENAMES)[number][] = [];
  for (const name of IGNORE_FILENAMES) {
    if (presentNames.has(name)) found.push(name);
  }
  if (found.length === 0 || isDeadlineExpired(ioOpts.deadline)) return [];
  const chunks = await Promise.all(
    found.map((name) =>
      loadSingleIgnoreFile(
        path.join(dir, name),
        baseDir,
        ignorePriorityForFilename(name),
        ioOpts,
      ),
    ),
  );
  return chunks.flat();
}
