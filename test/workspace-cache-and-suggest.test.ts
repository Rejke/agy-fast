import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runApplyEdits } from "../src/tools/apply-edits.js";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { runQuickOutline, runReadSlices } from "../src/tools/read-slices.js";
import {
  boundedEditDistance,
  formatDidYouMeanSuffix,
  suggestSimilarPaths,
} from "../src/utils/path-suggest.js";
import { buildEnclosingSection } from "../src/utils/smart-search.js";
import { extractSymbols } from "../src/tools/outliners/index.js";
import { buildWorkspaceSnapshot } from "../src/utils/snapshot.js";
import {
  clearWorkspaceCaches,
  getCachedOutline,
  getCachedWorkspaceFileIndex,
  getOrBuildWorkspaceFileIndex,
  getWorkspaceCacheStats,
  getWorkspaceFileIndexGeneration,
  invalidateCachedOutline,
  invalidateWorkspaceFileIndexForPath,
  OUTLINE_CACHE_MAX_ENTRIES,
  setCachedOutline,
  storeWorkspaceFileIndex,
} from "../src/utils/workspace-cache.js";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-cache-suggest-"));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("workspace-cache", () => {
  it("caches outlines across calls and refreshes on external write or apply_edits", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      const file = path.join(dir, "sample.ts");
      await fs.writeFile(file, "export function alpha() {\n  return 1;\n}\n", "utf8");

      const first = await runQuickOutline({ cwd: dir, paths: ["sample.ts"] });
      assert.equal(first.isError, false);
      assert.match(first.text, /\[function\] alpha/);
      assert.equal(getWorkspaceCacheStats().outlines, 1);

      // Second call hits warm outline cache with identical output
      const second = await runQuickOutline({ cwd: dir, paths: ["sample.ts"] });
      assert.equal(second.text, first.text);

      // External atomic replace (same or different size) invalidates via stat fingerprint
      const tmpReplace = path.join(dir, "sample.ts.next");
      await fs.writeFile(
        tmpReplace,
        "export function beta() {\n  return 2;\n}\n",
        "utf8",
      );
      await fs.rename(tmpReplace, file);

      const afterExternal = await runQuickOutline({ cwd: dir, paths: ["sample.ts"] });
      assert.match(afterExternal.text, /\[function\] beta/);
      assert.doesNotMatch(afterExternal.text, /\[function\] alpha/);

      // apply_edits invalidates cached outline and workspace index on create
      await getOrBuildWorkspaceFileIndex(dir);
      assert.ok(getCachedWorkspaceFileIndex(dir) !== null);

      const editRes = await runApplyEdits({
        cwd: dir,
        edits: [
          {
            path: "sample.ts",
            hunks: [{ target: "export function beta()", replacement: "export function gamma()" }],
          },
          {
            path: "brand-new.ts",
            create: "export const created = true;\n",
          },
        ],
      });
      assert.equal(editRes.isError, false);
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      const afterEdit = await runQuickOutline({ cwd: dir, paths: ["sample.ts"] });
      assert.match(afterEdit.text, /\[function\] gamma/);
      assert.doesNotMatch(afterEdit.text, /\[function\] beta/);
    });
  });

  it("enforces bounded LRU size on outline cache and ignores timed-out file indexes", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      const dummyFile = path.join(dir, "dummy.ts");
      await fs.writeFile(dummyFile, "export const x = 1;\n", "utf8");
      const st = await fs.stat(dummyFile);

      for (let i = 0; i < OUTLINE_CACHE_MAX_ENTRIES + 12; i++) {
        setCachedOutline(path.join(dir, `f-${i}.ts`), st, {
          lineCount: 1,
          encoding: "utf-8",
          symbols: [],
        });
      }
      assert.equal(getWorkspaceCacheStats().outlines, OUTLINE_CACHE_MAX_ENTRIES);
      // Oldest key evicted, newest key retained
      assert.equal(getCachedOutline(path.join(dir, "f-0.ts"), st), null);
      assert.notEqual(
        getCachedOutline(path.join(dir, `f-${OUTLINE_CACHE_MAX_ENTRIES + 11}.ts`), st),
        null,
      );

      // Timed-out, dirsTruncated, or maxFiles-truncated scans must not pollute file index cache
      storeWorkspaceFileIndex({
        rootDir: dir,
        includeHidden: false,
        files: ["dummy.ts"],
        truncated: true,
        timedOut: true,
        dirsTruncated: false,
        createdAtMs: Date.now(),
      });
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      storeWorkspaceFileIndex({
        rootDir: dir,
        includeHidden: false,
        files: ["dummy.ts"],
        truncated: true,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now(),
      });
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      // Tight maxFiles scan truncates without poisoning subsequent full-budget scan
      for (let i = 0; i < 12; i++) {
        await fs.writeFile(path.join(dir, `item-${String(i).padStart(2, "0")}.ts`), `export const n = ${i};\n`);
      }
      const tight = await getOrBuildWorkspaceFileIndex(dir, { maxFiles: 5 });
      assert.equal(tight.truncated, true);
      assert.equal(tight.files.length, 5);
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      const full = await getOrBuildWorkspaceFileIndex(dir, { maxFiles: 50 });
      assert.equal(full.truncated, false);
      assert.equal(full.files.length, 13);
      assert.notEqual(getCachedWorkspaceFileIndex(dir), null);

      // Generation guard prevents stale in-flight scan write-back after invalidation/clear
      const staleGen = getWorkspaceFileIndexGeneration();
      invalidateWorkspaceFileIndexForPath(path.join(dir, "brand-new.ts"));
      assert.equal(getCachedWorkspaceFileIndex(dir), null);
      storeWorkspaceFileIndex(
        {
          rootDir: dir,
          includeHidden: false,
          files: ["dummy.ts"],
          truncated: false,
          timedOut: false,
          dirsTruncated: false,
          createdAtMs: Date.now(),
        },
        staleGen,
      );
      assert.equal(getCachedWorkspaceFileIndex(dir), null);

      // Case-insensitive invalidation on darwin / win32
      if (process.platform === "darwin" || process.platform === "win32") {
        setCachedOutline(dummyFile, st, { lineCount: 1, encoding: "utf-8", symbols: [] });
        const upperFile = path.join(dir, "DUMMY.TS");
        invalidateCachedOutline(upperFile);
        assert.equal(getCachedOutline(dummyFile, st), null);

        await getOrBuildWorkspaceFileIndex(dir, { maxFiles: 50 });
        assert.notEqual(getCachedWorkspaceFileIndex(dir), null);
        invalidateWorkspaceFileIndexForPath(path.join(dir.toUpperCase(), "new.ts"));
        assert.equal(getCachedWorkspaceFileIndex(dir), null);
      }

      // TTL expiry returns null
      storeWorkspaceFileIndex({
        rootDir: dir,
        includeHidden: false,
        files: ["dummy.ts"],
        truncated: false,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now() - 10_000,
      });
      assert.equal(getCachedWorkspaceFileIndex(dir, false, Date.now(), 5_000), null);
    });
  });

  it("bypasses stale outlines on same-size and different-size replacements during a read", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "worker.ts");
      const source = (name: string) => `export function ${name}() {\n  return 123;\n}\n`;
      for (const name of ["newName", "newLongerName"]) {
        for (const mode of ["enclosing", "symbols"]) {
          clearWorkspaceCaches();
          await fs.writeFile(file, source("oldName"));
          await fs.writeFile(file + ".next", source(name));
          await runQuickOutline({ cwd: dir, paths: ["worker.ts"] });
          const original = fs.readFile;
          fs.readFile = (async (...args: Parameters<typeof original>) => {
            if (args[0] === file) await fs.rename(file + ".next", file);
            return original(...args);
          }) as typeof fs.readFile;
          try {
            const result = mode === "symbols"
              ? await runReadSlices({ cwd: dir, symbols: ["worker.ts::" + name] })
              : await buildEnclosingSection({
                  baseCwd: dir, header: "search", scanTruncated: false, useOutlineCache: true,
                  files: [{ file: "worker.ts", lines: [{ lineNumber: 2, text: "  return 123;", isMatch: true }] }],
                  extractSymbols,
                });
            assert.ok(result.text.includes("function " + name), result.text);
            assert.doesNotMatch(result.text, /oldName|NOT FOUND/);
          } finally {
            fs.readFile = original;
          }
          assert.equal(getCachedOutline(file, await fs.stat(file)), null);
        }
      }
    });
  });

  it("renders GB18030 enclosing text identically with cold and warm outlines", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      const file = path.join(dir, "legacy.md");
      const chinese = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
      await fs.writeFile(file, Buffer.concat([Buffer.from("# "), chinese, Buffer.from("\n"), chinese, Buffer.from(" KEY_WORD\n")]));
      const search = () => runBatchSearch(
        { cwd: dir, queries: [{ type: "text", pattern: "KEY_WORD", enclosing: true }] },
        { forceNodeFallback: true },
      );
      const cold = await search();
      assert.match(cold.text, /中文 KEY_WORD/);
      assert.doesNotMatch(cold.text, /\uFFFD/);
      clearWorkspaceCaches();
      await runQuickOutline({ cwd: dir, paths: ["legacy.md"] });
      assert.equal((await search()).text, cold.text);
    });
  });

  it("reuses and populates outline cache in batch_search enclosing mode", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      const file = path.join(dir, "worker.ts");
      await fs.writeFile(
        file,
        "export function computeDelta(a: number, b: number) {\n  const needle = a - b;\n  return needle * 2;\n}\n",
        "utf8",
      );

      assert.equal(getWorkspaceCacheStats().outlines, 0);
      const searchRes = await runBatchSearch({
        cwd: dir,
        queries: [{ type: "text", pattern: "const needle", enclosing: true }],
      });
      assert.equal(searchRes.isError, false);
      assert.match(searchRes.text, /\[function computeDelta L1-L4\]/);
      assert.equal(getWorkspaceCacheStats().outlines, 1);

      let extractCalls = 0;
      const cachedRes = await buildEnclosingSection({
        header: "## Query 1 [text] const needle",
        baseCwd: dir,
        files: [{ file: "worker.ts", lines: [{ lineNumber: 2, text: "  const needle = a - b;", isMatch: true }] }],
        extractSymbols: (fp, content) => {
          extractCalls += 1;
          return extractSymbols(fp, content);
        },
        scanTruncated: false,
        useOutlineCache: true,
      });
      assert.equal(extractCalls, 0);
      assert.match(cachedRes.text, /\[function computeDelta L1-L4\]/);
    });
  });
});

