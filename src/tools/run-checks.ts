import { promises as fs } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  formatCorruptedArrayError,
  isPlainObject,
  parseMaybeJsonArray,
  TOOL_VALIDATION_EXAMPLES,
  withValidationExample,
  type CorruptedItem,
} from "../utils/arg-validation.js";
import { MCP_CALL_BUDGET_SEC, runShellCommandAsync, type ExecResult } from "../utils/exec-utils.js";
import { resolvePath } from "../utils/fs-utils.js";
import {
  DEFAULT_INLINE_MAX_BYTES,
  compressNoisyCommandOutput,
  computeWaterFillBudgets,
  fitSectionsToByteBudget,
  formatCompactCommandOutputWithMeta,
  formatExitFailureLabel,
  normalizeTerminalOutput,
  prepareCompactCommandOutput,
  renderPreparedCompactCommandOutput,
  sliceSafeChars,
  sliceUtf8Bytes,
  truncateHeadTailWithByteNotice,
  truncateHeadTailWithNotice,
  truncateWithByteNotice,
  truncateWithNotice,
  type PreparedCompactCommandOutput,
} from "../utils/output-filter.js";
import { reserveSpill } from "../utils/spill.js";

export interface CheckCommandSpec {
  name?: string;
  command: string;
  cwd?: string;
  timeoutSec?: number;
}

export interface RunChecksInput {
  cwd?: string;
  commands: Array<string | CheckCommandSpec>;
  concurrency?: number;
  timeoutSec?: number;
  outputMode?: "compact" | "full";
  failFast?: boolean;
  maxChars?: number;
}

interface NormalizedCommand {
  index: number;
  name: string;
  hasCustomName: boolean;
  command: string;
  cwd: string;
  timeoutMs: number;
}

interface CheckRunOutcome {
  spec: NormalizedCommand;
  /** null when the call budget ran out or failFast skipped/aborted the command. */
  result: ExecResult | null;
  passed: boolean;
  skippedByFailFast?: boolean;
  abortedByFailFast?: boolean;
  abortedDurationMs?: number;
}

const CHECK_SPEC_ALLOWED_KEYS = new Set(["name", "command", "cwd", "timeoutSec"]);

function tryParseStringifiedCommandSpec(raw: string): CheckCommandSpec | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainObject(parsed)) return null;
    if (typeof parsed.command !== "string" || !parsed.command.trim()) return null;
    for (const key of Object.keys(parsed)) {
      if (!CHECK_SPEC_ALLOWED_KEYS.has(key)) return null;
    }
    return parsed as unknown as CheckCommandSpec;
  } catch {
    return null;
  }
}

