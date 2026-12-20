import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import { walkFiles } from "../src/utils/fs-utils.js";
import {
  DEFAULT_MAX_IGNORE_CACHE_ENTRIES,
  isGitignored,
  loadSingleIgnoreFile,
  MAX_IGNORE_RULES_PER_FILE,
  parseGitignoreRules,
} from "../src/utils/gitignore.js";
import {
  clearWorkspaceCaches,
  getCachedWorkspaceFileIndex,
  getOrBuildWorkspaceFileIndex,
  invalidateCachesAfterWrite,
  storeWorkspaceFileIndex,
} from "../src/utils/workspace-cache.js";

describe("gitignore-aware walkFiles + glob/fuzzy/Node parity", () => {
  it("parses anchored, unanchored, dir-only, and negated gitignore rules accurately", () => {
    const rules = parseGitignoreRules(
      [
        "# comment",
        "/video/research/",
        "*.tmp",
        "!important.tmp",
        "docs/generated/**",
        "cache/",
      ].join("\n"),
      "",
    );
    assert.equal(isGitignored("video/research", true, rules), true);
    assert.equal(isGitignored("video/research", false, rules), false); // dirOnly
    assert.equal(isGitignored("sub/video/research", true, rules), false); // anchored
    assert.equal(isGitignored("a/b/foo.tmp", false, rules), true);
    assert.equal(isGitignored("a/b/important.tmp", false, rules), false); // negated
    assert.equal(isGitignored("docs/generated", true, rules), false); // trailing /** matches inside only
    assert.equal(isGitignored("docs/generated/a.ts", false, rules), true);
    assert.equal(isGitignored("pkg/cache", true, rules), true);
    assert.equal(isGitignored("pkg/cache", false, rules), false);
  });

  it("is immune to catastrophic ReDoS on pathological globstar and wildcard patterns", () => {
    const pathological = [
      `a/${"**/".repeat(25)}z`,
      `${"*a".repeat(20)}b`,
      `${"*".repeat(100)}x${"*".repeat(100)}y`,
      `${"a/".repeat(600)}too-long`, // exceeds MAX_IGNORE_PATTERN_LENGTH -> skipped safely
    ].join("\n");

    const t0 = performance.now();
    const rules = parseGitignoreRules(pathological, "");
    const target1 = `a/${"x/".repeat(25)}y`;
    const target2 = `${"a".repeat(40)}c`;
    assert.equal(isGitignored(target1, false, rules), false);
    assert.equal(isGitignored(target2, false, rules), false);
    assert.equal(isGitignored("a/x/y/z", false, rules), true);
    assert.equal(isGitignored(`${"a".repeat(25)}b`, false, rules), true);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 100, `Expected linear-time matching (<100ms), got ${elapsedMs.toFixed(1)}ms`);

    // Rule-count cap per ignore file
    const huge = Array.from({ length: MAX_IGNORE_RULES_PER_FILE + 250 }, (_, i) => `file_${i}.tmp`).join("\n");
    const cappedRules = parseGitignoreRules(huge, "");
    assert.equal(cappedRules.length, MAX_IGNORE_RULES_PER_FILE);
  });

  it("enforces gitignore(5) ** boundary semantics and multiple leading **/", () => {
    const fooRules = parseGitignoreRules("foo**/bar\n", "");
    // foo**/bar must NOT match "foobar" (no slash)
    assert.equal(isGitignored("foobar", false, fooRules), false);
    assert.equal(isGitignored("fooX/bar", false, fooRules), true);
    assert.equal(isGitignored("foo/bar", false, fooRules), true);
    assert.equal(isGitignored("foo/mid/bar", false, fooRules), false);

    // a**b must NOT cross `/`
    const abRules = parseGitignoreRules("a**b\n", "");
    assert.equal(isGitignored("a/b", false, abRules), false);
    assert.equal(isGitignored("axxb", false, abRules), true);

    // a/**b must NOT cross `/` after `a/`
    const aslashRules = parseGitignoreRules("a/**b\n", "");
    assert.equal(isGitignored("a/x/b", false, aslashRules), false);
    assert.equal(isGitignored("a/xxb", false, aslashRules), true);
    assert.equal(isGitignored("a/b", false, aslashRules), true);

    // multiple leading **/ collapsed via while loop + a/**/b
    const multiRules = parseGitignoreRules("**/**/deep.log\nx/**/y\n", "");
    assert.equal(isGitignored("deep.log", false, multiRules), true);
    assert.equal(isGitignored("p/q/deep.log", false, multiRules), true);
    assert.equal(isGitignored("x/y", false, multiRules), true);
    assert.equal(isGitignored("x/m/n/y", false, multiRules), true);
    assert.equal(isGitignored("x/y/z", false, multiRules), false);
  });

  it("handles [...] character classes without matching `/` and supports escaped `]` and `-`", () => {
    // `.` (46) through `0` (48) spans `/` (47), and `[a/b]` explicitly lists `/`,
    // yet neither may match `/` across path segments.
    const slashClassRules = parseGitignoreRules("/x[.-0]y\n/x[a/b]y\n", "");
    assert.equal(isGitignored("x.y", false, slashClassRules), true);
    assert.equal(isGitignored("x0y", false, slashClassRules), true);
    assert.equal(isGitignored("x/y", false, slashClassRules), false);
    assert.equal(isGitignored("xay", false, slashClassRules), true);

    const rules = parseGitignoreRules(
      ["[a\\]b]", "[\\-a]", "*.py[cod]", "[!a-z].dat"].join("\n"),
      "",
    );
    assert.equal(isGitignored("]", false, rules), true);
    assert.equal(isGitignored("-", false, rules), true);
    assert.equal(isGitignored("foo.pyc", false, rules), true);
    assert.equal(isGitignored("foo.pyz", false, rules), false);
    assert.equal(isGitignored("1.dat", false, rules), true);
    assert.equal(isGitignored("a.dat", false, rules), false);
  });

  it("handles UTF-8 BOM, escaped #/!/space, trailing tab preservation, and escaped trailing slash", () => {
    const content = [
      "\uFEFFbom-ignored.log",
      "\\#hash.txt",
      "\\!bang.txt",
      "trailspace\\   ",
      "keep-tab\t",
      "escaped-slash\\/",
    ].join("\n");
    const rules = parseGitignoreRules(content, "");
    assert.equal(isGitignored("bom-ignored.log", false, rules), true);
    assert.equal(isGitignored("#hash.txt", false, rules), true);
    assert.equal(isGitignored("!bang.txt", false, rules), true);
    assert.equal(isGitignored("trailspace ", false, rules), true);
    assert.equal(isGitignored("trailspace", false, rules), false);
    assert.equal(isGitignored("keep-tab\t", false, rules), true);
    assert.equal(isGitignored("keep-tab", false, rules), false);
    // `escaped-slash\/` must NOT become dirOnly rule matching directory `escaped-slash`
    assert.equal(isGitignored("escaped-slash", true, rules), false);
  });

  it("enforces ripgrep cross-directory precedence (.rgignore > .ignore > .gitignore)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-rgprec-"));
    try {
      await fs.mkdir(path.join(root, ".git"), { recursive: true });
      await fs.mkdir(path.join(root, "sub", "deep"), { recursive: true });
      await fs.writeFile(path.join(root, ".rgignore"), "!*.gen.ts\n", "utf8");
      await fs.writeFile(path.join(root, ".ignore"), "!keep.log\n", "utf8");
      await fs.writeFile(path.join(root, "sub", ".gitignore"), "*.gen.ts\nkeep.log\n", "utf8");
      await fs.writeFile(path.join(root, "sub", "deep", "model.gen.ts"), "export const M = 1;\n", "utf8");
      await fs.writeFile(path.join(root, "sub", "deep", "keep.log"), "ok\n", "utf8");
      await fs.writeFile(path.join(root, "sub", "deep", "drop.tmp"), "tmp\n", "utf8");
      await fs.writeFile(path.join(root, ".gitignore"), "*.tmp\n", "utf8");

      const walked = await walkFiles(root, { respectGitignore: true });
      assert.ok(walked.files.includes("sub/deep/model.gen.ts"), "parent .rgignore must beat nested .gitignore");
      assert.ok(walked.files.includes("sub/deep/keep.log"), "parent .ignore must beat nested .gitignore");
      assert.ok(!walked.files.includes("sub/deep/drop.tmp"));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves .git file gitdir + commondir info/exclude for linked worktrees and submodules", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-wt-"));
    try {
      const commonGit = path.join(base, "main-repo", ".git");
      const wtGitDir = path.join(commonGit, "worktrees", "wt1");
      const wtRoot = path.join(base, "wt1");
      await fs.mkdir(path.join(commonGit, "info"), { recursive: true });
      await fs.mkdir(wtGitDir, { recursive: true });
      await fs.mkdir(path.join(wtRoot, "src"), { recursive: true });

      await fs.writeFile(path.join(commonGit, "info", "exclude"), "*.wt-excluded\n", "utf8");
      await fs.writeFile(path.join(wtGitDir, "commondir"), "../..\n", "utf8");
      await fs.writeFile(path.join(wtRoot, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");
      await fs.writeFile(path.join(wtRoot, "src", "skip.wt-excluded"), "x\n", "utf8");
      await fs.writeFile(path.join(wtRoot, "src", "keep.ts"), "export const ok = 1;\n", "utf8");

      const walked = await walkFiles(wtRoot, { respectGitignore: true });
      assert.ok(walked.files.includes("src/keep.ts"));
      assert.ok(!walked.files.includes("src/skip.wt-excluded"));
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("honors explicit glob: 'dist/*.mjs' on gitignored dist/ and non-git cwd .ignore with path: 'subdir'", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-glob-nongit-"));
    try {
      // Non-git directory with .ignore in cwd and scoped subdir
      await fs.mkdir(path.join(root, "subdir"), { recursive: true });
      await fs.mkdir(path.join(root, "dist"), { recursive: true });
      await fs.writeFile(path.join(root, ".ignore"), "*.secret\n", "utf8");
      await fs.writeFile(path.join(root, ".gitignore"), "dist/\n", "utf8");
      await fs.writeFile(path.join(root, "subdir", "hidden.secret"), "TOP_SECRET\n", "utf8");
      await fs.writeFile(path.join(root, "subdir", "visible.ts"), "export const VISIBLE = 1;\n", "utf8");
      await fs.writeFile(path.join(root, "dist", "bundle.mjs"), "export const BUNDLE_TOKEN = 1;\n", "utf8");

      const res = await runBatchSearch(
        {
          cwd: root,
          queries: [
            { type: "text", pattern: "BUNDLE_TOKEN", glob: "dist/*.mjs" },
            { type: "glob", pattern: "*", path: "subdir" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(res.isError, false);
      const secs = res.text.split("\n\n");
      assert.match(secs[0]!, /dist\/bundle\.mjs/);
      assert.match(secs[1]!, /subdir\/visible\.ts/);
      assert.doesNotMatch(secs[1]!, /hidden\.secret/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("lets positive content globs override file ignores without opening ignored subtrees", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-file-glob-"));
    try {
      for (const dir of [".git", "src", "cache", "node_modules"]) {
        await fs.mkdir(path.join(root, dir));
      }
      await fs.writeFile(path.join(root, ".gitignore"), "*.generated.ts\ncache/\n");
      await fs.writeFile(path.join(root, ".ignore"), "*.local.ts\n");
      await fs.writeFile(path.join(root, ".rgignore"), "*.debug.ts\n");
      for (const file of ["src/types.generated.ts", "src/a.local.ts", "src/b.debug.ts", "cache/b.ts", "node_modules/c.ts"]) {
        await fs.writeFile(path.join(root, file), "GLOB_MATCH\n");
      }
      const exact = "src/types.generated.ts";
      const queries = [exact, "*.ts", "!*.js", undefined].map((glob) => ({
        type: "text" as const, pattern: "GLOB_MATCH", glob, outputMode: "files_with_matches" as const,
      }));
      for (const forceNodeFallback of [true, false]) {
        const res = await runBatchSearch({
          cwd: root,
          queries: [...queries, { type: "regex", pattern: "GLOB_MATCH", path: "src", glob: exact }],
        }, { forceNodeFallback });
        const sections = res.text.split("\n\n");
        assert.match(sections[0]!, /src\/types\.generated\.ts/);
        assert.doesNotMatch(sections[0]!, /a\.local|b\.debug/);
        for (const suffix of ["generated", "local", "debug"]) assert.ok(sections[1]!.includes(suffix + ".ts"));
        assert.doesNotMatch(res.text, /cache\/b|node_modules\/c/);
        assert.match(sections[2]!, /no matches/);
        assert.match(sections[3]!, /no matches/);
        assert.match(sections[4]!, /src\/types\.generated\.ts/);
      }
      const paths = await runBatchSearch({
        cwd: root, queries: [{ type: "glob", pattern: exact }, { type: "glob", pattern: "**/*.ts" }],
      });
      assert.ok(paths.text.split("\n\n")[0]!.endsWith("\n" + exact));
      assert.match(paths.text.split("\n\n")[1]!, /no files matched/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns the same filtered fuzzy paths from the root, a subdirectory and a file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fuzzy-cwd-"));
    try {
      const dir = "src 中文";
      const file = dir + "/sample.ts";
      await fs.mkdir(path.join(root, dir));
      await fs.writeFile(path.join(root, ".ignore"), "sample.old.ts\n");
      for (const name of ["sample.ts", "sample.old.ts", "sample.js"]) {
        await fs.writeFile(path.join(root, dir, name), "");
      }
      const result = await runBatchSearch({
        cwd: root,
        queries: [undefined, dir, file].map((target) => ({
          type: "fuzzy" as const, pattern: "sample", path: target, fileType: "ts",
        })),
      });
      const bodies = result.text.split("\n\n").map((section) => section.split("\n").slice(1));
      assert.deepEqual(bodies, [[file], [file], [file]]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("matches rg outside repositories where only .ignore and .rgignore apply to content", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-nongit-content-"));
    try {
      await fs.writeFile(path.join(root, ".gitignore"), "included.ts\n");
      await fs.writeFile(path.join(root, ".ignore"), "excluded.ts\n");
      for (const name of ["included.ts", "excluded.ts"]) await fs.writeFile(path.join(root, name), "NON_GIT\n");
      for (const forceNodeFallback of [true, false]) {
        const res = await runBatchSearch(
          { cwd: root, queries: [{ type: "text", pattern: "NON_GIT" }] }, { forceNodeFallback },
        );
        assert.match(res.text, /included\.ts/);
        assert.doesNotMatch(res.text, /excluded\.ts/);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("isolates workspace-cache keys by respectGitignore and invalidates on .gitignore writes", async () => {
    clearWorkspaceCaches();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-cachekey-"));
    try {
      await fs.mkdir(path.join(root, ".git"), { recursive: true });
      await fs.writeFile(path.join(root, ".gitignore"), "ignored.ts\n", "utf8");
      await fs.writeFile(path.join(root, "ignored.ts"), "x\n", "utf8");
      await fs.writeFile(path.join(root, "kept.ts"), "y\n", "utf8");

      // Simulate runFuzzyQuery storing a gitignore-filtered file index
      storeWorkspaceFileIndex({
        rootDir: root,
        includeHidden: false,
        respectGitignore: true,
        files: ["kept.ts"],
        truncated: false,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now(),
      });

      // path-suggest calls getOrBuildWorkspaceFileIndex (default respectGitignore: false)
      // and must NOT receive the filtered list
      const unfiltered = await getOrBuildWorkspaceFileIndex(root);
      assert.ok(unfiltered.files.includes("ignored.ts"));
      assert.ok(unfiltered.files.includes("kept.ts"));

      // Filtered entry remains cached separately until .gitignore is modified
      assert.ok(getCachedWorkspaceFileIndex(root, false, Date.now(), 5_000, true));
      invalidateCachesAfterWrite([path.join(root, ".gitignore")], false);
      assert.equal(getCachedWorkspaceFileIndex(root, false, Date.now(), 5_000, true), null);
    } finally {
      clearWorkspaceCaches();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("respects ignoreCache size cap and expired deadline in loadSingleIgnoreFile", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-igcap-"));
    try {
      const f = path.join(root, ".gitignore");
      await fs.writeFile(f, "*.log\n", "utf8");
      const cache = new Map<string, Promise<ReturnType<typeof parseGitignoreRules>>>();
      const expired = await loadSingleIgnoreFile(f, "", 0, {
        ignoreCache: cache,
        deadline: Date.now() - 10,
      });
      assert.deepEqual(expired, []);

      // Respect maxIgnoreCacheEntries cap
      await loadSingleIgnoreFile(f, "", 0, {
        ignoreCache: cache,
        maxIgnoreCacheEntries: 0,
      });
      assert.equal(cache.size, 0);
      assert.ok(DEFAULT_MAX_IGNORE_CACHE_ENTRIES >= 1024);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("follows symlinked .gitignore inside searchRoot when symlinks are supported", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-iglink-"));
    try {
      await fs.mkdir(path.join(root, ".git"), { recursive: true });
      await fs.writeFile(path.join(root, "real.ignore"), "*.linked-skip\n", "utf8");
      await fs.writeFile(path.join(root, "a.linked-skip"), "x\n", "utf8");
      await fs.writeFile(path.join(root, "b.ts"), "y\n", "utf8");
      try {
        await fs.symlink(path.join(root, "real.ignore"), path.join(root, ".gitignore"));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "EPERM" || code === "EACCES") return; // Windows without symlink privilege
        throw err;
      }
      const walked = await walkFiles(root, { respectGitignore: true });
      assert.ok(walked.files.includes("b.ts"));
      assert.ok(!walked.files.includes("a.linked-skip"));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("skips root and nested .gitignore/.rgignore directories in glob, fuzzy, and Node search while honoring explicit path", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-gitignore-"));
    try {
      await fs.mkdir(path.join(root, ".git"), { recursive: true });
      await fs.mkdir(path.join(root, "video", "research", "deep"), { recursive: true });
      await fs.mkdir(path.join(root, "smm", "research"), { recursive: true });
      await fs.mkdir(path.join(root, "packages", "core"), { recursive: true });
      await fs.mkdir(path.join(root, "docs", "research"), { recursive: true });

      await fs.writeFile(path.join(root, ".gitignore"), "/video/research/\n*.ignored.ts\n", "utf8");
      await fs.writeFile(path.join(root, "smm", ".gitignore"), "/research/\n", "utf8");

      await fs.writeFile(
        path.join(root, "video", "research", "deep", "research-junk.ts"),
        "export const JUNK_TOKEN = 1;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "smm", "research", "smm-research.md"),
        "JUNK_TOKEN in smm\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "core", "research-real.ts"),
        "export const REAL_TOKEN = 1;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "packages", "core", "skip.ignored.ts"),
        "export const IGNORED_FILE = 1;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(root, "docs", "research", "plan.md"),
        "# Research plan\n",
        "utf8",
      );

      const walked = await walkFiles(root, { respectGitignore: true });
      assert.ok(walked.files.includes("packages/core/research-real.ts"));
      assert.ok(walked.files.includes("docs/research/plan.md"));
      assert.ok(!walked.files.some((f) => f.startsWith("video/research/")));
      assert.ok(!walked.files.some((f) => f.startsWith("smm/research/")));
      assert.ok(!walked.files.includes("packages/core/skip.ignored.ts"));

      const res = await runBatchSearch(
        {
          cwd: root,
          queries: [
            { type: "glob", pattern: "*research*" },
            { type: "fuzzy", pattern: "research" },
            { type: "text", pattern: "JUNK_TOKEN" },
            { type: "glob", pattern: "*.ts", path: "video" },
            { type: "glob", pattern: "*.ts", path: "video/research" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(res.isError, false);
      const secs = res.text.split("\n\n");
      assert.match(secs[0]!, /packages\/core\/research-real\.ts/);
      assert.doesNotMatch(secs[0]!, /video\/research/);
      assert.doesNotMatch(secs[0]!, /smm\/research/);
      assert.match(secs[1]!, /packages\/core\/research-real\.ts/);
      assert.doesNotMatch(secs[1]!, /video\/research/);
      assert.doesNotMatch(secs[1]!, /smm\/research/);
      assert.match(secs[2]!, /\(no matches\)/);
      assert.match(secs[3]!, /\(no files matched\)/);
      assert.match(secs[4]!, /video\/research\/deep\/research-junk\.ts/);

      // P2: fuzzy query with an explicit positive glob targeting a gitignored directory
      const fuzzyTargeted = await runBatchSearch(
        {
          cwd: root,
          queries: [{ type: "fuzzy", pattern: "junk", glob: "video/research/**" }],
        },
        { forceNodeFallback: true },
      );
      assert.equal(fuzzyTargeted.isError, false);
      assert.match(fuzzyTargeted.text, /video\/research\/deep\/research-junk\.ts/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("evicts aborted ignore loads from shared ignoreCache so concurrent and later sibling queries never inherit []", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ignore-abort-"));
    try {
      const ignorePath = path.join(root, ".gitignore");
      await fs.writeFile(ignorePath, "secret/\n*.secret.ts\n", "utf8");

      const sharedCache = new Map<string, Promise<ReturnType<typeof parseGitignoreRules>>>();
      let releaseAborted!: () => void;
      const abortedGate = new Promise<void>((resolve) => {
        releaseAborted = resolve;
      });

      // Query 1 starts loading and aborts inside runBoundedIo (returns null)
      const q1 = loadSingleIgnoreFile(ignorePath, "", 0, {
        ignoreCache: sharedCache,
        runBoundedIo: async () => {
          await abortedGate;
          return null;
        },
      });

      // Sibling Query 2 arrives while q1's in-flight promise is still in sharedCache
      const q2 = loadSingleIgnoreFile(ignorePath, "", 0, {
        ignoreCache: sharedCache,
      });

      releaseAborted();
      const [rules1, rules2] = await Promise.all([q1, q2]);
      assert.equal(rules1.length, 0);
      assert.ok(rules2.length >= 2, `expected sibling q2 to recover rules, got ${rules2.length}`);
      assert.equal(isGitignored("secret", true, rules2), true);
      assert.equal(isGitignored("app.secret.ts", false, rules2), true);

      // Subsequent Query 3 also receives the healthy cached rules
      const rules3 = await loadSingleIgnoreFile(ignorePath, "", 0, {
        ignoreCache: sharedCache,
      });
      assert.equal(rules3.length, rules2.length);
      assert.equal(isGitignored("secret", true, rules3), true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("aborts scanDir without leaking gitignored files if deadline expires during loadDirIgnoreRules", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-scandir-deadline-"));
    try {
      const ignorePath = path.join(root, ".gitignore");
      await fs.writeFile(ignorePath, "secret.txt\n", "utf8");
      await fs.writeFile(path.join(root, "secret.txt"), "top-secret\n", "utf8");
      await fs.writeFile(path.join(root, "visible.txt"), "ok\n", "utf8");

      // Pre-seed ignoreCache with a slow empty promise so deadline expires while scanDir awaits loadDirIgnoreRules
      const slowCache = new Map<string, Promise<ReturnType<typeof parseGitignoreRules>>>();
      const cacheKey = `${ignorePath}\x00\x000`;
      slowCache.set(
        cacheKey,
        new Promise((resolve) => {
          setTimeout(() => resolve([]), 40);
        }),
      );

      const walked = await walkFiles(root, {
        respectGitignore: true,
        timeoutMs: 10,
        ignoreCache: slowCache,
      });
      assert.equal(walked.truncated, true);
      assert.equal(walked.timedOut, true);
      assert.ok(!walked.files.includes("secret.txt"), "gitignored file must never leak on deadline expiry");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
