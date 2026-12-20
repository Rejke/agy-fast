import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ANTIGRAVITY_RULE_CAP_BYTES,
  SWARM_RULES_END_MARKER,
  SWARM_RULES_EXCLUDE_END,
  SWARM_RULES_EXCLUDE_START,
  SWARM_RULES_START_MARKER,
  cleanupTrackedSwarmRules,
  isSwarmRulesEnabled,
  renderWorkspaceSwarmRulesBlock,
  resolveSwarmCliCommand,
  stripMarkedBlock,
  syncWorkspaceSwarmRules,
  upsertMarkedBlock,
} from "../src/utils/swarm-rules.js";

const HOOK_SCRIPT = path.resolve(process.cwd(), "dist", "session-start.mjs");
const INSTALL_SCRIPT = path.resolve(process.cwd(), "scripts", "install.mjs");

function makeEnv(
  tmpRoot: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const home = path.join(tmpRoot, "home");
  const cacheDir = path.join(tmpRoot, "cache");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    AGY_FAST_CACHE_DIR: cacheDir,
    AGY_FAST_AUTO_UPDATE: "off",
  };
  delete env.GEMINI_HOME;
  delete env.PLUGIN_ROOT;
  delete env.AGY_PLUGIN_ROOT;
  delete env.AGY_FAST_SWARM_RULES;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