function formatEchoCommand(cmd: string, hasCustomName: boolean): string {
  const nlIdx = cmd.indexOf("\n");
  if (nlIdx !== -1) {
    const lines = cmd.split("\n");
    const firstNonEmpty = lines.find((l) => l.trim().length > 0)?.trim() ?? "";
    const cap = hasCustomName ? 72 : 100;
    const head =
      firstNonEmpty.length > cap
        ? `${sliceSafeChars(firstNonEmpty, cap - 3)}...`
        : firstNonEmpty;
    return `${head} ... (${lines.length} lines)`;
  }
  if (hasCustomName && cmd.length > 100) {
    return `${sliceSafeChars(cmd, 97)}...`;
  }
  return cmd;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

interface CompactPassEntry {
  index: number;
  compactHeader: string;
  body: string;
  fullBlock: string;
  truncated: boolean;
}

/**
 * Shrinks PASS blocks to clean 1-line summaries within char and UTF-8 byte
 * pools: drops echoed `(`command`)` tags first, then water-fills 1-line bodies.
 * Reports `truncated: true` whenever any PASS block is modified from `fullBlock`.
 */
function shrinkPassBlocks(
  passEntries: CompactPassEntry[],
  passPoolChars: number,
  passPoolBytes: number,
  blocks: string[],
): { passChars: number; passBytes: number; truncated: boolean } {
  const noCmds = passEntries.map((p) => `${p.compactHeader}: ${p.body}`);
  const totalNoCmdChars = noCmds.reduce((sum, s) => sum + s.length, 0);
  const totalNoCmdBytes = noCmds.reduce(
    (sum, s) => sum + Buffer.byteLength(s, "utf8"),
    0,
  );

  let passChars = 0;
  let passBytes = 0;
  let truncated = false;

  if (totalNoCmdChars <= passPoolChars && totalNoCmdBytes <= passPoolBytes) {
    const cmdOverheadChars = passEntries.map(
      (p, idx) => p.fullBlock.length - noCmds[idx]!.length,
    );
    const cmdOverheadBytes = passEntries.map(
      (p, idx) =>
        Buffer.byteLength(p.fullBlock, "utf8") -
        Buffer.byteLength(noCmds[idx]!, "utf8"),
    );
    const extraCharShares = computeWaterFillBudgets(
      cmdOverheadChars,
      passPoolChars - totalNoCmdChars,
    );
    const extraByteShares = computeWaterFillBudgets(
      cmdOverheadBytes,
      passPoolBytes - totalNoCmdBytes,
    );
    for (let idx = 0; idx < passEntries.length; idx++) {
      const p = passEntries[idx]!;
      const keepFull =
        cmdOverheadChars[idx]! <= (extraCharShares[idx] ?? 0) &&
        cmdOverheadBytes[idx]! <= (extraByteShares[idx] ?? 0);
      const chosen = keepFull ? p.fullBlock : noCmds[idx]!;
      if (chosen !== p.fullBlock) truncated = true;
      blocks[p.index] = chosen;
      passChars += chosen.length;
      passBytes += Buffer.byteLength(chosen, "utf8");
    }
    return { passChars, passBytes, truncated };
  }

  const passCharShares = computeWaterFillBudgets(
    noCmds.map((s) => s.length),
    passPoolChars,
  );
  const passByteShares = computeWaterFillBudgets(
    noCmds.map((s) => Buffer.byteLength(s, "utf8")),
    passPoolBytes,
  );

  for (let idx = 0; idx < passEntries.length; idx++) {
    const p = passEntries[idx]!;
    const noCmd = noCmds[idx]!;
    const shareChars = passCharShares[idx] ?? 0;
    const shareBytes = passByteShares[idx] ?? 0;
    let shrunk = noCmd;
    if (
      noCmd.length > shareChars ||
      Buffer.byteLength(noCmd, "utf8") > shareBytes
    ) {
      const hdrBytes = Buffer.byteLength(p.compactHeader, "utf8");
      const bodyCharsAvail = shareChars - p.compactHeader.length - 2;
      const bodyBytesAvail = shareBytes - hdrBytes - 2;
      if (bodyCharsAvail >= 8 && bodyBytesAvail >= 8) {
        const trimmedBody = sliceUtf8Bytes(
          sliceSafeChars(p.body, bodyCharsAvail - 3),
          bodyBytesAvail - 3,
        );
        shrunk =
          trimmedBody.length > 0
            ? `${p.compactHeader}: ${trimmedBody}...`
            : p.compactHeader;
      } else if (
        p.compactHeader.length <= shareChars &&
        hdrBytes <= shareBytes
      ) {
        shrunk = p.compactHeader;
      } else {
        shrunk = sliceUtf8Bytes(
          sliceSafeChars(p.compactHeader, shareChars),
          shareBytes,
        );
      }
    }
    if (shrunk !== p.fullBlock) truncated = true;
    blocks[p.index] = shrunk;
    passChars += shrunk.length;
    passBytes += Buffer.byteLength(shrunk, "utf8");
  }
  return { passChars, passBytes, truncated };
}

export async function runChecks(
  input: RunChecksInput,
  budgetMs = MCP_CALL_BUDGET_SEC * 1000,
): Promise<{ text: string; isError: boolean }> {
  const parsedCommands = parseMaybeJsonArray(input?.commands);
  if (!parsedCommands.ok) {
    if (
      parsedCommands.kind === "corrupted_literal" ||
      (parsedCommands.kind === "wrong_type" &&
        (typeof input?.commands === "boolean" || input?.commands === null))
    ) {
      return {
        text: formatCorruptedArrayError({
          header: "Validation failed",
          toolName: "run_checks",
          items: [
            {
              label: "commands",
              value:
                parsedCommands.kind === "corrupted_literal" ? parsedCommands.value : input.commands,
              expected: "an array of command specs",
            },
          ],
          fallbackAdvice: "immediately fall back to a single compound run_command call.",
        }),
        isError: true,
      };
    }
    return {
      text: withValidationExample(
        "Error: 'commands' must be a non-empty array of check commands.",
        TOOL_VALIDATION_EXAMPLES.run_checks,
      ),
      isError: true,
    };
  }
  const rawCommands = parsedCommands.value;
  if (rawCommands.length === 0) {
    return {
      text: withValidationExample(
        "Error: 'commands' must be a non-empty array of check commands.",
        TOOL_VALIDATION_EXAMPLES.run_checks,
      ),
      isError: true,
    };
  }
  if (rawCommands.length > 12) {
    return {
      text: "Error: 'commands' supports at most 12 commands per call.",
      isError: true,
    };
  }

  const corruptedCommands: CorruptedItem[] = [];
  for (let i = 0; i < rawCommands.length; i++) {
    const raw = rawCommands[i];
    if (typeof raw !== "string" && !isPlainObject(raw)) {
      corruptedCommands.push({
        label: `commands[${i}]`,
        value: raw,
        expected: "a command string or object ({ name?, command, cwd?, timeoutSec? })",
      });
    }
  }
  if (corruptedCommands.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "run_checks",
        items: corruptedCommands,
        fallbackAdvice: "immediately fall back to a single compound run_command call.",
      }),
      isError: true,
    };
  }

  const baseCwd = resolvePath(input.cwd || process.cwd());
  try {
    const st = await fs.stat(baseCwd);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }

  const concurrency = clampInt(input.concurrency, 1, 8, 4);
  const defaultTimeoutSec = clampInt(input.timeoutSec, 1, MCP_CALL_BUDGET_SEC, 60);
  const outputMode = input.outputMode === "full" ? "full" : "compact";
  const failFast = input.failFast === true;
  const maxChars = clampInt(input.maxChars, 500, DEFAULT_INLINE_MAX_BYTES, 9_400);
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;

  const normalized: NormalizedCommand[] = [];
  for (let i = 0; i < rawCommands.length; i++) {
    const raw = rawCommands[i];
    const spec: CheckCommandSpec =
      typeof raw === "string"
        ? (tryParseStringifiedCommandSpec(raw) ?? { command: raw })
        : (raw as unknown as CheckCommandSpec);
    if (!spec || typeof spec.command !== "string" || !spec.command.trim()) {
      return {
        text: withValidationExample(
          `Error: commands[${i}] must contain a non-empty 'command' string.`,
          TOOL_VALIDATION_EXAMPLES.run_checks,
        ),
        isError: true,
      };
    }
    if (spec.cwd !== undefined && spec.cwd !== null && typeof spec.cwd !== "string") {
      return {
        text: `Error: commands[${i}].cwd must be a string path.`,
        isError: true,
      };
    }
    const trimmedSpecCwd = spec.cwd?.trim() || "";
    const cmdCwd = trimmedSpecCwd ? resolvePath(trimmedSpecCwd, baseCwd) : baseCwd;
    if (trimmedSpecCwd) {
      try {
        const st = await fs.stat(cmdCwd);
        if (!st.isDirectory()) {
          return {
            text: `Error: commands[${i}].cwd is not a directory: ${cmdCwd}`,
            isError: true,
          };
        }
      } catch {
        return {
          text: `Error: commands[${i}].cwd does not exist: ${cmdCwd}`,
          isError: true,
        };
      }
    }
    const cmdTimeoutSec = clampInt(
      spec.timeoutSec,
      1,
      MCP_CALL_BUDGET_SEC,
      defaultTimeoutSec,
    );
    const customName = typeof spec.name === "string" ? spec.name.trim() : "";
    normalized.push({
      index: i,
      name: customName || `check-${i + 1}`,
      hasCustomName: customName.length > 0,
      command: spec.command.trim(),
      cwd: cmdCwd,
      timeoutMs: cmdTimeoutSec * 1000,
    });
  }

  const safeBudgetMs =
    Number.isFinite(budgetMs) && budgetMs > 0
      ? Math.max(100, Math.trunc(budgetMs))
      : MCP_CALL_BUDGET_SEC * 1000;
  const wallStart = performance.now();
  const deadline = wallStart + safeBudgetMs;
  const abortController = failFast ? new AbortController() : null;
  const outcomes = await mapWithConcurrency<NormalizedCommand, CheckRunOutcome>(
    normalized,
    concurrency,
    async (spec) => {
      if (abortController?.signal.aborted) {
        return { spec, result: null, passed: false, skippedByFailFast: true };
      }
      const remainingMs = deadline - performance.now();
      // exec-utils clamps timeouts to >=100ms plus kill grace; avoid starting doomed commands
      if (remainingMs < 100) return { spec, result: null, passed: false };
      const result = await runShellCommandAsync(spec.command, {
        cwd: spec.cwd,
        timeoutMs: Math.min(spec.timeoutMs, remainingMs),
        signal: abortController?.signal,
      });
      if (result.aborted) {
        return {
          spec,
          result: null,
          passed: false,
          abortedByFailFast: true,
          abortedDurationMs: result.durationMs,
        };
      }
      const passed = !result.error && !result.timedOut && result.exitCode === 0;
      if (!passed && abortController && !abortController.signal.aborted) {
        abortController.abort();
      }
      return { spec, result, passed };
    },
  );
  const wallMs = Math.round(performance.now() - wallStart);

  const passedCount = outcomes.filter((o) => o.passed).length;
  const skippedCount = outcomes.filter((o) => o.skippedByFailFast).length;
  const abortedCount = outcomes.filter((o) => o.abortedByFailFast).length;
  const notRunCount = outcomes.filter(
    (o) => !o.result && !o.skippedByFailFast && !o.abortedByFailFast,
  ).length;
  const failedCount =
    outcomes.length - passedCount - notRunCount - skippedCount - abortedCount;

  const counts = [`${passedCount}/${outcomes.length} passed`];
  if (failedCount > 0) counts.push(`${failedCount} failed`);
  if (abortedCount > 0) counts.push(`${abortedCount} aborted (failFast)`);
  if (skippedCount > 0) counts.push(`${skippedCount} skipped (failFast)`);
  if (notRunCount > 0) {
    counts.push(
      `${notRunCount} not run (call time budget of ${Math.round(safeBudgetMs / 1000)}s used up; run them in another call)`,
    );
  }
  const summaryHeader = `Checks: ${counts.join(", ")} (wall: ${wallMs}ms)`;

  const separator = "\n\n";
  const capCmdDisplay = (cmd: string, maxCmdChars: number, maxCmdBytes: number): string => {
    if (cmd.length <= maxCmdChars && Buffer.byteLength(cmd, "utf8") <= maxCmdBytes) {
      return cmd;
    }
    const charCap = Math.max(8, maxCmdChars - 3);
    const byteCap = Math.max(8, maxCmdBytes - 3);
    return `${sliceUtf8Bytes(sliceSafeChars(cmd, charCap), byteCap)}...`;
  };

  const formatNotRunBlock = (
    spec: NormalizedCommand,
    availChars: number,
    skippedByFailFast = false,
    abortedByFailFast = false,
    abortedDurationMs?: number,
  ): string => {
    const baseHeader = abortedByFailFast
      ? `## [ABORTED] ${spec.name} (failFast after ${abortedDurationMs ?? 0}ms)`
      : skippedByFailFast
        ? `## [SKIPPED] ${spec.name} (failFast)`
        : `## [NOT RUN] ${spec.name}`;
    const totalPending = Math.max(1, notRunCount + skippedCount + abortedCount);
    const notRunBudgetTotal =
      failedCount > 0
        ? Math.min(availChars, Math.floor(availChars * 0.35))
        : availChars;
    const perNotRunShare = Math.floor(notRunBudgetTotal / totalPending);
    if (skippedByFailFast || abortedByFailFast) {
      return baseHeader.length <= perNotRunShare || perNotRunShare < 16
        ? baseHeader
        : `${sliceSafeChars(baseHeader, perNotRunShare - 3)}...`;
    }
    const cmdRoom = perNotRunShare - baseHeader.length - 3; // "\n$ "
    if (cmdRoom < 16) {
      return baseHeader.length <= perNotRunShare || perNotRunShare < 16
        ? baseHeader
        : `${sliceSafeChars(baseHeader, perNotRunShare - 3)}...`;
    }
    const perNotRunCap = Math.min(180, cmdRoom);
    const shortCmd = capCmdDisplay(spec.command, perNotRunCap, perNotRunCap);
    return `${baseHeader}\n$ ${shortCmd}`;
  };

  const formatCmdHeaderPrefix = (
    headerLine: string,
    cmd: string,
    hasCustomName: boolean,
    blockCharShare: number,
    blockByteShare: number,
  ): string => {
    const compactCmd = formatEchoCommand(cmd, hasCustomName);
    const fullPrefix = `${headerLine}\n$ ${compactCmd}\n`;
    const headerLineBytes = Buffer.byteLength(headerLine, "utf8");
    const fullPrefixBytes = Buffer.byteLength(fullPrefix, "utf8");
    const maxPrefixChars = Math.max(
      headerLine.length + 24,
      Math.floor(blockCharShare * 0.22),
    );
    const maxPrefixBytes = Math.max(
      headerLineBytes + 24,
      Math.floor(blockByteShare * 0.22),
    );
    if (fullPrefix.length <= maxPrefixChars && fullPrefixBytes <= maxPrefixBytes) {
      return fullPrefix;
    }
    const remChars = blockCharShare - headerLine.length - 1;
    const remBytes = blockByteShare - headerLineBytes - 1;
    if (remChars < 48 || remBytes < 48 || (hasCustomName && remChars < 220)) {
      return `${headerLine}\n`;
    }
    const maxCmdChars = Math.max(20, maxPrefixChars - headerLine.length - 4);
    const maxCmdBytes = Math.max(20, maxPrefixBytes - headerLineBytes - 4);
    const displayCmd = capCmdDisplay(compactCmd, maxCmdChars, maxCmdBytes);
    return `${headerLine}\n$ ${displayCmd}\n`;
  };

  const fullModeTip =
    '\nTip: omit outputMode (defaults to "compact") for pass/fail checks to preserve failure logs.';
  const fullModeTipBytes = Buffer.byteLength(fullModeTip, "utf8");

  // Precompute normalized/prepared entries once so optional spill re-budgeting avoids redundant ANSI/folding passes.
  const fullPreparedEntries =
    outputMode === "full"
      ? outcomes.map(
          ({ spec, result, passed, skippedByFailFast, abortedByFailFast, abortedDurationMs }) => {
            if (!result) {
              return {
                notRun: true as const,
                spec,
                skippedByFailFast: Boolean(skippedByFailFast),
                abortedByFailFast: Boolean(abortedByFailFast),
                abortedDurationMs,
              };
            }
          const badge = result.error
            ? "ERROR"
            : result.timedOut
              ? "TIMEOUT"
              : passed
                ? "PASS"
                : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
          const headerLine = `## [${badge}] ${spec.name} (${result.durationMs}ms)`;
          const echoCmd = formatEchoCommand(spec.command, spec.hasCustomName);
          const fullPrefix = `${headerLine}\n$ ${echoCmd}\n`;
          const combined = [
            normalizeTerminalOutput(result.stdout),
            normalizeTerminalOutput(result.stderr),
          ]
            .filter(Boolean)
            .join("\n");
          const rawBody = result.error
            ? `spawn error: ${result.error}`
            : combined || "(no output)";
          const fullBlock = `${fullPrefix}${rawBody}`;
          return {
            notRun: false as const,
            passed,
            spec,
            headerLine,
            fullPrefix,
            rawBody,
            fullBlock,
            charSize: fullBlock.length,
            byteSize: Buffer.byteLength(fullBlock, "utf8"),
            compressedBody: undefined as string | undefined,
          };
        })
      : null;

  const hasPassingOutputInFullMode =
    outputMode === "full" &&
    fullPreparedEntries !== null &&
    fullPreparedEntries.some(
      (entry, idx) =>
        Boolean(outcomes[idx]?.passed) &&
        !entry.notRun &&
        entry.rawBody !== "(no output)",
    );

  interface CompactFailEntry {
    index: number;
    spec: NormalizedCommand;
    badgeLine: string;
    header: string;
    prepared: PreparedCompactCommandOutput;
    pass1Body: string;
    pass1Block: string;
    pass1Truncated: boolean;
  }

  let compactPassPrepared: CompactPassEntry[] | null = null;
  let compactFailPrepared: CompactFailEntry[] | null = null;
  if (outputMode !== "full") {
    compactPassPrepared = [];
    compactFailPrepared = [];
    for (let i = 0; i < outcomes.length; i++) {
      const { spec, result, passed } = outcomes[i]!;
      if (!result) continue;
      if (passed) {
        const meta = formatCompactCommandOutputWithMeta({
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          error: result.error,
          maxChars: 300,
        });
        const compactHeader = `- [PASS ${result.durationMs}ms] ${spec.name}`;
        const fullBlock = `${compactHeader} (\`${spec.command}\`): ${meta.text}`;
        compactPassPrepared.push({
          index: i,
          compactHeader,
          body: meta.text,
          fullBlock,
          truncated: meta.truncated,
        });
        continue;
      }

      const badge = result.error
        ? "ERROR"
        : result.timedOut
          ? "TIMEOUT"
          : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
      const badgeLine = `## [${badge} ${result.durationMs}ms] ${spec.name}`;
      const header = `${badgeLine}\n$ ${formatEchoCommand(spec.command, spec.hasCustomName)}\n`;

      // Prepare & fold ONCE per failing command to measure true folded size
      const prepared = prepareCompactCommandOutput({
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        error: result.error,
      });
      const pass1Ceiling = Math.max(maxChars, prepared.bodyText.length + 256);
      const pass1Meta = renderPreparedCompactCommandOutput(prepared, pass1Ceiling);
      compactFailPrepared.push({
        index: i,
        spec,
        badgeLine,
        header,
        prepared,
        pass1Body: pass1Meta.text,
        pass1Block: `${header}${pass1Meta.text}`,
        pass1Truncated: pass1Meta.truncated,
      });
    }
  }

  const renderOutput = (
    targetMaxChars: number,
    targetMaxBytes: number,
  ): { text: string; truncated: boolean; bodyBudget: number; bodyByteBudget: number } => {
    const bodyBudget = Math.max(0, targetMaxChars - summaryHeader.length - separator.length);
    const bodyByteBudget = Math.max(
      0,
      targetMaxBytes -
        Buffer.byteLength(summaryHeader, "utf8") -
        Buffer.byteLength(separator, "utf8"),
    );
    const totalSepChars = separator.length * Math.max(0, outcomes.length - 1);
    const totalSepBytes =
      Buffer.byteLength(separator, "utf8") * Math.max(0, outcomes.length - 1);
    const availChars = Math.max(0, bodyBudget - totalSepChars);
    const availBytes = Math.max(0, bodyByteBudget - totalSepBytes);

    let truncated = false;
    let fullModeTruncated = false;
    let blocks: string[];

    if (outputMode === "full" && fullPreparedEntries) {
      // True water-filling in full mode (short/empty commands donate 100% of unused budget
      // to rich commands) combined with single-pass Head-Tail folding + header capping.
      const rawEntries = fullPreparedEntries.map((entry) => {
        if (entry.notRun) {
          const block = formatNotRunBlock(
            entry.spec,
            availChars,
            entry.skippedByFailFast,
            entry.abortedByFailFast,
            entry.abortedDurationMs,
          );
          return {
            notRun: true as const,
            block,
            charSize: block.length,
            byteSize: Buffer.byteLength(block, "utf8"),
          };
        }
        return entry;
      });

      const totalRawFullChars = rawEntries.reduce((sum, e) => sum + e.charSize, 0);
      const totalRawFullBytes = rawEntries.reduce((sum, e) => sum + e.byteSize, 0);
      const rawOverBudget =
        totalRawFullChars > availChars || totalRawFullBytes > availBytes;

      // When combined full output exceeds budget, first apply lossless O(N) noise compression
      // (repeated lines, pass-tick runs, vendor stack frames) BEFORE any head-tail truncation or spill.
      let workingEntries = rawOverBudget
        ? rawEntries.map((entry) => {
            if (entry.notRun) return entry;
            if (entry.compressedBody === undefined) {
              entry.compressedBody = compressNoisyCommandOutput(entry.rawBody, {
                preserveFailures: !entry.passed,
              }).text;
            }
            if (entry.compressedBody === entry.rawBody) return entry;
            const fullBlock = `${entry.fullPrefix}${entry.compressedBody}`;
            return {
              ...entry,
              rawBody: entry.compressedBody,
              fullBlock,
              charSize: fullBlock.length,
              byteSize: Buffer.byteLength(fullBlock, "utf8"),
            };
          })
        : rawEntries;

      let totalWorkingChars = workingEntries.reduce((sum, e) => sum + e.charSize, 0);
      let totalWorkingBytes = workingEntries.reduce((sum, e) => sum + e.byteSize, 0);
      let autoCompactedPassingInFullMode = false;
      // If mixed PASS+FAIL full output STILL overflows after lossless noise compression,
      // auto-compact verbose PASSing bodies so FAIL diagnostics fit inline without spilling.
      if (
        failedCount > 0 &&
        passedCount > 0 &&
        (totalWorkingChars > availChars || totalWorkingBytes > availBytes)
      ) {
        workingEntries = workingEntries.map((entry) => {
          if (entry.notRun || !entry.passed || entry.rawBody.length <= 400) return entry;
          const lines = entry.rawBody.split("\n");
          const preview = lines.slice(0, 2).join("\n");
          const tail = lines.length > 3 ? `\n${lines[lines.length - 1]!}` : "";
          const compactedBody =
            lines.length > 3
              ? `${preview}\n[... ${lines.length - 3} passing lines auto-compacted to preserve FAIL output]${tail}`
              : entry.rawBody;
          if (compactedBody.length >= entry.rawBody.length) return entry;
          autoCompactedPassingInFullMode = true;
          const fullBlock = `${entry.fullPrefix}${compactedBody}`;
          return {
            ...entry,
            rawBody: compactedBody,
            fullBlock,
            charSize: fullBlock.length,
            byteSize: Buffer.byteLength(fullBlock, "utf8"),
          };
        });
        totalWorkingChars = workingEntries.reduce((sum, e) => sum + e.charSize, 0);
        totalWorkingBytes = workingEntries.reduce((sum, e) => sum + e.byteSize, 0);
      }
      const willTruncateFull =
        totalWorkingChars > availChars || totalWorkingBytes > availBytes;
      if (autoCompactedPassingInFullMode) {
        fullModeTruncated = true;
      }
      const canReserveFullTip =
        (willTruncateFull || autoCompactedPassingInFullMode) &&
        failedCount > 0 &&
        hasPassingOutputInFullMode &&
        bodyBudget >= 400 + fullModeTip.length &&
        bodyByteBudget >= 400 + fullModeTipBytes;
      const reserveTipChars = canReserveFullTip ? fullModeTip.length : 0;
      const reserveTipBytes = canReserveFullTip ? fullModeTipBytes : 0;

      const poolChars = Math.max(0, availChars - reserveTipChars);
      const poolBytes = Math.max(0, availBytes - reserveTipBytes);

      const allocatePriorityBudgets = (
        sizes: number[],
        totalPool: number,
      ): number[] => {
        if (!willTruncateFull || failedCount === 0 || passedCount === 0) {
          return computeWaterFillBudgets(sizes, totalPool);
        }
        const failIdx: number[] = [];
        const passIdx: number[] = [];
        const otherIdx: number[] = [];
        let otherDemand = 0;
        let failDemand = 0;
        let passDemand = 0;
        for (let i = 0; i < workingEntries.length; i++) {
          const e = workingEntries[i]!;
          const sz = sizes[i] ?? 0;
          if (e.notRun) {
            otherIdx.push(i);
            otherDemand += sz;
          } else if (e.passed) {
            passIdx.push(i);
            passDemand += sz;
          } else {
            failIdx.push(i);
            failDemand += sz;
          }
        }
        const remainingPool = Math.max(0, totalPool - otherDemand);
        const failFloor = Math.floor(remainingPool * 0.65);
        const failPool = Math.min(
          failDemand,
          Math.max(failFloor, remainingPool - passDemand),
        );
        const passPool = Math.max(0, remainingPool - failPool);
        const failAllocs = computeWaterFillBudgets(
          failIdx.map((i) => sizes[i] ?? 0),
          failPool,
        );
        const passAllocs = computeWaterFillBudgets(
          passIdx.map((i) => sizes[i] ?? 0),
          passPool,
        );
        const out = new Array<number>(sizes.length).fill(0);
        for (const i of otherIdx) out[i] = sizes[i] ?? 0;
        for (let k = 0; k < failIdx.length; k++) out[failIdx[k]!] = failAllocs[k] ?? 0;
        for (let k = 0; k < passIdx.length; k++) out[passIdx[k]!] = passAllocs[k] ?? 0;
        return out;
      };

      const fullCharBudgets = allocatePriorityBudgets(
        workingEntries.map((e) => e.charSize),
        poolChars,
      );
      const fullByteBudgets = allocatePriorityBudgets(
        workingEntries.map((e) => e.byteSize),
        poolBytes,
      );

      blocks = workingEntries.map((entry, idx) => {
        if (entry.notRun) return entry.block;
        const charShare = fullCharBudgets[idx] ?? 0;
        const byteShare = fullByteBudgets[idx] ?? 0;
        if (entry.charSize <= charShare && entry.byteSize <= byteShare) {
          return entry.fullBlock;
        }
        truncated = true;
        fullModeTruncated = true;
        const prefix = formatCmdHeaderPrefix(
          entry.headerLine,
          entry.spec.command,
          entry.spec.hasCustomName,
          charShare,
          byteShare,
        );
        const allowedChars = Math.max(0, charShare - prefix.length);
        const allowedBytes = Math.max(
          0,
          byteShare - Buffer.byteLength(prefix, "utf8"),
        );
        let body = entry.rawBody;
        if (Buffer.byteLength(body, "utf8") > allowedBytes) {
          body = truncateHeadTailWithByteNotice(body, allowedBytes);
        }
        if (body.length > allowedChars) {
          body = truncateHeadTailWithNotice(body, allowedChars);
        }
        return `${prefix}${body}`;
      });
    } else {
      // Tiered budget pool + 2-pass water-filling (zero redundant ANSI/folding passes):
      // Fixed tier: PASS (concise 1-line summary <= 300 chars; yields budget if starving FAIL) + capped [NOT RUN]
      // Elastic tier: FAIL / ERROR / TIMEOUT commands water-fill the remaining char & UTF-8 byte budget
      blocks = new Array<string>(outcomes.length);
      const passEntries = compactPassPrepared ?? [];
      const failEntries = compactFailPrepared ?? [];
      let notRunChars = 0;
      let notRunBytes = 0;
      let passChars = 0;
      let passBytes = 0;

      for (let i = 0; i < outcomes.length; i++) {
        const { spec, result, skippedByFailFast, abortedByFailFast, abortedDurationMs } =
          outcomes[i]!;
        if (!result) {
          const block = formatNotRunBlock(
            spec,
            availChars,
            Boolean(skippedByFailFast),
            Boolean(abortedByFailFast),
            abortedDurationMs,
          );
          blocks[i] = block;
          notRunChars += block.length;
          notRunBytes += Buffer.byteLength(block, "utf8");
        }
      }

      for (const p of passEntries) {
        if (p.truncated) truncated = true;
        blocks[p.index] = p.fullBlock;
        passChars += p.fullBlock.length;
        passBytes += Buffer.byteLength(p.fullBlock, "utf8");
      }

      const availAfterNotRunChars = Math.max(0, availChars - notRunChars);
      const availAfterNotRunBytes = Math.max(0, availBytes - notRunBytes);

      if (failEntries.length > 0) {
        const rawFailPoolChars = Math.max(0, availAfterNotRunChars - passChars);
        const rawFailPoolBytes = Math.max(0, availAfterNotRunBytes - passBytes);

        // When verbose PASS summaries would starve FAIL output, shrink PASS summaries first
        // so FAIL blocks ALWAYS keep up to 60% of available pool (never starved by long PASS names).
        if (passEntries.length > 0) {
          const totalFailDemandChars = failEntries.reduce(
            (sum, f) => sum + f.pass1Block.length,
            0,
          );
          const totalFailDemandBytes = failEntries.reduce(
            (sum, f) => sum + Buffer.byteLength(f.pass1Block, "utf8"),
            0,
          );
          const maxFailCeilingChars = Math.floor(availAfterNotRunChars * 0.85);
          const maxFailCeilingBytes = Math.floor(availAfterNotRunBytes * 0.85);
          const failFloorChars = Math.min(
            maxFailCeilingChars,
            Math.max(
              failEntries.reduce(
                (sum, f) =>
                  sum + Math.min(f.header.length, 120) + Math.min(f.pass1Body.length, 160),
                0,
              ),
              Math.floor(availAfterNotRunChars * 0.6),
            ),
          );
          const failFloorBytes = Math.min(
            maxFailCeilingBytes,
            Math.max(
              failEntries.reduce(
                (sum, f) =>
                  sum +
                  Math.min(Buffer.byteLength(f.header, "utf8"), 120) +
                  Math.min(Buffer.byteLength(f.pass1Body, "utf8"), 160),
                0,
              ),
              Math.floor(availAfterNotRunBytes * 0.6),
            ),
          );
          const desiredFailChars = Math.min(totalFailDemandChars, failFloorChars);
          const desiredFailBytes = Math.min(totalFailDemandBytes, failFloorBytes);

          if (rawFailPoolChars < desiredFailChars || rawFailPoolBytes < desiredFailBytes) {
            const passPoolChars = Math.max(
              0,
              availAfterNotRunChars - Math.max(rawFailPoolChars, desiredFailChars),
            );
            const passPoolBytes = Math.max(
              0,
              availAfterNotRunBytes - Math.max(rawFailPoolBytes, desiredFailBytes),
            );
            const passShrink = shrinkPassBlocks(
              passEntries,
              passPoolChars,
              passPoolBytes,
              blocks,
            );
            passChars = passShrink.passChars;
            passBytes = passShrink.passBytes;
            if (passShrink.truncated) truncated = true;
          }
        }

        const failPoolChars = Math.max(0, availAfterNotRunChars - passChars);
        const failPoolBytes = Math.max(0, availAfterNotRunBytes - passBytes);

        const charBlockBudgets = computeWaterFillBudgets(
          failEntries.map((entry) => entry.pass1Block.length),
          failPoolChars,
        );
        const byteBlockBudgets = computeWaterFillBudgets(
          failEntries.map((entry) => Buffer.byteLength(entry.pass1Block, "utf8")),
          failPoolBytes,
        );

        for (let j = 0; j < failEntries.length; j++) {
          const entry = failEntries[j]!;
          if (entry.pass1Truncated) truncated = true;
          const blockCharBudget = charBlockBudgets[j] ?? 0;
          const blockByteBudget = byteBlockBudgets[j] ?? 0;
          const pass1BodyBytes = Buffer.byteLength(entry.pass1Body, "utf8");

          const effectiveHeader = formatCmdHeaderPrefix(
            entry.badgeLine,
            entry.spec.command,
            entry.spec.hasCustomName,
            blockCharBudget,
            blockByteBudget,
          );
          const headerChars = effectiveHeader.length;
          const headerBytes = Buffer.byteLength(effectiveHeader, "utf8");
          const allowedBodyChars = Math.max(0, blockCharBudget - headerChars);
          const allowedBodyBytes = Math.max(0, blockByteBudget - headerBytes);

          if (
            entry.pass1Body.length <= allowedBodyChars &&
            pass1BodyBytes <= allowedBodyBytes
          ) {
            blocks[entry.index] = `${effectiveHeader}${entry.pass1Body}`;
            continue;
          }

          truncated = true;
          const bytesPerChar = pass1BodyBytes / Math.max(1, entry.pass1Body.length);
          let targetChars = Math.min(
            allowedBodyChars,
            Math.floor(allowedBodyBytes / Math.max(1, bytesPerChar)),
          );
          let compactedBody =
            targetChars > 0
              ? renderPreparedCompactCommandOutput(entry.prepared, targetChars).text
              : "";

          // Converge char cap using actual compactedBody.length so dense CJK tails
          // converge in 1-2 iterations instead of stalling on diluted average density.
          for (let iter = 0; iter < 4 && targetChars > 1; iter++) {
            const curBytes = Buffer.byteLength(compactedBody, "utf8");
            if (curBytes <= allowedBodyBytes) break;
            const basisChars = Math.min(targetChars, compactedBody.length);
            if (basisChars <= 1) {
              targetChars = 1;
              compactedBody = renderPreparedCompactCommandOutput(entry.prepared, 1).text;
              break;
            }
            targetChars = Math.max(
              1,
              Math.min(
                basisChars - 1,
                Math.floor(basisChars * (allowedBodyBytes / curBytes) * 0.98),
              ),
            );
            compactedBody = renderPreparedCompactCommandOutput(
              entry.prepared,
              targetChars,
            ).text;
          }

          if (Buffer.byteLength(compactedBody, "utf8") > allowedBodyBytes) {
            compactedBody = truncateHeadTailWithByteNotice(
              compactedBody,
              allowedBodyBytes,
            );
          }
          if (compactedBody.length > allowedBodyChars) {
            compactedBody = truncateHeadTailWithNotice(
              compactedBody,
              allowedBodyChars,
            );
          }

          blocks[entry.index] = `${effectiveHeader}${compactedBody}`;
        }
      } else if (
        passEntries.length > 0 &&
        (passChars > availAfterNotRunChars || passBytes > availAfterNotRunBytes)
      ) {
        const passShrink = shrinkPassBlocks(
          passEntries,
          availAfterNotRunChars,
          availAfterNotRunBytes,
          blocks,
        );
        passChars = passShrink.passChars;
        passBytes = passShrink.passBytes;
        if (passShrink.truncated) truncated = true;
      }
    }

    const appendFullTip =
      outputMode === "full" &&
      fullModeTruncated &&
      failedCount > 0 &&
      hasPassingOutputInFullMode &&
      bodyBudget >= 400 + fullModeTip.length &&
      bodyByteBudget >= 400 + fullModeTipBytes;
    const nonEmptyBlocks = blocks.filter((b) => b.length > 0);
    const rawJoined = nonEmptyBlocks.join(separator);
    const fittedBlocks = fitSectionsToByteBudget(
      nonEmptyBlocks,
      appendFullTip ? Math.max(0, bodyBudget - fullModeTip.length) : bodyBudget,
      appendFullTip
        ? Math.max(0, bodyByteBudget - fullModeTipBytes)
        : bodyByteBudget,
      separator,
      "head-tail",
    );
    if (fittedBlocks !== rawJoined) truncated = true;
    let assembled = `${summaryHeader}${separator}${fittedBlocks}`;
    if (
      appendFullTip &&
      assembled.length + fullModeTip.length <= targetMaxChars &&
      Buffer.byteLength(assembled, "utf8") + fullModeTipBytes <= targetMaxBytes
    ) {
      assembled = `${assembled}${fullModeTip}`;
    }
    let text = truncateWithNotice(assembled, targetMaxChars);
    if (text !== assembled) truncated = true;
    const byteCapped = truncateWithByteNotice(text, targetMaxBytes);
    if (byteCapped !== text) truncated = true;
    text = byteCapped;
    if (text.length > targetMaxChars) {
      const charClamped = truncateWithNotice(text, targetMaxChars);
      if (charClamped !== text) truncated = true;
      text = charClamped;
    }
    if (Buffer.byteLength(text, "utf8") > targetMaxBytes) {
      const hardByteClamped = sliceUtf8Bytes(text, targetMaxBytes);
      if (hardByteClamped !== text) truncated = true;
      text = hardByteClamped;
    }
    return { text, truncated, bodyBudget, bodyByteBudget };
  };

  const initial = renderOutput(maxChars, maxBytes);
  if (initial.truncated) {
    const spillContent = buildRunChecksSpillContent(summaryHeader, outcomes);
    const reservation = reserveSpill({
      tool: "run_checks",
      rawContent: spillContent,
      totalMaxChars: maxChars,
      totalMaxBytes: maxBytes,
      availableBodyChars: initial.bodyBudget,
      availableBodyBytes: initial.bodyByteBudget,
    });
    if (reservation) {
      const footer = reservation.commit();
      if (footer) {
        const reduced = renderOutput(
          maxChars - reservation.footerChars,
          maxBytes - reservation.footerBytes,
        );
        const withFooter = `${reduced.text}${footer}`;
        if (
          withFooter.length <= maxChars &&
          Buffer.byteLength(withFooter, "utf8") <= maxBytes
        ) {
          return { text: withFooter, isError: false };
        }
      }
    }
  }

  return { text: initial.text, isError: false };
}

