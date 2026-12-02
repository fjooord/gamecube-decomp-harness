import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve } from "node:path";
import { baseConfigureCommand, configureCommandWithWrapper } from "@server/core/game-registry/configure-command.js";
import {
  isHostToolPlatform,
  requiredStateToolArtifactError,
  resolveStateToolArtifact,
  resolveToolPlatformEffect,
  type ToolPlatform,
} from "@server/core/tools/platform.js";
import { type CommandResult } from "@server/infrastructure/shell/index.js";
import { runCommandEffect } from "@server/infrastructure/shell/run-command.js";
import { Config, Console, Data, Effect, Option, Schema, Semaphore } from "effect"
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import { actionableFailureOutput } from "../failure-output.js";
import { executeBuildTaskEffect, remoteBuildsEnabledEffect } from "../build/execution.js";

/** The report build cannot start: no configure script, no HEAD for the reuse key, or a missing tool artifact. */
export class ReportRunError extends Data.TaggedError("ReportRunError")<{ readonly message: string }> {}

/** A report build step exited non-zero. It carries the diagnostics a build fixer reads. */
export class ReportStepError extends Data.TaggedError("ReportStepError")<{
  readonly message: string;
  readonly buildFixerDiagnostics: string;
  readonly exitCode: number;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly logPaths: string[];
}> {}

export interface ReportRunStep extends CommandResult {
  command: string[];
  durationMs: number;
  name: string;
  stderrPath?: string;
  stdoutPath?: string;
}

