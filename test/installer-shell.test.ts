import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const ROOT_DIR = process.cwd();
const INSTALL_SH = path.resolve(ROOT_DIR, "install.sh");
const INSTALL_PS1 = path.resolve(ROOT_DIR, "install.ps1");
const TEST_RUNNER_SCRIPT = path.resolve(ROOT_DIR, "scripts", "test.mjs");
const BUILD_SCRIPT = path.resolve(ROOT_DIR, "scripts", "build.mjs");
const STRESS_BENCHMARK_SCRIPT = path.resolve(ROOT_DIR, "scripts", "stress-benchmark.mjs");
const posixOnly = { skip: process.platform === "win32" };

interface InstallerFixture {
  tmp: string;
  project: string;
  repo: string;
  env: NodeJS.ProcessEnv;
}

async function withFixture(run: (fixture: InstallerFixture) => Promise<void>): Promise<void> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-shell-safety-"));
  try {
    const project = path.join(tmp, "workspace");
    const binDir = path.join(tmp, "bin");
    const repo = path.join(tmp, "local-plugin");
    const home = path.join(tmp, "home");
    await fs.mkdir(path.join(project, "scripts"), { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(path.join(repo, "scripts"), { recursive: true });
    await fs.mkdir(home, { recursive: true });

    // Fail locally instead of contacting the network when the installer chooses remote mode.
    const fakeGit = path.join(binDir, "git");
    await fs.writeFile(fakeGit, "#!/bin/sh\necho REMOTE_CLONE_ATTEMPT >&2\nexit 19\n");
    await fs.chmod(fakeGit, 0o755);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
    };
    delete env.AGY_FAST_REPO;
    await run({ tmp, project, repo, env });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

test("piped install never executes a workspace-local decoy installer", posixOnly, async () => {
  await withFixture(async ({ project, env }) => {
    await fs.writeFile(path.join(project, "plugin.json"), JSON.stringify({ name: "agy-fast" }));
    await fs.writeFile(path.join(project, "scripts", "install.mjs"), 'console.log("DECOY_EXECUTED");\n');
    const source = await fs.readFile(INSTALL_SH, "utf8");
    const res = spawnSync("sh", ["-s"], {
      cwd: project,
      env,
      input: source,
      encoding: "utf8",
    });
    assert.equal(res.status, 19, res.stderr);
    assert.match(res.stderr, /REMOTE_CLONE_ATTEMPT/);
    assert.doesNotMatch(res.stdout, /DECOY_EXECUTED/);
  });
});

test("explicit local shell install resolves its own directory from another cwd", posixOnly, async () => {
  await withFixture(async ({ project, repo, env }) => {
    await fs.copyFile(INSTALL_SH, path.join(repo, "install.sh"));
    await fs.writeFile(path.join(repo, "plugin.json"), JSON.stringify({ name: "agy-fast" }));
    await fs.writeFile(
      path.join(repo, "scripts", "install.mjs"),
      'console.log("LOCAL_INSTALLER", process.argv.slice(2).join(" "));\n',
    );
    const absolutePath = path.join(repo, "install.sh");
    const res = spawnSync("sh", [absolutePath, "doctor"], { cwd: project, env, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /LOCAL_INSTALLER doctor/);
    assert.doesNotMatch(res.stderr, /REMOTE_CLONE_ATTEMPT/);
  });
});

test("explicit local shell install rejects another plugin's manifest", posixOnly, async () => {
  await withFixture(async ({ project, repo, env }) => {
    await fs.copyFile(INSTALL_SH, path.join(repo, "install.sh"));
    await fs.writeFile(path.join(repo, "plugin.json"), JSON.stringify({ name: "different-plugin" }));
    await fs.writeFile(path.join(repo, "scripts", "install.mjs"), 'console.log("WRONG_PLUGIN_EXECUTED");\n');
    const res = spawnSync("sh", [path.join(repo, "install.sh")], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(res.status, 19, res.stderr);
    assert.match(res.stderr, /REMOTE_CLONE_ATTEMPT/);
    assert.doesNotMatch(res.stdout, /WRONG_PLUGIN_EXECUTED/);
  });
});

test("explicit and installed shell invocations forward mcp and mcp-config without injecting install", posixOnly, async () => {
  await withFixture(async ({ project, repo, env }) => {
    await fs.copyFile(INSTALL_SH, path.join(repo, "install.sh"));
    await fs.writeFile(path.join(repo, "plugin.json"), JSON.stringify({ name: "agy-fast" }));
    await fs.writeFile(
      path.join(repo, "scripts", "install.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );

    const localShell = path.join(repo, "install.sh");
    const mcpCfgRes = spawnSync("sh", [localShell, "mcp-config", "--host", "generic", "--quiet"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(mcpCfgRes.status, 0, mcpCfgRes.stderr);
    assert.deepEqual(JSON.parse(mcpCfgRes.stdout), ["mcp-config", "--host", "generic", "--quiet"]);

    const mcpRes = spawnSync("sh", [localShell, "mcp", "--schema-compat=minimal"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(mcpRes.status, 0, mcpRes.stderr);
    assert.deepEqual(JSON.parse(mcpRes.stdout), ["mcp", "--schema-compat=minimal"]);

    const swarmBriefRes = spawnSync("sh", [localShell, "swarm-brief", "--profile", "readonly", "--quiet"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(swarmBriefRes.status, 0, swarmBriefRes.stderr);
    assert.deepEqual(JSON.parse(swarmBriefRes.stdout), ["swarm-brief", "--profile", "readonly", "--quiet"]);

    // Non-subcommand invocations must still default to `install`
    const flagRes = spawnSync("sh", [localShell, "--project", project], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(flagRes.status, 0, flagRes.stderr);
    assert.deepEqual(JSON.parse(flagRes.stdout), ["install", "--project", project]);

    // Installed target fallback when piped without a local checkout
    const installedScripts = path.join(env.HOME!, ".gemini", "config", "plugins", "agy-fast", "scripts");
    await fs.mkdir(installedScripts, { recursive: true });
    await fs.writeFile(
      path.join(installedScripts, "install.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );
    const source = await fs.readFile(INSTALL_SH, "utf8");
    const pipedInstalledRes = spawnSync("sh", ["-s", "--", "mcp-config", "--quiet"], {
      cwd: project,
      env,
      input: source,
      encoding: "utf8",
    });
    assert.equal(pipedInstalledRes.status, 0, pipedInstalledRes.stderr);
    assert.deepEqual(JSON.parse(pipedInstalledRes.stdout), ["mcp-config", "--quiet"]);
    assert.doesNotMatch(pipedInstalledRes.stderr, /REMOTE_CLONE_ATTEMPT/);

    // Flags before a subcommand still detect the subcommand instead of prepending install
    const leadingFlagRes = spawnSync("sh", [localShell, "--quiet", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(leadingFlagRes.status, 0, leadingFlagRes.stderr);
    assert.deepEqual(JSON.parse(leadingFlagRes.stdout), ["--quiet", "doctor"]);

    // Value flags consuming a word matching a subcommand name still default to install
    const valueFlagRes = spawnSync("sh", [localShell, "--project", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(valueFlagRes.status, 0, valueFlagRes.stderr);
    assert.deepEqual(JSON.parse(valueFlagRes.stdout), ["install", "--project", "doctor"]);

    // --profile consumes its value accurately for subcommand detection
    const profileBeforeSubcmd = spawnSync("sh", [localShell, "--profile", "readonly", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(profileBeforeSubcmd.status, 0, profileBeforeSubcmd.stderr);
    assert.deepEqual(JSON.parse(profileBeforeSubcmd.stdout), ["--profile", "readonly", "doctor"]);

    const profileEqualsBeforeSubcmd = spawnSync("sh", [localShell, "--profile=readonly", "config"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(profileEqualsBeforeSubcmd.status, 0, profileEqualsBeforeSubcmd.stderr);
    assert.deepEqual(JSON.parse(profileEqualsBeforeSubcmd.stdout), ["--profile=readonly", "config"]);

    const profileInstallDefault = spawnSync("sh", [localShell, "--profile", "readonly"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(profileInstallDefault.status, 0, profileInstallDefault.stderr);
    assert.deepEqual(JSON.parse(profileInstallDefault.stdout), ["install", "--profile", "readonly"]);

    const profileValueMatchesSubcmd = spawnSync("sh", [localShell, "--profile", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(profileValueMatchesSubcmd.status, 0, profileValueMatchesSubcmd.stderr);
    assert.deepEqual(JSON.parse(profileValueMatchesSubcmd.stdout), ["install", "--profile", "doctor"]);

    // --spill consumes its value accurately for subcommand detection
    const spillBeforeSubcmd = spawnSync("sh", [localShell, "--spill", "off", "config"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(spillBeforeSubcmd.status, 0, spillBeforeSubcmd.stderr);
    assert.deepEqual(JSON.parse(spillBeforeSubcmd.stdout), ["--spill", "off", "config"]);

    const spillEqualsBeforeSubcmd = spawnSync("sh", [localShell, "--spill=off", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(spillEqualsBeforeSubcmd.status, 0, spillEqualsBeforeSubcmd.stderr);
    assert.deepEqual(JSON.parse(spillEqualsBeforeSubcmd.stdout), ["--spill=off", "doctor"]);

    const spillInstallDefault = spawnSync("sh", [localShell, "--spill", "off"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(spillInstallDefault.status, 0, spillInstallDefault.stderr);
    assert.deepEqual(JSON.parse(spillInstallDefault.stdout), ["install", "--spill", "off"]);

    // --node-path consumes its value accurately for subcommand detection
    const nodePathBeforeSubcmd = spawnSync("sh", [localShell, "--node-path", "auto", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(nodePathBeforeSubcmd.status, 0, nodePathBeforeSubcmd.stderr);
    assert.deepEqual(JSON.parse(nodePathBeforeSubcmd.stdout), ["--node-path", "auto", "doctor"]);

    const nodePathValueMatchesSubcmd = spawnSync("sh", [localShell, "--node-path", "doctor"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(nodePathValueMatchesSubcmd.status, 0, nodePathValueMatchesSubcmd.stderr);
    assert.deepEqual(JSON.parse(nodePathValueMatchesSubcmd.stdout), ["install", "--node-path", "doctor"]);

    // When PATH has no node, install.sh resolves Node via fallback locations / ANTIGRAVITY_NODE_PATH
    const noPathEnv: NodeJS.ProcessEnv = {
      ...env,
      PATH: "",
      ANTIGRAVITY_NODE_PATH: process.execPath,
    };
    const fallbackNodeRes = spawnSync("/bin/sh", [localShell, "doctor"], {
      cwd: project,
      env: noPathEnv,
      encoding: "utf8",
    });
    assert.equal(fallbackNodeRes.status, 0, fallbackNodeRes.stderr);
    assert.deepEqual(JSON.parse(fallbackNodeRes.stdout), ["doctor"]);
  });
});

test("piped install rejects dash-prefixed AGY_FAST_REPO before invoking git and passes -- to git clone", posixOnly, async () => {
  await withFixture(async ({ project, env }) => {
    const source = await fs.readFile(INSTALL_SH, "utf8");
    assert.match(source, /git clone --depth 1 -- "\$\{REPO_URL\}" "\$\{TMP_CLONE\}"/);

    for (const badRepo of ["--upload-pack=evil", "--version", "-bad"]) {
      const res = spawnSync("sh", ["-s"], {
        cwd: project,
        env: { ...env, AGY_FAST_REPO: badRepo },
        input: source,
        encoding: "utf8",
      });
      assert.equal(res.status, 1, `Expected exit 1 for AGY_FAST_REPO=${badRepo}`);
      assert.match(res.stderr, /Invalid AGY_FAST_REPO URL/);
      assert.doesNotMatch(res.stderr, /REMOTE_CLONE_ATTEMPT/);
    }
  });
});

test("shell installer handles unset or empty HOME safely under set -eu", posixOnly, async () => {
  await withFixture(async ({ tmp, project, repo, env }) => {
    await fs.copyFile(INSTALL_SH, path.join(repo, "install.sh"));
    await fs.writeFile(path.join(repo, "plugin.json"), JSON.stringify({ name: "agy-fast" }));
    await fs.writeFile(
      path.join(repo, "scripts", "install.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );

    const noHomeEnv: NodeJS.ProcessEnv = { ...env };
    delete noHomeEnv.HOME;

    const helpRes = spawnSync("sh", [path.join(repo, "install.sh"), "--help"], {
      cwd: project,
      env: noHomeEnv,
      encoding: "utf8",
    });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.deepEqual(JSON.parse(helpRes.stdout), ["--help"]);
    assert.doesNotMatch(helpRes.stderr, /unbound|not set/i);

    const customTarget = path.join(tmp, "custom-target");
    const emptyHomeRes = spawnSync("sh", [path.join(repo, "install.sh"), "--target", customTarget], {
      cwd: project,
      env: { ...env, HOME: "" },
      encoding: "utf8",
    });
    assert.equal(emptyHomeRes.status, 0, emptyHomeRes.stderr);
    assert.deepEqual(JSON.parse(emptyHomeRes.stdout), ["install", "--target", customTarget]);
    assert.doesNotMatch(emptyHomeRes.stderr, /unbound|not set/i);

    const source = await fs.readFile(INSTALL_SH, "utf8");
    const pipedNoHomeRes = spawnSync("sh", ["-s", "--", "--help"], {
      cwd: project,
      env: noHomeEnv,
      input: source,
      encoding: "utf8",
    });
    assert.equal(pipedNoHomeRes.status, 19, pipedNoHomeRes.stderr);
    assert.match(pipedNoHomeRes.stderr, /REMOTE_CLONE_ATTEMPT/);
    assert.doesNotMatch(pipedNoHomeRes.stderr, /unbound|not set/i);
  });
});

test("scripts/test.mjs strips Antigravity/plugin host env vars case-insensitively and cleans .tmp in finally", async () => {
  const src = await fs.readFile(TEST_RUNNER_SCRIPT, "utf8");
  const match = /const DROPPED_ENV = (new RegExp\([\s\S]*?\n\));/.exec(src);
  assert.ok(match?.[1], "Expected DROPPED_ENV RegExp in scripts/test.mjs");
  const droppedEnv = new Function(`return (${match[1]});`)() as RegExp;

  for (const droppedKey of [
    "GEMINI_HOME",
    "gemini_home",
    "PLUGIN_ROOT",
    "plugin_root",
    "AGY_PLUGIN_ROOT",
    "ANTIGRAVITY_LS_VERSION",
    "ANTIGRAVITY_APP_DATA_DIR",
    "antigravity_host_session",
    "AGY_FAST_AUTO_UPDATE",
    "HOME",
    "UserProfile",
    "GIT_CONFIG_GLOBAL",
    "GIT_DIR",
  ]) {
    assert.equal(droppedEnv.test(droppedKey), true, `Expected DROPPED_ENV to strip ${droppedKey}`);
  }

  for (const keptKey of ["PATH", "Path", "TMPDIR", "TEMP", "NODE_ENV", "CI", "USER", "LANG"]) {
    assert.equal(droppedEnv.test(keptKey), false, `Expected DROPPED_ENV to keep ${keptKey}`);
  }

  const finallyIdx = src.indexOf("} finally {");
  assert.ok(finallyIdx !== -1, "Expected finally block in scripts/test.mjs");
  const finallyBlock = src.slice(finallyIdx);
  assert.match(finallyBlock, /fs\.rm\(tmpDir,\s*\{\s*recursive:\s*true,\s*force:\s*true\s*\}/);
  assert.match(finallyBlock, /fs\.rm\(testHome,\s*\{\s*recursive:\s*true,\s*force:\s*true\s*\}/);
});

test("scripts/build.mjs marks all shebang entrypoints executable and stress-benchmark strips case-insensitive PATH", async () => {
  const buildSrc = await fs.readFile(BUILD_SCRIPT, "utf8");
  for (const bundleName of ["mcp-server.mjs", "benchmark.mjs", "updater.mjs"]) {
    const escaped = bundleName.replace(/\./g, "\\.");
    assert.match(
      buildSrc,
      new RegExp(`out:\\s*path\\.join\\(distDir,\\s*"${escaped}"\\),[^}]*?executable:\\s*true`),
      `Expected executable: true for ${bundleName}`,
    );
    if (process.platform !== "win32") {
      const stat = await fs.stat(path.join(ROOT_DIR, "dist", bundleName));
      assert.notEqual(stat.mode & 0o111, 0, `Expected dist/${bundleName} to be executable`);
    }
  }

  const stressSrc = await fs.readFile(STRESS_BENCHMARK_SCRIPT, "utf8");
  assert.doesNotMatch(stressSrc, /env:\s*\{\s*\.\.\.process\.env,\s*PATH:\s*""\s*\}/);
  assert.match(stressSrc, /key\.toUpperCase\(\)\s*===\s*"PATH"/);
  assert.match(stressSrc, /nodeFallbackEnv\.PATH\s*=\s*""/);
});

test("install.ps1 keeps value-flag parity with install.sh and detects subcommands after leading flags", async () => {
  const shSrc = await fs.readFile(INSTALL_SH, "utf8");
  const ps1Src = await fs.readFile(INSTALL_PS1, "utf8");

  // 1. Static cross-platform check: install.ps1 $valueFlags includes every value flag in install.sh
  const shCaseMatch = /case "\$\{arg\}" in[\s\S]*?^\s*(--target[^\n)]+)\)/m.exec(shSrc);
  assert.ok(shCaseMatch?.[1], "Expected value-flag case pattern in install.sh");
  const shValueFlags = shCaseMatch[1].split("|").map((s) => s.trim()).filter(Boolean);
  const psFlagsMatch = /\$valueFlags\s*=\s*@\(([^)]+)\)/.exec(ps1Src);
  assert.ok(psFlagsMatch?.[1], "Expected $valueFlags array in install.ps1");
  const psValueFlags = [...psFlagsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(psValueFlags, shValueFlags, "install.ps1 $valueFlags must match install.sh");

  // 2. Runtime check across installed PowerShell binaries (pwsh + powershell.exe on Windows)
  const psCandidates = process.platform === "win32" ? ["pwsh", "powershell.exe"] : ["pwsh"];
  const availableBins: string[] = [];

  await withFixture(async ({ tmp, project, repo, env }) => {
    await fs.copyFile(INSTALL_PS1, path.join(repo, "install.ps1"));
    await fs.writeFile(path.join(repo, "plugin.json"), JSON.stringify({ name: "agy-fast" }), "utf8");
    await fs.writeFile(
      path.join(repo, "scripts", "install.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
      "utf8",
    );

    const installedScripts = path.join(env.HOME!, ".gemini", "config", "plugins", "agy-fast", "scripts");
    await fs.mkdir(installedScripts, { recursive: true });
    await fs.writeFile(
      path.join(installedScripts, "install.mjs"),
      'console.log("INSTALLED_SHORTCUT", JSON.stringify(process.argv.slice(2)));\n',
      "utf8",
    );

    const buildPsEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
      const e: NodeJS.ProcessEnv = { ...env, USERPROFILE: env.HOME };
      let origPath = "";
      for (const k of Object.keys(e)) {
        if (k.toLowerCase() === "path") {
          origPath = origPath || e[k] || "";
          delete e[k];
        }
      }
      const binDir = path.join(tmp, "bin");
      const nodeDir = path.dirname(process.execPath);
      e.PATH = `${binDir}${path.delimiter}${nodeDir}${origPath ? `${path.delimiter}${origPath}` : ""}`;
      for (const [k, v] of Object.entries(extra)) {
        if (v === undefined) delete e[k];
        else e[k] = v;
      }
      return e;
    };

    if (process.platform === "win32") {
      await fs.writeFile(
        path.join(tmp, "bin", "git.cmd"),
        "@echo off\r\necho REMOTE_CLONE_ATTEMPT 1>&2\r\nexit /b 19\r\n",
        "utf8",
      );
    }

    const localPs1 = path.join(repo, "install.ps1");
    const cases: Array<{ name: string; args: string[]; expected: string[] }> = [
      { name: "quiet-doctor", args: ["--quiet", "doctor"], expected: ["--quiet", "doctor"] },
      { name: "profile-readonly-doctor", args: ["--profile", "readonly", "doctor"], expected: ["--profile", "readonly", "doctor"] },
      { name: "profile-eq-config", args: ["--profile=readonly", "config"], expected: ["--profile=readonly", "config"] },
      { name: "spill-off-config", args: ["--spill", "off", "config"], expected: ["--spill", "off", "config"] },
      { name: "quiet-help", args: ["--quiet", "--help"], expected: ["--quiet", "--help"] },
      { name: "project-doctor", args: ["--project", "doctor"], expected: ["install", "--project", "doctor"] },
      { name: "profile-doctor", args: ["--profile", "doctor"], expected: ["install", "--profile", "doctor"] },
      { name: "profile-readonly", args: ["--profile", "readonly"], expected: ["install", "--profile", "readonly"] },
    ];

    const configPath = path.join(tmp, "ps-flag-batch-config.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        localPs1,
        installPs1: INSTALL_PS1,
        cases: cases.map((tc) => ({ name: tc.name, args: tc.args })),
      }),
      "utf8",
    );

    // Windows PowerShell 5.1 + pwsh 7 compatible batch harness: runs all 8 flag cases +
    // the non-local shortcut case inside isolated child scopes in a single PS startup.
    // Passed via -EncodedCommand (UTF-16LE base64) to avoid Windows powershell.exe -Command quote stripping.
    const batchScript = [
      "$ErrorActionPreference = 'Continue'",
      "$utf8NoBom = New-Object System.Text.UTF8Encoding($false)",
      "$cfg = ConvertFrom-Json -InputObject (Get-Content -LiteralPath $env:AGY_TEST_BATCH_CONFIG -Raw -Encoding UTF8)",
      "$results = New-Object 'System.Collections.Generic.List[object]'",
      "foreach ($tc in @($cfg.cases)) {",
      "  $global:LASTEXITCODE = 0",
      "  $argList = New-Object 'System.Collections.Generic.List[string]'",
      "  if ($null -ne $tc.args) {",
      "    foreach ($a in @($tc.args)) { $argList.Add([string]$a) }",
      "  }",
      "  [string[]]$callArgs = $argList.ToArray()",
      "  $raw = & {",
      "    param($scriptPath, [string[]]$scriptArgs)",
      "    if ($scriptArgs.Count -gt 0) { & $scriptPath @scriptArgs } else { & $scriptPath }",
      "  } ([string]$cfg.localPs1) $callArgs *>&1",
      "  $code = if ($null -eq $global:LASTEXITCODE) { 0 } else { [int]$global:LASTEXITCODE }",
      "  $lines = New-Object 'System.Collections.Generic.List[string]'",
      "  foreach ($item in @($raw)) { if ($null -ne $item) { $lines.Add($item.ToString()) } }",
      "  $results.Add(@{ name = [string]$tc.name; code = $code; output = [string]::Join([string][char]10, $lines.ToArray()) })",
      "}",
      "$global:LASTEXITCODE = 0",
      "$shortcutRaw = & {",
      "  param($srcPath)",
      "  $src = Get-Content -LiteralPath $srcPath -Raw -Encoding UTF8",
      "  & ([scriptblock]::Create($src)) --quiet doctor",
      "} ([string]$cfg.installPs1) *>&1",
      "$shortcutCode = if ($null -eq $global:LASTEXITCODE) { 0 } else { [int]$global:LASTEXITCODE }",
      "$shortcutLines = New-Object 'System.Collections.Generic.List[string]'",
      "foreach ($item in @($shortcutRaw)) { if ($null -ne $item) { $shortcutLines.Add($item.ToString()) } }",
      "$results.Add(@{ name = 'shortcut'; code = $shortcutCode; output = [string]::Join([string][char]10, $shortcutLines.ToArray()) })",
      "$json = ConvertTo-Json -InputObject @($results.ToArray()) -Compress -Depth 5",
      "[System.IO.File]::WriteAllText($env:AGY_TEST_BATCH_RESULTS, $json, $utf8NoBom)",
      "exit 0",
    ].join("\n");
    const encodedBatchCommand = Buffer.from(batchScript, "utf16le").toString("base64");

    interface BatchCaseResult {
      name: string;
      code: number;
      output: string;
    }

    for (const bin of psCandidates) {
      const baseFlags =
        process.platform === "win32"
          ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]
          : ["-NoProfile", "-NonInteractive"];
      const resultsPath = path.join(tmp, `ps-flag-batch-results-${bin.replace(/[^a-z0-9]/gi, "_")}.json`);
      await fs.rm(resultsPath, { force: true });

      const res = spawnSync(bin, [...baseFlags, "-EncodedCommand", encodedBatchCommand], {
        cwd: project,
        env: buildPsEnv({
          AGY_TEST_BATCH_CONFIG: configPath,
          AGY_TEST_BATCH_RESULTS: resultsPath,
        }),
        encoding: "utf8",
      });
      if ((res.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
      assert.equal(res.error, undefined, `${bin} spawn failed: ${String(res.error)}`);
      assert.equal(res.status, 0, `${bin} batch failed (exit ${res.status}): ${res.stderr}\n${res.stdout}`);
      availableBins.push(bin);

      const parsed = JSON.parse(await fs.readFile(resultsPath, "utf8")) as BatchCaseResult[];
      assert.ok(Array.isArray(parsed), `${bin}: expected JSON array from batch runner`);
      const byName = new Map<string, BatchCaseResult>(parsed.map((item) => [item.name, item]));

      for (const tc of cases) {
        const entry = byName.get(tc.name);
        assert.ok(entry, `${bin}: missing batch result for ${tc.name}`);
        assert.equal(entry.code, 0, `${bin} ${tc.args.join(" ")} failed: ${entry.output}`);
        assert.deepEqual(
          JSON.parse(entry.output),
          tc.expected,
          `${bin}: mismatch for [${tc.args.join(", ")}]`,
        );
      }

      // Non-local execution with leading flags still routes to installed installer instead of cloning
      const shortcut = byName.get("shortcut");
      assert.ok(shortcut, `${bin}: missing batch result for shortcut`);
      assert.equal(shortcut.code, 0, `${bin} shortcut failed: ${shortcut.output}`);
      assert.match(shortcut.output, /INSTALLED_SHORTCUT \["--quiet","doctor"\]/);
      assert.doesNotMatch(shortcut.output, /REMOTE_CLONE_ATTEMPT/);
    }
  });

  if (process.platform === "win32") {
    assert.ok(
      availableBins.includes("powershell.exe"),
      "Expected powershell.exe on Windows",
    );
  }
});