function buildRunChecksSpillContent(
  summaryHeader: string,
  outcomes: CheckRunOutcome[],
): string {
  const sections: string[] = [summaryHeader];
  for (const {
    spec,
    result,
    passed,
    skippedByFailFast,
    abortedByFailFast,
    abortedDurationMs,
  } of outcomes) {
    if (!result) {
      sections.push(
        abortedByFailFast
          ? `## [ABORTED] ${spec.name} (failFast after ${abortedDurationMs ?? 0}ms)\n$ ${spec.command}`
          : skippedByFailFast
            ? `## [SKIPPED] ${spec.name} (failFast)\n$ ${spec.command}`
            : `## [NOT RUN] ${spec.name}\n$ ${spec.command}`,
      );
      continue;
    }
    const badge = result.error
      ? "ERROR"
      : result.timedOut
        ? "TIMEOUT"
        : passed
          ? "PASS"
          : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
    const headerLine = `## [${badge} ${result.durationMs}ms] ${spec.name}\n$ ${spec.command}`;
    if (result.error) {
      sections.push(`${headerLine}\nspawn error: ${result.error}`);
      continue;
    }
    const out = normalizeTerminalOutput(result.stdout);
    const err = normalizeTerminalOutput(result.stderr);
    const combined = [out, err].filter(Boolean).join("\n");
    const body = result.timedOut
      ? combined
        ? `TIMED OUT\n${combined}`
        : "TIMED OUT (no output)"
      : combined || "(no output)";
    sections.push(`${headerLine}\n${body}`);
  }
  return `${sections.join("\n\n")}\n`;
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" && typeof val !== "string") return fallback;
  if (typeof val === "string" && val.trim() === "") return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}