export const ReportRunSummary = Schema.Struct({
  completeCodePercent: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  completeDataPercent: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  completeUnits: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  fuzzyMatchPercent: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  incompleteUnits: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  matchedCodeBytes: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  matchedCodePercent: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  matchedDataBytes: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  matchedDataPercent: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  matchedFunctions: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  matchedFunctionsPercent: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  totalCodeBytes: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  totalDataBytes: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  totalFunctions: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  totalUnits: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  unmatchedTargets: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
export type ReportRunSummary = typeof ReportRunSummary.Type

export interface ReportRunResult {
  baselinePath: string;
  reportChangesPath: string;
  reportPath: string;
  resetBaseline: boolean;
  reusedReport?: boolean;
  steps: ReportRunStep[];
  summary?: ReportRunSummary;
  timestamps: {
    baseline?: string;
    report?: string;
    reportChanges?: string;
  };
}

export interface ReportRunOptions {
  /** Boundary-specific configure command, executed inside the build sandbox. */
  configureCommand?: string;
  kind?: string;
  reportPath?: string;
  reportChangesPath?: string;
  baselinePath?: string;
  dolConfigPath?: string;
  reportTarget?: string;
  changesTarget?: string;
  generateChanges?: boolean;
  logDir?: string;
  resetBaseline?: boolean;
  timeoutMs?: number;
  toolPlatform?: ToolPlatform;
}

/** The report settings of a game: a ResolvedGame fits as it is. */
export interface ReportGameConfig {
  kind?: string | undefined;
  reportPath?: string | undefined;
  reportChangesPath?: string | undefined;
  qaTarget?: string | undefined;
  validation?: { reportPath?: string | undefined; reportChangesPath?: string | undefined; qaTarget?: string | undefined } | undefined;
}

export function reportRunOptionsForGame(game?: ReportGameConfig | null): ReportRunOptions {
  if (!game) return {};
  const config = game.validation ?? game;
  return {
    ...(game.kind ? { kind: game.kind } : {}),
    ...(config.reportPath ? { reportPath: config.reportPath } : {}),
    ...(config.reportChangesPath ? { reportChangesPath: config.reportChangesPath } : {}),
    ...(config.qaTarget ? { changesTarget: config.qaTarget } : {}),
  };
}

export interface ReportReuseKeyInput {
  buildNinja: string | Uint8Array;
  dolConfig: string | Uint8Array;
  headCommit: string;
}

const ReportReuseMetadata = Schema.Struct({
  buildNinjaSha256: Schema.mutableKey(Schema.String),
  dolConfigSha256: Schema.mutableKey(Schema.String),
  headCommit: Schema.mutableKey(Schema.String),
  key: Schema.mutableKey(Schema.String),
  version: Schema.mutableKey(Schema.Literal(1))
})
type ReportReuseMetadata = typeof ReportReuseMetadata.Type

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function computeReportReuseKey(input: ReportReuseKeyInput): string {
  const buildNinjaSha256 = sha256(input.buildNinja);
  const dolConfigSha256 = sha256(input.dolConfig);
  return sha256(`report-reuse-v1\0${input.headCommit.trim()}\0${buildNinjaSha256}\0${dolConfigSha256}`);
}

const removeIfExists = (path: string) => fromPromise(() => rm(path, { force: true }));

const timestamp = (path: string) =>
  fromPromise(() => stat(path)).pipe(
    Effect.map((info): string | undefined => info.mtime.toISOString()),
    Effect.orElseSucceed(() => undefined),
  );

const pathExists = (path: string) =>
  fromPromise(() => stat(path)).pipe(Effect.as(true), Effect.orElseSucceed(() => false));

const envValue = (name: string) => Config.option(Config.String(name)).pipe(Effect.map(Option.getOrUndefined));

const pathCommandExists = (command: string) => Effect.gen(function* () {
  const pathValue = (yield* envValue("PATH")) ?? "";
  for (const entry of pathValue.split(":")) {
    if (!entry) continue;
    if (yield* pathExists(resolve(entry, command))) return true;
  }
  return false;
});

const existingArtifact = (candidate: string | null) =>
  candidate === null ? Effect.succeed(null) : pathExists(candidate).pipe(Effect.map((exists) => exists ? candidate : null));

const stateWiboPath = (repoRoot: string, toolPlatform: ToolPlatform) => Effect.gen(function* () {
  const stateDir = yield* envValue("ORCH_GAME_STATE_DIR");
  if (stateDir) {
    const found = yield* existingArtifact(resolveStateToolArtifact({ stateDir, name: "wibo", platform: toolPlatform }));
    if (found) return found;
  }
  let current = resolve(repoRoot);
  while (true) {
    const name = current.split("/").at(-1);
    if (name === "worktrees") {
      const candidateStateDir = resolve(current, "..", "state");
      const found = yield* existingArtifact(resolveStateToolArtifact({ stateDir: candidateStateDir, name: "wibo", platform: toolPlatform }));
      if (found) return found;
    }
    const candidateStateDir = resolve(current, "state");
    const found = yield* existingArtifact(resolveStateToolArtifact({ stateDir: candidateStateDir, name: "wibo", platform: toolPlatform }));
    if (found) return found;
    const parent = resolve(current, "..");
    if (parent === current) break;
    current = parent;
  }
  if (!isHostToolPlatform(toolPlatform)) {
    const missing = requiredStateToolArtifactError({ stateDir: stateDir ?? resolve(repoRoot, "state"), name: "wibo", platform: toolPlatform });
    return yield* new ReportRunError({ message: missing.message });
  }
  return null;
});

const preferredConfigureCommand = (repoRoot: string, toolPlatform: ToolPlatform, gameKind?: string) => Effect.gen(function* () {
  const base = baseConfigureCommand(gameKind === undefined ? {} : { kind: gameKind });
  const localWibo = resolve(repoRoot, "build", "tools", "wibo");
  if (!isHostToolPlatform(toolPlatform) || !(yield* pathExists(localWibo))) {
    const source = yield* stateWiboPath(repoRoot, toolPlatform);
    if (source) {
      if (!isHostToolPlatform(toolPlatform)) yield* fromPromise(() => rm(localWibo, { recursive: true, force: true }));
      yield* fromPromise(() => mkdir(dirname(localWibo), { recursive: true }));
      yield* fromPromise(() => copyFile(source, localWibo));
      yield* Effect.ignore(fromPromise(() => chmod(localWibo, 0o755)));
    }
  }
  if (yield* pathExists(localWibo)) {
    return ["/bin/sh", "-c", configureCommandWithWrapper(base, "build/tools/wibo")];
  }
  if (isHostToolPlatform(toolPlatform) && (yield* pathCommandExists("wibo"))) {
    return ["/bin/sh", "-c", configureCommandWithWrapper(base, "wibo")];
  }
  // The base command may carry shell substitutions (Melee flag probe); run it through sh.
  return ["/bin/sh", "-c", base];
});

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function nullableNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function nullableDelta(total: number | null, complete: number | null): number | null {
  if (total === null || complete === null) return null;
  return Math.max(0, total - complete);
}

export function compactReportMeasures(measures: Record<string, unknown>): ReportRunSummary {
  const completeUnits = nullableNumber(measures.complete_units);
  const matchedFunctions = nullableNumber(measures.matched_functions);
  const totalFunctions = nullableNumber(measures.total_functions);
  const totalUnits = nullableNumber(measures.total_units);
  return {
    completeCodePercent: nullableNumber(measures.complete_code_percent),
    completeDataPercent: nullableNumber(measures.complete_data_percent),
    completeUnits,
    fuzzyMatchPercent: nullableNumber(measures.fuzzy_match_percent),
    incompleteUnits: nullableDelta(totalUnits, completeUnits),
    matchedCodeBytes: nullableNumber(measures.matched_code),
    matchedCodePercent: nullableNumber(measures.matched_code_percent),
    matchedDataBytes: nullableNumber(measures.matched_data),
    matchedDataPercent: nullableNumber(measures.matched_data_percent),
    matchedFunctions,
    matchedFunctionsPercent: nullableNumber(measures.matched_functions_percent),
    totalCodeBytes: nullableNumber(measures.total_code),
    totalDataBytes: nullableNumber(measures.total_data),
    totalFunctions,
    totalUnits,
    unmatchedTargets: nullableDelta(totalFunctions, matchedFunctions),
  };
}

export const readReportSummaryEffect = (path: string) =>
  fromPromise(() => readFile(path, "utf8")).pipe(
    Effect.flatMap((text) => fromSync(() => asObject(JSON.parse(text)))),
    Effect.map((report): ReportRunSummary | undefined => {
      const measures = asObject(report.measures);
      if (Object.keys(measures).length === 0) return undefined;
      return compactReportMeasures(measures);
    }),
    Effect.orElseSucceed(() => undefined),
  );

export function readReportSummary(path: string): Promise<ReportRunSummary | undefined> {
  return runPromise(readReportSummaryEffect(path));
}

const RunStepOptions = Schema.Struct({
  logDir: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  timeoutMs: Schema.mutableKey(Schema.optionalKey(Schema.Number))
})
type RunStepOptions = typeof RunStepOptions.Type

function stepSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "step";
}

const writeStepLog = (path: string, output: string) =>
  fromPromise(() => writeFile(path, output)).pipe(
    Effect.as<string | undefined>(path),
    Effect.catch((error) => Console.error(`Failed to persist report build log ${path}:`, error.cause).pipe(Effect.as(undefined))),
  );

const persistStepLogs = (
  logDir: string,
  stepIndex: number,
  name: string,
  result: CommandResult,
): Effect.Effect<{ stderrPath?: string; stdoutPath?: string }> => Effect.gen(function* () {
  const made = yield* fromPromise(() => mkdir(logDir, { recursive: true })).pipe(
    Effect.as(true),
    Effect.catch((error) => Console.error(`Failed to create report build log directory ${logDir}:`, error.cause).pipe(Effect.as(false))),
  );
  if (!made) return {};

  const pathPrefix = resolve(logDir, `${stepIndex}-${stepSlug(name)}`);
  const [stdoutPath, stderrPath] = yield* Effect.all([
    writeStepLog(`${pathPrefix}.stdout.log`, result.stdout),
    writeStepLog(`${pathPrefix}.stderr.log`, result.stderr),
  ], { concurrency: 2 });
  return {
    ...(stdoutPath ? { stdoutPath } : {}),
    ...(stderrPath ? { stderrPath } : {}),
  };
});

const runStep = (
  repoRoot: string,
  steps: ReportRunStep[],
  name: string,
  command: string[],
  options: RunStepOptions = {},
) => Effect.gen(function* () {
  const startedAt = performance.now();
  const result = yield* runCommandEffect(repoRoot, command, options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs });
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
  const { stdoutPath, stderrPath } = options.logDir
    ? yield* persistStepLogs(options.logDir, steps.length, name, result)
    : {};
  steps.push({
    name,
    command,
    ...result,
    durationMs,
    ...(stdoutPath ? { stdoutPath } : {}),
    ...(stderrPath ? { stderrPath } : {}),
  });
  if (result.exitCode !== 0) {
    return yield* new ReportStepError({
      message: `${name} failed (${result.exitCode}): ${actionableFailureOutput(result)}`,
      buildFixerDiagnostics: actionableFailureOutput(result, Number.POSITIVE_INFINITY),
      exitCode: result.exitCode,
      stdoutTail: result.stdout.slice(-4_000),
      stderrTail: result.stderr.slice(-4_000),
      logPaths: [stdoutPath, stderrPath].filter((path): path is string => Boolean(path)),
    });
  }
});