describe("path-suggest", () => {
  it("handles typos, transpositions, extension swaps, wrong parent dirs, and token overlap", async () => {
    clearWorkspaceCaches();
    assert.equal(boundedEditDistance("snapshot.ts", "snapshott.ts", 3), 1);
    assert.equal(boundedEditDistance("snapshot.ts", "snaphsot.ts", 3), 1);

    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "src/utils"), { recursive: true });
      await fs.mkdir(path.join(dir, "src/tools"), { recursive: true });
      await fs.mkdir(path.join(dir, "src/java"), { recursive: true });
      await fs.writeFile(path.join(dir, "src/utils/snapshot.ts"), "export const s = 1;\n");
      await fs.writeFile(path.join(dir, "src/utils/fuzzy-match.ts"), "export const f = 1;\n");
      await fs.writeFile(path.join(dir, "src/tools/apply-edits.ts"), "export const a = 1;\n");
      await fs.writeFile(path.join(dir, "src/java/VoucherService.java"), "class VoucherService {}\n");

      // Typo in same directory (Tier 1)
      const typo = await suggestSimilarPaths(path.join(dir, "src/utils/snapshott.ts"), dir);
      assert.equal(typo[0], "src/utils/snapshot.ts");

      // Adjacent transposition (Tier 1)
      const trans = await suggestSimilarPaths(path.join(dir, "src/utils/snaphsot.ts"), dir);
      assert.equal(trans[0], "src/utils/snapshot.ts");

      // Extension swap .js -> .ts (Tier 1)
      const extSwap = await suggestSimilarPaths(path.join(dir, "src/utils/snapshot.js"), dir);
      assert.equal(extSwap[0], "src/utils/snapshot.ts");

      // Abbreviation subsequence (Tier 1)
      const abbr = await suggestSimilarPaths(path.join(dir, "src/utils/fuzzy.ts"), dir);
      assert.equal(abbr[0], "src/utils/fuzzy-match.ts");

      // Wrong parent directory (Tier 2 workspace index fallback)
      const wrongDir = await suggestSimilarPaths(path.join(dir, "src/tool/apply-edits.ts"), dir);
      assert.equal(wrongDir[0], "src/tools/apply-edits.ts");

      // Directory suggestion when allowDirs: true
      const dirTypo = await suggestSimilarPaths(path.join(dir, "src/tool"), dir, {
        allowDirs: true,
      });
      assert.equal(dirTypo[0], "src/tools");

      // Multi-word token overlap
      const tokOverlap = await suggestSimilarPaths(
        path.join(dir, "src/java/VoucherSettlementService.java"),
        dir,
      );
      assert.equal(tokOverlap[0], "src/java/VoucherService.java");

      // Zero false positives on completely unrelated missing filename
      const unrelated = await suggestSimilarPaths(
        path.join(dir, "src/utils/zzz-completely-different-999.yaml"),
        dir,
      );
      assert.deepEqual(unrelated, []);
    });
  });

  it("enforces workspace boundary, symlink target checks, and nested/worktree .git isolation", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (outer) => {
      const ws = path.join(outer, "workspace");
      const secretDir = path.join(outer, "secret");
      await fs.mkdir(path.join(ws, "src/tools"), { recursive: true });
      await fs.mkdir(path.join(ws, "packages/sub/.git"), { recursive: true });
      await fs.mkdir(secretDir, { recursive: true });
      await fs.writeFile(path.join(secretDir, "credentials.env"), "SECRET=1\n");
      // Non-empty workspace containing a similarly-named file to catch Tier 2 fallthrough
      await fs.writeFile(path.join(ws, "credential.env"), "LOCAL=1\n");
      await fs.writeFile(path.join(ws, "src/tools/real.ts"), "export const ok = 1;\n");
      // Worktree-style .git regular file + sibling .gitignore
      await fs.writeFile(path.join(ws, ".git"), "gitdir: /tmp/worktree-meta\n");
      await fs.writeFile(path.join(ws, ".gitignore"), "node_modules/\n");
      // Submodule nested .git directory
      await fs.writeFile(path.join(ws, "packages/sub/.git/config"), "[core]\n");

      // Outside workspace
      const outside = await suggestSimilarPaths(
        path.join(outer, "secret/credential.env"),
        ws,
      );
      assert.deepEqual(outside, []);

      // Nested submodule .git internal metadata
      const subGit = await suggestSimilarPaths(path.join(ws, "packages/sub/.git/confg"), ws);
      assert.deepEqual(subGit, []);

      // Worktree .git regular file must never be suggested
      const worktreeGit = await suggestSimilarPaths(path.join(ws, ".giti"), ws);
      assert.ok(!worktreeGit.includes(".git"));

      // Symlink boundary checks (skip only on restricted Windows environments)
      const escapedDirLink = path.join(ws, "escape-link");
      const escapedFileLink = path.join(ws, "ext-creds.env");
      const danglingLink = path.join(ws, "dangling-file.ts");
      const dirLink = path.join(ws, "tools-link");
      const gitTargetLink = path.join(ws, "git-cfg.txt");
      try {
        await fs.symlink(secretDir, escapedDirLink, "dir");
        await fs.symlink(path.join(secretDir, "credentials.env"), escapedFileLink, "file");
        await fs.symlink(path.join(ws, "nonexistent-target.ts"), danglingLink, "file");
        await fs.symlink(path.join(ws, "src/tools"), dirLink, "dir");
        await fs.symlink(path.join(ws, "packages/sub/.git/config"), gitTargetLink, "file");
      } catch {
        return;
      }

      // Parent dir symlink escape must abort immediately without falling through to ws/credential.env
      assert.deepEqual(
        await suggestSimilarPaths(path.join(escapedDirLink, "credential.env"), ws),
        [],
      );
      assert.deepEqual(
        await suggestSimilarPaths(path.join(escapedDirLink, "missing-sub/credential.env"), ws),
        [],
      );

      // File symlink pointing outside workspace must not be suggested
      const extFileRes = await suggestSimilarPaths(path.join(ws, "ext-cred.env"), ws);
      assert.ok(!extFileRes.includes("ext-creds.env"));

      // Dangling symlink must neither be suggested for typos nor self-suggest
      const danglingTypo = await suggestSimilarPaths(path.join(ws, "dangling-fil.ts"), ws);
      assert.ok(!danglingTypo.includes("dangling-file.ts"));
      const danglingSelf = await suggestSimilarPaths(danglingLink, ws);
      assert.ok(!danglingSelf.includes("dangling-file.ts"));

      // In-workspace dir symlink rejected when allowDirs=false, accepted when allowDirs=true
      const dirLinkAsFile = await suggestSimilarPaths(path.join(ws, "tools-lin"), ws, {
        allowDirs: false,
      });
      assert.ok(!dirLinkAsFile.includes("tools-link"));
      const dirLinkAsDir = await suggestSimilarPaths(path.join(ws, "tools-lin"), ws, {
        allowDirs: true,
      });
      assert.ok(dirLinkAsDir.includes("tools-link"));

      // Symlink targeting nested .git metadata must not be suggested
      const gitLinkRes = await suggestSimilarPaths(path.join(ws, "git-cf.txt"), ws);
      assert.ok(!gitLinkRes.includes("git-cfg.txt"));
    });
  });

  it("surfaces did-you-mean hints across read_slices, apply_edits, and batch_search ENOENT errors", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "src/tools"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "src/tools/apply-edits.ts"),
        "export function runApplyEdits() {\n  return true;\n}\n",
        "utf8",
      );

      const outlineErr = await runQuickOutline({ cwd: dir, paths: ["src/tool/apply-edits.ts"] });
      assert.match(outlineErr.text, /did you mean: src\/tools\/apply-edits\.ts\?/);

      const sliceErr = await runReadSlices({
        cwd: dir,
        lineRanges: ["src/tools/apply-edit.ts:1-2"],
      });
      assert.match(sliceErr.text, /did you mean: src\/tools\/apply-edits\.ts\?/);

      const symErr = await runReadSlices({
        cwd: dir,
        symbols: ["src/tools/apply-edit.ts::runApplyEdits"],
      });
      assert.match(symErr.text, /did you mean: src\/tools\/apply-edits\.ts\?/);

      const editErr = await runApplyEdits({
        cwd: dir,
        edits: [
          {
            path: "src/tools/apply-edit.ts",
            hunks: [{ target: "return true;", replacement: "return false;" }],
          },
        ],
      });
      assert.equal(editErr.isError, true);
      assert.match(editErr.text, /did you mean: src\/tools\/apply-edits\.ts\?/);

      const searchPathErr = await runBatchSearch({
        cwd: dir,
        queries: [{ type: "text", pattern: "runApplyEdits", path: "src/tool" }],
      });
      assert.match(searchPathErr.text, /did you mean: src\/tools\?/);

      const relatedErr = await runBatchSearch({
        cwd: dir,
        queries: [{ type: "related", pattern: "src/tools/apply-edit.ts" }],
      });
      assert.match(relatedErr.text, /did you mean: src\/tools\/apply-edits\.ts\?/);

      // Unrelated missing file produces empty suffix
      const cleanSuffix = await formatDidYouMeanSuffix(
        path.join(dir, "nope-9999.bin"),
        dir,
      );
      assert.equal(cleanSuffix, "");

      // Skeleton mode reuses cached symbols cleanly
      const stdOutline = await runQuickOutline({
        cwd: dir,
        paths: ["src/tools/apply-edits.ts"],
        mode: "outline",
      });
      assert.match(stdOutline.text, /\[function\] runApplyEdits/);
      const skel = await runQuickOutline({
        cwd: dir,
        paths: ["src/tools/apply-edits.ts"],
        mode: "skeleton",
      });
      assert.match(skel.text, /runApplyEdits/);

      // Batch ENOENT throttling in read_slices caps did-you-mean lookups at 5 per call
      const manyMissing = Array.from({ length: 8 }, (_, i) => `src/tools/apply-edit-${i}.ts`);
      const throttled = await runQuickOutline({ cwd: dir, paths: manyMissing });
      const hintCount = (throttled.text.match(/did you mean:/g) ?? []).length;
      assert.ok(hintCount > 0 && hintCount <= 5, `expected 1..5 hints, got ${hintCount}`);

      // Non-ENOENT fs.stat error in related query (ENOTDIR via file/child) does not append did-you-mean
      if (process.platform !== "win32") {
        const nonEnoent = await runBatchSearch({
          cwd: dir,
          queries: [{ type: "related", pattern: "src/tools/apply-edits.ts/not-a-dir.ts" }],
        });
        assert.match(nonEnoent.text, /Cannot access target file/);
        assert.doesNotMatch(nonEnoent.text, /did you mean:/);
      }
    });
  });

  it("fails closed on non-ENOENT ancestor errors, allows ..-prefixed filenames, and handles Windows drive/dir casing in Tier 1", async () => {
    clearWorkspaceCaches();
    await withTempDir(async (outer) => {
      const ws = path.join(outer, "ws");
      const outside = path.join(outer, "outside");
      await fs.mkdir(ws, { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      await fs.writeFile(path.join(ws, "credential.env"), "LOCAL=1\n");
      await fs.writeFile(path.join(ws, "blocker-file"), "not-a-dir\n");
      await fs.writeFile(path.join(ws, "..config.ts"), "export const dotdot = true;\n");
      await fs.writeFile(path.join(ws, "snapshot.ts"), "export const snap = true;\n");
      await fs.writeFile(path.join(outside, "secret.txt"), "SECRET=1\n");

      // Non-ENOENT ancestor error (e.g. ENOTDIR through regular file) must fail closed without Tier 2 fallback
      assert.deepEqual(
        await suggestSimilarPaths(path.join(ws, "blocker-file", "sub", "credential.env"), ws),
        [],
      );

      // Symlink-to-outside-file used as an ancestor dir must fail closed without leaking workspace siblings
      let symlinkCreated = false;
      try {
        await fs.symlink(
          path.join(outside, "secret.txt"),
          path.join(ws, "escape-link"),
          "file",
        );
        symlinkCreated = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EPERM" && code !== "EACCES") throw err;
      }
      if (symlinkCreated) {
        assert.deepEqual(
          await suggestSimilarPaths(path.join(ws, "escape-link", "sub", "credential.env"), ws),
          [],
        );
      }

      // ..-prefixed filenames inside workspace root are valid targets, not '..' parent escapes
      const dotdotSuggestions = await suggestSimilarPaths(path.join(ws, "..confg.ts"), ws);
      assert.ok(
        dotdotSuggestions.includes("..config.ts"),
        `expected ..config.ts in ${JSON.stringify(dotdotSuggestions)}`,
      );

      // Windows drive-letter casing difference still hits Tier 1 without falling back to Tier 2
      if (process.platform === "win32") {
        clearWorkspaceCaches();
        const altWs =
          (ws[0] === ws[0]!.toUpperCase() ? ws[0]!.toLowerCase() : ws[0]!.toUpperCase()) +
          ws.slice(1);
        const winSuggestions = await suggestSimilarPaths(path.join(altWs, "snapshott.ts"), ws);
        assert.deepEqual(winSuggestions, ["snapshot.ts"]);
        assert.equal(getCachedWorkspaceFileIndex(ws), null);
      }
    });
  });
});

