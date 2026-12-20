import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  extractSessionStartNodeArgs,
  isElectronNodeProcess,
  isEphemeralNodePath,
  parseNodePathPreference,
  renderSessionStartHookCommand,
  resolveAutoNodeCommand,
  resolveNodeCommandForPlugin,
} from "../src/utils/node-path.js";

const INSTALL_SCRIPT = path.resolve(process.cwd(), "scripts", "install.mjs");
const IS_WIN = process.platform === "win32";

interface InstallerNodeHelpers {
  extractPinnedHookNodePath: (cmd: string) => string | null;
  extractSessionStartNodeArgs: (cmd: string) => string | null;
  renderSessionStartHookCommand: (
    nodeArgs: string,
    nodeCommand: string,
    platform?: NodeJS.Platform,
  ) => string;
  resolveNodeCommandForPlugin: (opts?: Record<string, unknown>) => {
    command: string;
    source: string;
  };
}

describe("node-path resolution and hook rendering", () => {
  let tmpRoot: string;
  let installerHelpers: InstallerNodeHelpers;

  before(async () => {
    tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-nodepath-")));
    installerHelpers = (await import(pathToFileURL(INSTALL_SCRIPT).href)) as InstallerNodeHelpers;
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("parses nodePath preferences and expands ~/ while rejecting unsafe values", () => {
    const fakeHome = IS_WIN ? "C:\\Users\\Alice" : "/home/alice";
    const env = { HOME: fakeHome, USERPROFILE: fakeHome };

    assert.equal(parseNodePathPreference("auto", env), "auto");
    assert.equal(parseNodePathPreference("  AUTO ", env), "auto");
    assert.equal(parseNodePathPreference("node", env), "node");
    assert.equal(parseNodePathPreference("bare", env), "node");
    assert.equal(
      parseNodePathPreference("~/bin/node", env),
      path.normalize(path.join(fakeHome, "bin", "node")),
    );

    const absBin = IS_WIN ? "C:\\Program Files\\nodejs\\node.exe" : "/opt/homebrew/bin/node";
    assert.equal(parseNodePathPreference(absBin, env), path.normalize(absBin));

    for (const bad of ["", "   ", "-bad", "--upload-pack", "rel/node", "bogus", "/a\nb/node", "/a\0/node"]) {
      assert.equal(parseNodePathPreference(bad, env), "", `Expected empty parse for ${JSON.stringify(bad)}`);
    }
    assert.equal(parseNodePathPreference(null, env), "");
    assert.equal(parseNodePathPreference(123, env), "");
  });

  it("identifies ephemeral fnm_multishells and tmp paths while keeping stable dirs", () => {
    const tmpBase = path.join(tmpRoot, "isolated-tmp");
    const env = { TMPDIR: tmpBase, TEMP: tmpBase };

    assert.equal(
      isEphemeralNodePath(
        path.join(tmpRoot, "fnm_multishells", "12345_1700", "bin", "node"),
        env,
      ),
      true,
    );
    assert.equal(isEphemeralNodePath(path.join(tmpBase, "bin", "node"), env), true);
    assert.equal(
      isEphemeralNodePath(path.join(tmpRoot, "stable-opt", "bin", "node"), env),
      false,
    );
  });

  it("prefers stable PATH symlinks and Homebrew Cellar prefix links over ephemeral or versioned execPath", async () => {
    if (IS_WIN) return;

    const fakeEnvTmp = path.join(tmpRoot, "non-matching-tmp");
    const ephemeralDir = path.join(tmpRoot, "fnm_multishells", "999_1", "bin");
    const stableBinDir = path.join(tmpRoot, "stable-homebrew", "bin");
    const brewRoot = path.join(tmpRoot, "custom-brew");
    const cellarBinDir = path.join(brewRoot, "Cellar", "node@22", "22.14.0", "bin");
    const optBinDir = path.join(brewRoot, "opt", "node@22", "bin");

    await fs.mkdir(ephemeralDir, { recursive: true });
    await fs.mkdir(stableBinDir, { recursive: true });
    await fs.mkdir(cellarBinDir, { recursive: true });
    await fs.mkdir(optBinDir, { recursive: true });

    const ephNode = path.join(ephemeralDir, "node");
    const stableNode = path.join(stableBinDir, "node");
    const cellarNode = path.join(cellarBinDir, "node");
    const optNode = path.join(optBinDir, "node");
    const ephRealDir = path.join(tmpRoot, "real-node-dir");
    await fs.mkdir(ephRealDir, { recursive: true });
    const ephRealNode = path.join(ephRealDir, "node");

    await fs.writeFile(cellarNode, "#!/bin/sh\n", { mode: 0o755 });
    await fs.writeFile(ephRealNode, "#!/bin/sh\n", { mode: 0o755 });
    await fs.symlink(process.execPath, stableNode);
    await fs.symlink(cellarNode, optNode);
    await fs.symlink(ephRealNode, ephNode);

    // 1. Skips ephemeral fnm_multishells symlink on PATH and picks stable PATH symlink matching realpath(execPath)
    const viaPath = resolveAutoNodeCommand({
      env: {
        PATH: `${ephemeralDir}:${stableBinDir}`,
        TMPDIR: fakeEnvTmp,
      },
      execPath: process.execPath,
    });
    assert.equal(viaPath.command, stableNode);
    assert.equal(viaPath.source, "path-symlink");

    // 2. Homebrew Cellar execPath resolves stable <prefix>/opt/node@22/bin/node even when PATH is empty
    const viaBrew = resolveAutoNodeCommand({
      env: {
        PATH: "",
        TMPDIR: fakeEnvTmp,
      },
      execPath: cellarNode,
    });
    assert.equal(viaBrew.command, optNode);
    assert.equal(viaBrew.source, "homebrew-prefix");

    // 3. When execPath is ephemeral, falls back to realpath(execPath) instead of pinning ephemeral path
    const viaEphExec = resolveAutoNodeCommand({
      env: { PATH: "", TMPDIR: fakeEnvTmp },
      execPath: ephNode,
    });
    assert.equal(viaEphExec.command, await fs.realpath(ephRealNode));
    assert.equal(viaEphExec.source, "exec-path");
  });

  it("avoids raw Electron helper binary when ELECTRON_RUN_AS_NODE=1 and falls back cleanly", async () => {
    assert.equal(isElectronNodeProcess({ ELECTRON_RUN_AS_NODE: "1" }, "darwin"), true);
    assert.equal(isElectronNodeProcess({ electron_run_as_node: "1" }, "win32"), true);
    assert.equal(isElectronNodeProcess({ ELECTRON_RUN_AS_NODE: "0" }, "linux"), false);
    assert.equal(isElectronNodeProcess({}, "darwin"), false);

    const electronFakeHome = path.join(tmpRoot, "electron-home");
    const electronBinDir = path.join(tmpRoot, "electron-path-bin");
    await fs.mkdir(electronFakeHome, { recursive: true });
    await fs.mkdir(electronBinDir, { recursive: true });

    const fakeElectronHelper = path.join(tmpRoot, "Antigravity Helper");
    const standaloneName = IS_WIN ? "node.exe" : "node";
    const agyWrapperName = IS_WIN ? "agy-node.cmd" : "agy-node";
    const standaloneNode = path.join(electronBinDir, standaloneName);
    const agyNode = path.join(tmpRoot, agyWrapperName);
    const oldNode = path.join(tmpRoot, IS_WIN ? "old-node.exe" : "old-node");

    await fs.writeFile(fakeElectronHelper, "helper", "utf8");
    await fs.writeFile(standaloneNode, "standalone", "utf8");
    await fs.writeFile(agyNode, "agy", "utf8");
    await fs.writeFile(oldNode, "old", "utf8");
    if (!IS_WIN) {
      await fs.chmod(fakeElectronHelper, 0o755);
      await fs.chmod(standaloneNode, 0o755);
      await fs.chmod(agyNode, 0o755);
      await fs.chmod(oldNode, 0o755);
    }

    // 1. Prefers standalone Node >= 20 over old Node 18 and agy-node
    const resStandalone = resolveAutoNodeCommand({
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        HOME: electronFakeHome,
        USERPROFILE: electronFakeHome,
        PATH: electronBinDir,
        ANTIGRAVITY_NODE_PATH: agyNode,
        TMPDIR: path.join(tmpRoot, "unused-tmp"),
      },
      execPath: fakeElectronHelper,
      existingCommand: oldNode,
      probeNodeMajor: (bin) => {
        if (bin === oldNode) return 18;
        if (bin === standaloneNode) return 22;
        if (bin === agyNode) return 24;
        return null;
      },
    });
    assert.equal(resStandalone.command, standaloneNode);
    assert.equal(resStandalone.source, "electron-fallback-node");
    assert.notEqual(resStandalone.command, fakeElectronHelper);

    // 2. When no standalone Node >= 20 is found, falls back to ANTIGRAVITY_NODE_PATH (agy-node)
    const resAgy = resolveAutoNodeCommand({
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        HOME: electronFakeHome,
        USERPROFILE: electronFakeHome,
        PATH: "",
        ANTIGRAVITY_NODE_PATH: agyNode,
        TMPDIR: path.join(tmpRoot, "unused-tmp"),
      },
      execPath: fakeElectronHelper,
      probeNodeMajor: (bin) => (bin === agyNode ? 24 : null),
    });
    assert.equal(resAgy.command, agyNode);
    assert.equal(resAgy.source, "agy-node");
  });

  it("round-trips SessionStart hook commands, executes under empty PATH on POSIX, and matches scripts/install.mjs parity", async () => {
    const rawHook = JSON.parse(
      await fs.readFile(path.resolve(process.cwd(), "hooks.json"), "utf8"),
    ) as { "agy-fast-snapshot": { SessionStart: Array<{ command: string }> } };
    const originalCmd = rawHook["agy-fast-snapshot"].SessionStart[0]!.command;
    const args = extractSessionStartNodeArgs(originalCmd);
    assert.ok(args && args.startsWith("-e "));

    // Parity across src/utils/node-path.ts and scripts/install.mjs
    assert.equal(installerHelpers.extractSessionStartNodeArgs(originalCmd), args);
    assert.equal(
      resolveNodeCommandForPlugin({ modeOrPath: "node" }).command,
      installerHelpers.resolveNodeCommandForPlugin({ modeOrPath: "node" }).command,
    );

    // Explicit missing node path falls back to auto resolution
    const fallbackRes = resolveNodeCommandForPlugin({
      modeOrPath: path.join(tmpRoot, "missing-node-bin"),
    });
    assert.equal(fallbackRes.source, "explicit-fallback-auto");
    assert.notEqual(fallbackRes.command, path.join(tmpRoot, "missing-node-bin"));

    // Windows rendering uses `call "<path>" <args>` and round-trips losslessly
    const winNode = "C:\\Program Files\\nodejs\\node.exe";
    const winCmd = renderSessionStartHookCommand(args, winNode, "win32");
    assert.equal(winCmd, `call "${winNode}" ${args}`);
    assert.equal(extractSessionStartNodeArgs(winCmd), args);
    assert.equal(installerHelpers.extractPinnedHookNodePath(winCmd), winNode);
    assert.equal(renderSessionStartHookCommand(args, "node", "win32"), originalCmd);

    if (!IS_WIN) {
      // POSIX rendering handles spaces and single quotes in pinned path and round-trips losslessly
      const quotedDir = path.join(tmpRoot, "dir with 'quote' and space");
      await fs.mkdir(quotedDir, { recursive: true });
      const quotedNode = path.join(quotedDir, "node");
      await fs.symlink(process.execPath, quotedNode);

      const posixCmd = renderSessionStartHookCommand(args, quotedNode, "darwin");
      assert.equal(extractSessionStartNodeArgs(posixCmd), args);
      assert.equal(installerHelpers.extractSessionStartNodeArgs(posixCmd), args);
      assert.equal(installerHelpers.extractPinnedHookNodePath(posixCmd), quotedNode);

      // Execute rendered hook command with completely empty PATH (GUI host simulation)
      const wsDir = await fs.mkdtemp(path.join(tmpRoot, "hook-ws-"));
      await fs.writeFile(
        path.join(wsDir, "package.json"),
        JSON.stringify({ name: "gui-empty-path-app" }),
        "utf8",
      );
      const hookRun = spawnSync("/bin/sh", ["-c", posixCmd], {
        cwd: wsDir,
        env: {
          HOME: tmpRoot,
          PATH: "",
          PLUGIN_ROOT: process.cwd(),
          AGY_FAST_AUTO_UPDATE: "off",
        },
        input: JSON.stringify({ cwd: wsDir, workspacePaths: [wsDir] }),
        encoding: "utf8",
      });
      assert.equal(hookRun.status, 0, hookRun.stderr);
      assert.equal(hookRun.stderr, "");
      const outJson = JSON.parse(hookRun.stdout) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      assert.match(
        outJson.injectSteps?.[0]?.systemMessage?.systemMessage ?? "",
        /gui-empty-path-app/,
      );

      // When pinned path disappears later, falls back to ANTIGRAVITY_NODE_PATH seamlessly
      const goneCmd = renderSessionStartHookCommand(args, path.join(tmpRoot, "gone-node"), "darwin");
      const fallbackRun = spawnSync("/bin/sh", ["-c", goneCmd], {
        cwd: wsDir,
        env: {
          HOME: tmpRoot,
          PATH: "",
          PLUGIN_ROOT: process.cwd(),
          ANTIGRAVITY_NODE_PATH: quotedNode,
          AGY_FAST_AUTO_UPDATE: "off",
        },
        input: JSON.stringify({ cwd: wsDir, workspacePaths: [wsDir] }),
        encoding: "utf8",
      });
      assert.equal(fallbackRun.status, 0, fallbackRun.stderr);
      const fallbackJson = JSON.parse(fallbackRun.stdout) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      assert.match(
        fallbackJson.injectSteps?.[0]?.systemMessage?.systemMessage ?? "",
        /gui-empty-path-app/,
      );

      // When neither pinned nor any fallback node exists, fails open with {} and exit 0
      const noNodeRun = spawnSync("/bin/sh", ["-c", goneCmd], {
        cwd: wsDir,
        env: {
          HOME: path.join(tmpRoot, "empty-home-no-node"),
          PATH: "",
          PLUGIN_ROOT: process.cwd(),
        },
        input: JSON.stringify({ cwd: wsDir, workspacePaths: [wsDir] }),
        encoding: "utf8",
      });
      assert.equal(noNodeRun.status, 0, noNodeRun.stderr);
      if (
        !await fs.stat("/opt/homebrew/bin/node").catch(() => null) &&
        !await fs.stat("/usr/local/bin/node").catch(() => null) &&
        !await fs.stat("/usr/bin/node").catch(() => null)
      ) {
        assert.deepEqual(JSON.parse(noNodeRun.stdout), {});
      } else {
        // Even on machines with system /usr/bin/node or /opt/homebrew/bin/node, fallback succeeds cleanly!
        assert.ok(JSON.parse(noNodeRun.stdout));
      }
    }
  });
});