const ensureConfigured = (
  repoRoot: string,
  steps: ReportRunStep[],
  toolPlatform: ToolPlatform,
  gameKind: string | undefined,
  options: RunStepOptions,
) => Effect.gen(function* () {
  if (yield* pathExists(resolve(repoRoot, "build.ninja"))) return;
  if (!(yield* pathExists(resolve(repoRoot, "configure.py")))) {
    return yield* new ReportRunError({ message: `configure failed: build.ninja is missing and configure.py was not found in ${repoRoot}` });
  }
  yield* runStep(repoRoot, steps, "configure", yield* preferredConfigureCommand(repoRoot, toolPlatform, gameKind), options);
});

const reportReuseMetadata = (repoRoot: string, dolConfigPath: string) => Effect.gen(function* () {
  const head = yield* runCommandEffect(repoRoot, ["git", "rev-parse", "--verify", "HEAD"]);
  if (head.exitCode !== 0 || !head.stdout.trim()) {
    return yield* new ReportRunError({ message: `report reuse key failed to resolve worktree HEAD: ${(head.stderr || head.stdout).trim() || `exit ${head.exitCode}`}` });
  }
  const [buildNinja, dolConfig] = yield* fromPromise(() => Promise.all([
    readFile(resolve(repoRoot, "build.ninja")),
    readFile(resolve(repoRoot, dolConfigPath)),
  ]));
  const headCommit = head.stdout.trim();
  const buildNinjaSha256 = sha256(buildNinja);
  const dolConfigSha256 = sha256(dolConfig);
  const metadata: ReportReuseMetadata = {
    buildNinjaSha256,
    dolConfigSha256,
    headCommit,
    key: computeReportReuseKey({ buildNinja, dolConfig, headCommit }),
    version: 1,
  };
  return metadata;
});