describe("snapshot nested rules index", () => {
  it("lists nested AGENTS.md/CLAUDE.md/GEMINI.md without extra scans and prioritizes AGENTS.md", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, "AGENTS.md"), "# root rules\n");
      await fs.mkdir(path.join(dir, "server"), { recursive: true });
      await fs.mkdir(path.join(dir, "web"), { recursive: true });
      await fs.mkdir(path.join(dir, "mobile"), { recursive: true });
      await fs.mkdir(path.join(dir, "tmp"), { recursive: true });
      await fs.writeFile(path.join(dir, "server/AGENTS.md"), "# server\n");
      await fs.writeFile(path.join(dir, "mobile/AGENTS.md"), "# mobile\n");
      await fs.writeFile(path.join(dir, "web/CLAUDE.md"), "# web\n");
      // Collapsed dir rules should be ignored
      await fs.writeFile(path.join(dir, "tmp/AGENTS.md"), "# ignored\n");

      const snap = await buildWorkspaceSnapshot(dir);
      assert.ok(snap);
      assert.match(snap, /^Rules: mobile\/AGENTS\.md, server\/AGENTS\.md, web\/CLAUDE\.md$/m);
      assert.doesNotMatch(snap, /tmp\/AGENTS\.md/);
      // Root AGENTS.md is not duplicated on the Rules: line
      const rulesLine = snap.split("\n").find((l) => l.startsWith("Rules:")) ?? "";
      assert.ok(!/(?:^|\s)AGENTS\.md(?:,|$)/.test(rulesLine));
    });
  });

  it("omits Rules line when no nested rules exist and respects cap + tight byte budgets", async () => {
    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      await fs.writeFile(path.join(dir, "src/index.ts"), "export const x = 1;\n");

      const plainSnap = await buildWorkspaceSnapshot(dir);
      assert.ok(plainSnap);
      assert.doesNotMatch(plainSnap, /^Rules:/m);

      // Create 6 nested rule dirs -> caps at 4 shown + (+2 more) and <= 120 bytes
      for (const name of ["app-a", "app-b", "app-c", "app-d", "app-e", "app-f"]) {
        await fs.mkdir(path.join(dir, name), { recursive: true });
        await fs.writeFile(path.join(dir, name, "AGENTS.md"), `# ${name}\n`);
      }
      const manySnap = await buildWorkspaceSnapshot(dir);
      assert.ok(manySnap);
      const rulesLine = manySnap.split("\n").find((l) => l.startsWith("Rules:")) ?? "";
      assert.match(rulesLine, /^Rules: app-a\/AGENTS\.md, app-b\/AGENTS\.md, app-c\/AGENTS\.md, app-d\/AGENTS\.md \(\+2 more\)$/);
      assert.ok(Buffer.byteLength(rulesLine, "utf8") <= 120);

      // Tight budget gracefully drops Rules before starving Layout
      const tightSnap = await buildWorkspaceSnapshot(dir, { maxChars: 220, maxBytes: 220 });
      assert.ok(tightSnap);
      assert.ok(Buffer.byteLength(tightSnap, "utf8") <= 220);
      assert.match(tightSnap, /Layout \(2 levels\):/);
    });
  });

  it("ignores symlink AGENTS.md entries and preserves (+N more) on long CJK paths within 120 bytes", async () => {
    await withTempDir(async (dir) => {
      const longCjkA = "中文子模块目录名称很长用来测试字节截断边界零一二三四五六七八九十甲乙丙丁";
      const longCjkB = "另一个中文子模块目录";
      await fs.mkdir(path.join(dir, longCjkA), { recursive: true });
      await fs.mkdir(path.join(dir, longCjkB), { recursive: true });
      await fs.writeFile(path.join(dir, longCjkA, "AGENTS.md"), "# a\n");
      await fs.writeFile(path.join(dir, longCjkB, "AGENTS.md"), "# b\n");

      // Symlinked AGENTS.md inside a subdir should be excluded (only regular files)
      await fs.mkdir(path.join(dir, "symdir"), { recursive: true });
      await fs.mkdir(path.join(dir, "real-target-dir"), { recursive: true });
      try {
        await fs.symlink(
          path.join(dir, "real-target-dir"),
          path.join(dir, "symdir/AGENTS.md"),
          "dir",
        );
        await fs.symlink(
          path.join(dir, "missing-rule.md"),
          path.join(dir, "symdir/CLAUDE.md"),
          "file",
        );
      } catch {
        // skip symlink creation on restricted Windows environments
      }

      const snap = await buildWorkspaceSnapshot(dir);
      assert.ok(snap);
      const rulesLine = snap.split("\n").find((l) => l.startsWith("Rules:")) ?? "";
      assert.ok(rulesLine.startsWith("Rules: "));
      assert.ok(
        Buffer.byteLength(rulesLine, "utf8") <= 120,
        `expected <= 120 bytes, got ${Buffer.byteLength(rulesLine, "utf8")}: ${rulesLine}`,
      );
      assert.match(rulesLine, /\.\.\. \(\+1 more\)$/);
      assert.doesNotMatch(rulesLine, /symdir\//);
    });
  });

  it("deduplicates case-variant suggestions on case-insensitive filesystems and prefers canonical casing", async () => {
    if (process.platform !== "darwin" && process.platform !== "win32") return;
    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, "src", "utils"), { recursive: true });
      await fs.writeFile(path.join(dir, "src", "utils", "host-compat.ts"), "export const x = 1;\n");
      await fs.writeFile(path.join(dir, "src", "mcp-server.ts"), "export const y = 2;\n");

      const suggestions1 = await suggestSimilarPaths(
        path.join(dir, "SRC", "UTILS", "compat.ts"),
        dir,
      );
      const lowerSet1 = new Set(suggestions1.map((s) => s.toLowerCase()));
      assert.equal(lowerSet1.size, suggestions1.length, `duplicate case variants: ${suggestions1.join(", ")}`);
      assert.ok(suggestions1.includes("src/utils/host-compat.ts"), `expected canonical casing, got: ${suggestions1.join(", ")}`);

      const suggestions2 = await suggestSimilarPaths(
        path.join(dir, "SRC", "mcp-serve.ts"),
        dir,
      );
      assert.ok(suggestions2.includes("src/mcp-server.ts"), `expected canonical src/mcp-server.ts, got: ${suggestions2.join(", ")}`);
    });
  });
});
