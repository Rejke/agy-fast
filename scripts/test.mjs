import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const testDir = path.join(rootDir, "test");
const tmpDir = path.join(rootDir, ".tmp");
const tmpOutDir = path.join(tmpDir, "tests");

const rawEntries = (await fs.readdir(testDir)).filter((f) => f.endsWith(".test.ts"));

if (rawEntries.length === 0) {
  console.error("No test files found in test/");
  process.exit(1);
}

// Schedule largest test files first (Longest Processing Time heuristic) so heavy suites
// launch immediately at t=0 instead of starting late alphabetically and extending the tail.
const sizedEntries = await Promise.all(
  rawEntries.map(async (file) => ({
    file,
    size: (await fs.stat(path.join(testDir, file))).size,
  })),
);
sizedEntries.sort((a, b) => b.size - a.size || a.file.localeCompare(b.file));
const entries = sizedEntries.map((entry) => entry.file);

// Run the suite with an empty throw-away home so a contributor's own setup cannot change the
// results: global and system git config (commit/tag signing, hooks, status settings), config
// injected through GIT_CONFIG_* variables, global ignore files (which ripgrep reads as well),
// local agy-fast switches (AGY_FAST_AUTO_UPDATE, AGY_FAST_UPDATE_CHANNEL, ...), and
// Antigravity/plugin host context (GEMINI_HOME, PLUGIN_ROOT, AGY_PLUGIN_ROOT, ANTIGRAVITY_*)
// are not inherited.
// Names are matched case-insensitively so Windows duplicates such as `Home` + `HOME` cannot survive.
const DROPPED_ENV = new RegExp(
  `^(?:${[
    "AGY_FAST_.*",
    "NODE_USE_ENV_PROXY",
    "HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|XDG_CONFIG_HOME",
    "GEMINI_HOME|PLUGIN_ROOT|AGY_PLUGIN_ROOT|ANTIGRAVITY_.*",
    "GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM|PARAMETERS|COUNT|KEY_.*|VALUE_.*)",
    // Exported by git inside hooks: they would point fixture repositories at the contributor's own
    "GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX)",
  ].join("|")})$`,
  "i",
);

let testHome = "";
let status = 1;
try {
  await fs.rm(tmpOutDir, { recursive: true, force: true });
  await fs.mkdir(tmpOutDir, { recursive: true });

  await build({
    entryPoints: entries.map((file) => path.join(testDir, file)),
    outdir: tmpOutDir,
    outbase: testDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    sourcemap: "inline",
  });
  const outFiles = entries.map((file) => path.join(tmpOutDir, file.replace(/\.ts$/, ".mjs")));

  const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
  const supportsTestConcurrency = nodeMajor > 20 || (nodeMajor === 20 && nodeMinor >= 10);
  const envConcurrency = Number.parseInt(process.env.AGY_FAST_TEST_CONCURRENCY ?? "", 10);
  // Keep Node's default CI concurrency (availableParallelism - 1) when AGY_FAST_TEST_CONCURRENCY
  // is unset: with LPT-first scheduling, run-checks.test.ts (which asserts 3 concurrent child node
  // spawns complete in <480ms) runs at t=0 alongside heavy suites, so leaving 1 core of headroom
  // avoids CPU oversubscription flakes.
  const concurrencyArgs = supportsTestConcurrency
    ? Number.isInteger(envConcurrency) && envConcurrency > 0
      ? [`--test-concurrency=${envConcurrency}`]
      : !process.env.CI && process.platform === "win32"
        ? ["--test-concurrency=2"]
        : []
    : [];
  const testArgs = [
    "--test",
    ...concurrencyArgs,
    ...outFiles,
  ];

  testHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-test-home-"));
  await fs.writeFile(path.join(testHome, ".gitconfig"), "[safe]\n\tdirectory = *\n", "utf8");
  const testEnv = { ...process.env };
  for (const key of Object.keys(testEnv)) {
    if (DROPPED_ENV.test(key)) delete testEnv[key];
  }
  testEnv.HOME = testHome;
  testEnv.USERPROFILE = testHome;
  testEnv.GIT_CONFIG_NOSYSTEM = "1";
  if (process.platform === "win32") {
    const drive = path.parse(testHome).root.replace(/[\\/]+$/, "");
    testEnv.HOMEDRIVE = drive;
    testEnv.HOMEPATH = testHome.slice(drive.length);
  }
  const res = spawnSync(process.execPath, testArgs, {
    cwd: rootDir,
    env: testEnv,
    stdio: "inherit",
  });
  status = res.status ?? 1;
} finally {
  if (testHome) {
    await fs.rm(testHome, { recursive: true, force: true }).catch(() => {});
  }
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}

process.exit(status);