const storedReportReuseKey = (path: string) =>
  fromPromise(() => readFile(path, "utf8")).pipe(
    Effect.flatMap((text) => fromSync(() => JSON.parse(text) as { key?: unknown; version?: unknown })),
    Effect.map((value) => value.version === 1 && typeof value.key === "string" ? value.key : null),
    Effect.orElseSucceed(() => null),
  );

const runReportUnguarded = (repoRoot: string, options: ReportRunOptions = {}) => Effect.gen(function* () {
  if (yield* remoteBuildsEnabledEffect) return yield* executeBuildTaskEffect<ReportRunResult>(repoRoot, { kind: "report", input: { ...options } });
  const reportPath = resolve(repoRoot, options.reportPath ?? "build/GALE01/report.json");
  const buildDir = dirname(reportPath);
  const baselinePath = resolve(repoRoot, options.baselinePath ?? resolve(buildDir, "baseline.json"));
  const reportChangesPath = resolve(repoRoot, options.reportChangesPath ?? resolve(buildDir, "report_changes.json"));
  const dolConfigPath = options.dolConfigPath ?? `config/${basename(buildDir)}/config.yml`;
  const reportTarget = options.reportTarget ?? relative(repoRoot, reportPath);
  const reportReusePath = resolve(buildDir, "report.reuse-key.json");
  const generateChanges = options.generateChanges !== false;
  const resetBaseline = options.resetBaseline === true;
  const steps: ReportRunStep[] = [];
  const toolPlatform = yield* resolveToolPlatformEffect(options.toolPlatform === undefined ? {} : { targetPlatform: options.toolPlatform });
  const reportReuseEnabled = (yield* envValue("ORCH_REPORT_REUSE")) === "1";

  const invocationLogDir = options.logDir
    ? resolve(
        options.logDir,
        "build-steps",
        `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`,
      )
    : undefined;
  const stepOptions: RunStepOptions = {
    ...(invocationLogDir === undefined ? {} : { logDir: invocationLogDir }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };

  yield* ensureConfigured(repoRoot, steps, toolPlatform, options.kind, stepOptions);
  yield* removeIfExists(reportChangesPath);
  const reuseMetadata = reportReuseEnabled ? yield* reportReuseMetadata(repoRoot, dolConfigPath) : null;
  const reusedReport = Boolean(
    reuseMetadata &&
      (yield* pathExists(reportPath)) &&
      (yield* storedReportReuseKey(reportReusePath)) === reuseMetadata.key,
  );
  if (!reusedReport) {
    yield* removeIfExists(reportPath);
    yield* runStep(repoRoot, steps, "generate report", ["ninja", "-k", "0", reportTarget], stepOptions);
    if (reuseMetadata) yield* fromPromise(() => writeFile(reportReusePath, `${JSON.stringify(reuseMetadata, null, 2)}\n`));
  }

  if (resetBaseline) {
    yield* fromPromise(() => copyFile(reportPath, baselinePath));
  }

  if (generateChanges) {
    yield* runStep(repoRoot, steps, "generate report changes", ["ninja", options.changesTarget ?? "changes_all"], stepOptions);
  }

  const summary = yield* readReportSummaryEffect(reportPath);
  const baseline = yield* timestamp(baselinePath);
  const report = yield* timestamp(reportPath);
  const reportChanges = yield* timestamp(reportChangesPath);
  const result: ReportRunResult = {
    baselinePath,
    reportChangesPath,
    reportPath,
    resetBaseline,
    ...(reportReuseEnabled ? { reusedReport } : {}),
    steps,
    ...(summary === undefined ? {} : { summary }),
    timestamps: {
      ...(baseline === undefined ? {} : { baseline }),
      ...(report === undefined ? {} : { report }),
      ...(reportChanges === undefined ? {} : { reportChanges }),
    },
  };
  return result;
});

/** One report run at a time per checkout: a run waits for the one before it, whatever that one's outcome. */
const reportRunLocks = new Map<string, Semaphore.Semaphore>();

const reportRunLock = (key: string): Semaphore.Semaphore => {
  const existing = reportRunLocks.get(key);
  if (existing) return existing;
  const created = Semaphore.makeUnsafe(1);
  reportRunLocks.set(key, created);
  return created;
};

export const forceReportRunEffect = (repoRoot: string, options: ReportRunOptions = {}) =>
  Effect.suspend(() => reportRunLock(resolve(repoRoot)).withPermits(1)(runReportUnguarded(repoRoot, options)));

export function forceReportRun(repoRoot: string, options: ReportRunOptions = {}): Promise<ReportRunResult> {
  return runPromise(forceReportRunEffect(repoRoot, options));
}