function gitStatusPorcelain(dir: string): string {
  return execFileSync("git", ["status", "--porcelain"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();
}

describe("swarm-rules workspace GEMINI.md injection", () => {
  it("upserts and strips marked blocks idempotently while preserving user content and CRLF", () => {
    const blockV1 = renderWorkspaceSwarmRulesBlock("agy-fast-mcp --cli");
    const blockV2 = renderWorkspaceSwarmRulesBlock('node "/opt/agy-fast/dist/mcp-server.mjs" --cli');

    // Fresh file
    const created = upsertMarkedBlock(null, blockV1);
    assert.equal(created.changed, true);
    assert.ok(created.content.includes(SWARM_RULES_START_MARKER));
    assert.ok(created.content.includes(SWARM_RULES_END_MARKER));

    // Re-applying identical block is a no-op
    const same = upsertMarkedBlock(created.content, blockV1);
    assert.equal(same.changed, false);
    assert.equal(same.content, created.content);

    // Existing CRLF user file
    const userCrlf = "# Team Rules\r\n\r\nKeep commits small.\r\n";
    const appended = upsertMarkedBlock(userCrlf, blockV1);
    assert.equal(appended.changed, true);
    assert.ok(appended.content.startsWith("# Team Rules\r\n\r\nKeep commits small.\r\n\r\n"));
    assert.ok(!appended.content.replace(/\r\n/g, "").includes("\n"));

    // Updating existing block replaces only inside markers
    const updated = upsertMarkedBlock(appended.content, blockV2);
    assert.equal(updated.changed, true);
    assert.ok(updated.content.includes('node "/opt/agy-fast/dist/mcp-server.mjs" --cli'));
    assert.ok(!updated.content.includes("agy-fast-mcp --cli"));
    assert.ok(updated.content.startsWith("# Team Rules\r\n\r\nKeep commits small.\r\n"));

    // Stripping restores user content cleanly
    const stripped = stripMarkedBlock(updated.content);
    assert.equal(stripped.removed, true);
    assert.equal(stripped.isEmpty, false);
    assert.equal(stripped.content, "# Team Rules\r\n\r\nKeep commits small.\r\n");

    // Stripping a file with only the marked block reports isEmpty
    const strippedOnly = stripMarkedBlock(created.content);
    assert.equal(strippedOnly.removed, true);
    assert.equal(strippedOnly.isEmpty, true);
    assert.equal(strippedOnly.content, "");
  });

  it("defaults to off and honors config.json and AGY_FAST_SWARM_RULES precedence", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-swarm-cfg-"));
    try {
      const env = makeEnv(tmp);
      await fs.mkdir(env.HOME!, { recursive: true });
      await fs.mkdir(env.AGY_FAST_CACHE_DIR!, { recursive: true });

      assert.equal(isSwarmRulesEnabled(env), false);

      await fs.writeFile(
        path.join(env.AGY_FAST_CACHE_DIR!, "config.json"),
        JSON.stringify({ swarmRules: true }),
        "utf8",
      );
      assert.equal(isSwarmRulesEnabled(env), true);
      assert.equal(isSwarmRulesEnabled({ ...env, AGY_FAST_SWARM_RULES: "off" }), false);

      await fs.writeFile(
        path.join(env.AGY_FAST_CACHE_DIR!, "config.json"),
        JSON.stringify({ swarmRules: false }),
        "utf8",
      );
      assert.equal(isSwarmRulesEnabled(env), false);
      assert.equal(isSwarmRulesEnabled({ ...env, AGY_FAST_SWARM_RULES: "on" }), true);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("resolves agy-fast-mcp from PATH when available and falls back to plugin dist path otherwise", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-swarm-cli-"));
    try {
      const fakeBin = path.join(tmp, "bin");
      const fakePlugin = path.join(tmp, "plugin");
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.mkdir(path.join(fakePlugin, "dist"), { recursive: true });

      const envNoShim = { ...process.env, PATH: fakeBin };
      const fallbackCmd = resolveSwarmCliCommand(fakePlugin, envNoShim);
      assert.match(fallbackCmd, /^node ".*\/dist\/mcp-server\.mjs" --cli$/);

      const shimName = process.platform === "win32" ? "agy-fast-mcp.cmd" : "agy-fast-mcp";
      const shimPath = path.join(fakeBin, shimName);
      await fs.writeFile(shimPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
      const shimCmd = resolveSwarmCliCommand(fakePlugin, envNoShim);
      assert.equal(shimCmd, "agy-fast-mcp --cli");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("creates git-excluded GEMINI.md in a git repo, skips tracked GEMINI.md, and cleans up cleanly", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-swarm-git-"));
    try {
      const env = makeEnv(tmp, { AGY_FAST_SWARM_RULES: "on" });
      await fs.mkdir(env.HOME!, { recursive: true });
      const pluginDir = path.join(tmp, "plugin");
      await fs.mkdir(path.join(pluginDir, "dist"), { recursive: true });

      // 1. Clean git repo without GEMINI.md -> creates GEMINI.md + .git/info/exclude, git status stays clean
      const repo1 = path.join(tmp, "repo-untracked");
      await fs.mkdir(repo1, { recursive: true });
      initGitRepo(repo1);
      const excludePath1 = path.join(repo1, ".git", "info", "exclude");
      await fs.mkdir(path.dirname(excludePath1), { recursive: true });
      await fs.writeFile(excludePath1, "# user exclude\n*.bak\n", "utf8");

      const res1 = await syncWorkspaceSwarmRules({ workspaceDir: repo1, pluginDir, env });
      assert.equal(res1.status, "created");
      assert.equal(res1.excludeUpdated, true);
      assert.equal(gitStatusPorcelain(repo1), "", "git status must stay clean after injection");

      const gemini1 = await fs.readFile(path.join(repo1, "GEMINI.md"), "utf8");
      assert.ok(gemini1.includes(SWARM_RULES_START_MARKER));
      const excludeText1 = await fs.readFile(excludePath1, "utf8");
      assert.ok(excludeText1.includes("*.bak"));
      assert.ok(excludeText1.includes(SWARM_RULES_EXCLUDE_START));
      assert.ok(excludeText1.includes("/GEMINI.md"));

      // Second run is a fast-path no-op
      const res1Again = await syncWorkspaceSwarmRules({ workspaceDir: repo1, pluginDir, env });
      assert.equal(res1Again.status, "unchanged");

      // 2. Git repo with a TRACKED GEMINI.md -> skipped so git tree is never dirtied
      const repo2 = path.join(tmp, "repo-tracked");
      await fs.mkdir(repo2, { recursive: true });
      initGitRepo(repo2);
      const trackedGemini = path.join(repo2, "GEMINI.md");
      await fs.writeFile(trackedGemini, "# Repo Tracked Rules\n", "utf8");
      execFileSync("git", ["add", "GEMINI.md"], { cwd: repo2 });
      execFileSync("git", ["commit", "-q", "-m", "add tracked GEMINI.md"], { cwd: repo2 });

      const res2 = await syncWorkspaceSwarmRules({ workspaceDir: repo2, pluginDir, env });
      assert.equal(res2.status, "skipped-tracked");
      assert.equal(await fs.readFile(trackedGemini, "utf8"), "# Repo Tracked Rules\n");
      assert.equal(gitStatusPorcelain(repo2), "");

      // 3. Non-git workspace where user later appends their own notes -> cleanup strips only block, keeps file
      const wsUserNotes = path.join(tmp, "umbrella-ws");
      await fs.mkdir(wsUserNotes, { recursive: true });
      const res3 = await syncWorkspaceSwarmRules({ workspaceDir: wsUserNotes, pluginDir, env });
      assert.equal(res3.status, "created");
      await fs.appendFile(path.join(wsUserNotes, "GEMINI.md"), "\n# My Custom Note\n", "utf8");

      // Cleanup deletes repo1/GEMINI.md + exclude block, and strips only block from umbrella-ws/GEMINI.md
      const cleaned = await cleanupTrackedSwarmRules(env);
      assert.equal(cleaned.deletedFiles, 1);
      assert.equal(cleaned.cleanedFiles, 1);
      assert.equal(cleaned.cleanedExcludes, 1);
      assert.equal(cleaned.remainingEntries, 0);

      await assert.rejects(() => fs.stat(path.join(repo1, "GEMINI.md")));
      const excludeAfter = await fs.readFile(excludePath1, "utf8");
      assert.ok(excludeAfter.includes("*.bak"));
      assert.ok(!excludeAfter.includes(SWARM_RULES_EXCLUDE_START));
      assert.ok(!excludeAfter.includes(SWARM_RULES_EXCLUDE_END));

      const wsUserAfter = await fs.readFile(path.join(wsUserNotes, "GEMINI.md"), "utf8");
      assert.equal(wsUserAfter, "# My Custom Note\n");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("enforces safety guards for unsafe dirs, symlinks, binary files, and 24 KB rule cap", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-swarm-guards-"));
    try {
      const env = makeEnv(tmp, { AGY_FAST_SWARM_RULES: "on" });
      await fs.mkdir(env.HOME!, { recursive: true });
      const pluginDir = path.join(env.HOME!, ".gemini", "config", "plugins", "agy-fast");
      await fs.mkdir(path.join(pluginDir, "dist"), { recursive: true });
      await fs.writeFile(path.join(pluginDir, "plugin.json"), '{"name":"agy-fast"}\n', "utf8");

      // Rejects $HOME, pluginDir, and ~/.gemini subdirs
      assert.equal(
        (await syncWorkspaceSwarmRules({ workspaceDir: env.HOME!, pluginDir, env })).status,
        "skipped-unsafe",
      );
      assert.equal(
        (await syncWorkspaceSwarmRules({ workspaceDir: pluginDir, pluginDir, env })).status,
        "skipped-unsafe",
      );
      const brainDir = path.join(env.HOME!, ".gemini", "antigravity-cli", "brain");
      await fs.mkdir(brainDir, { recursive: true });
      assert.equal(
        (await syncWorkspaceSwarmRules({ workspaceDir: brainDir, pluginDir, env })).status,
        "skipped-unsafe",
      );

      // Rejects symlink GEMINI.md
      if (process.platform !== "win32") {
        const wsLink = path.join(tmp, "ws-symlink");
        const outsideTarget = path.join(tmp, "outside.md");
        await fs.mkdir(wsLink, { recursive: true });
        await fs.writeFile(outsideTarget, "SECRET\n", "utf8");
        await fs.symlink(outsideTarget, path.join(wsLink, "GEMINI.md"));
        const resLink = await syncWorkspaceSwarmRules({ workspaceDir: wsLink, pluginDir, env });
        assert.equal(resLink.status, "skipped-symlink");
        assert.equal(await fs.readFile(outsideTarget, "utf8"), "SECRET\n");
      }

      // Rejects UTF-16 BOM / binary GEMINI.md
      const wsBin = path.join(tmp, "ws-binary");
      await fs.mkdir(wsBin, { recursive: true });
      await fs.writeFile(path.join(wsBin, "GEMINI.md"), Buffer.from([0xff, 0xfe, 0x41, 0x00]));
      const resBin = await syncWorkspaceSwarmRules({ workspaceDir: wsBin, pluginDir, env });
      assert.equal(resBin.status, "skipped-binary");

      // Rejects existing GEMINI.md near 24 KB rule cap
      const wsBig = path.join(tmp, "ws-big");
      await fs.mkdir(wsBig, { recursive: true });
      const bigContent = "a".repeat(ANTIGRAVITY_RULE_CAP_BYTES - 100);
      await fs.writeFile(path.join(wsBig, "GEMINI.md"), bigContent, "utf8");
      const resBig = await syncWorkspaceSwarmRules({ workspaceDir: wsBig, pluginDir, env });
      assert.equal(resBig.status, "skipped-size-cap");
      assert.equal(await fs.readFile(path.join(wsBig, "GEMINI.md"), "utf8"), bigContent);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("integrates end-to-end across install/config/doctor/SessionStart/uninstall", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-swarm-e2e-"));
    try {
      const env = makeEnv(tmp);
      await fs.mkdir(env.HOME!, { recursive: true });
      const targetDir = path.join(tmp, "installed-plugin");
      const repoWs = path.join(tmp, "demo-repo");
      await fs.mkdir(repoWs, { recursive: true });
      initGitRepo(repoWs);
      await fs.writeFile(path.join(repoWs, "README.md"), "# Demo\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: repoWs });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoWs });

      // 1. Install with --swarm-rules on
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--target", targetDir, "--swarm-rules", "on", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );

      // Verify doctor did NOT inject GEMINI.md into the plugin directory itself
      await assert.rejects(() => fs.stat(path.join(targetDir, "GEMINI.md")));

      const cfgJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--target", targetDir, "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.equal(cfgJson.effective.swarmRules, true);

      // 2. Subagent SessionStart must NOT inject GEMINI.md
      const subRes = spawnSync(process.execPath, [HOOK_SCRIPT], {
        input: JSON.stringify({
          cwd: repoWs,
          conversationId: "sub-1",
          rootConversationId: "root-1",
        }),
        env: { ...env, PLUGIN_ROOT: targetDir },
        encoding: "utf8",
      });
      assert.equal(subRes.status, 0);
      await assert.rejects(() => fs.stat(path.join(repoWs, "GEMINI.md")));

      // 3. Main session SessionStart injects GEMINI.md + .git/info/exclude cleanly
      const mainRes = spawnSync(process.execPath, [HOOK_SCRIPT], {
        input: JSON.stringify({
          cwd: repoWs,
          conversationId: "root-1",
          rootConversationId: "root-1",
        }),
        env: { ...env, PLUGIN_ROOT: targetDir },
        encoding: "utf8",
      });
      assert.equal(mainRes.status, 0);
      const parsedOut = JSON.parse(mainRes.stdout);
      assert.ok(Array.isArray(parsedOut.injectSteps));

      const injected = await fs.readFile(path.join(repoWs, "GEMINI.md"), "utf8");
      assert.ok(injected.includes(SWARM_RULES_START_MARKER));
      assert.equal(gitStatusPorcelain(repoWs), "");

      // 4. doctor --json reports activeCount === 1
      const docJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--target", targetDir, "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.equal(docJson.ok, true);
      assert.equal(docJson.swarmRules.enabled, true);
      assert.equal(docJson.swarmRules.activeCount, 1);

      // 5. Rejects invalid --swarm-rules value and --reset + --swarm-rules
      const badVal = spawnSync(process.execPath, [INSTALL_SCRIPT, "config", "--swarm-rules", "maybe"], {
        env,
        encoding: "utf8",
      });
      assert.notEqual(badVal.status, 0);
      assert.match(badVal.stderr, /Invalid value after --swarm-rules/);

      const badReset = spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--reset", "--swarm-rules", "on"],
        { env, encoding: "utf8" },
      );
      assert.notEqual(badReset.status, 0);
      assert.match(badReset.stderr, /--reset cannot be combined/);

      // 6. config --swarm-rules off cleans up GEMINI.md & .git/info/exclude
      const offJson = JSON.parse(
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "config", "--target", targetDir, "--swarm-rules", "off", "--json"],
          { env, encoding: "utf8" },
        ),
      );
      assert.equal(offJson.effective.swarmRules, false);
      assert.match(offJson.swarmRulesCleanupNote, /1 deleted/);
      await assert.rejects(() => fs.stat(path.join(repoWs, "GEMINI.md")));
      assert.equal(gitStatusPorcelain(repoWs), "");

      // 7. Re-enable, inject again, then verify uninstall also cleans up
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--target", targetDir, "--swarm-rules", "on"],
        { env, encoding: "utf8" },
      );
      const mainRes2 = spawnSync(process.execPath, [HOOK_SCRIPT], {
        input: JSON.stringify({ cwd: repoWs }),
        env: { ...env, PLUGIN_ROOT: targetDir },
        encoding: "utf8",
      });
      assert.equal(mainRes2.status, 0);
      assert.ok((await fs.stat(path.join(repoWs, "GEMINI.md"))).isFile());

      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "uninstall", "--target", targetDir, "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      await assert.rejects(() => fs.stat(path.join(repoWs, "GEMINI.md")));
      assert.equal(gitStatusPorcelain(repoWs), "");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
