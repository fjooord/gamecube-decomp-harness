import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { gameBuildLayout, type GameBuildValidation } from "@server/core/game-registry/build-layout.js";
import type { RunGameMetadata } from "@server/core/shared/types";
import type { WriteSetEntry } from "@server/core/harness-runtime/run-state/write-set-categories";
import { type QaScanFinding, type QaScanInvocation, type RunQaScanDiffOptions } from "@server/core/validation/qa";
import { isAdvisoryFinding } from "@server/core/validation/qa/advisory-fingerprint.js";
import {
  generateSandboxQaDiffEffect,
  qaLintPlacementEffect,
  routeWorkerQaScanEffect,
  runSandboxQaScanDiffEffect,
  runWorkerQaScanEffect,
  sandboxQaWorkDir,
  restoreSandboxQaSnapshotFromGitEffect,
  snapshotSandboxQaSourcesEffect,
} from "@server/core/validation/qa/sandbox-scan.js";
import type { QaScanExecutionSurface } from "@server/core/validation/qa/scan-diff.js";
import {
  runCommand,
  type CommandResult,
  type WorkspaceExec,
} from "@server/infrastructure/shell";
import { packageRoot } from "@server/core/knowledge";
import { EXACT_SCORE, objdiffRowScore } from "@server/core/validation/objdiff/constants.js";
import { resolveHeaderConsumers, resolveHeaderConsumersEffect, type ConsumerMapLimitError } from "./consumer-map.js";
import {
  DEFAULT_WORKER_MICRO_GATE_FLAGS,
  applyMicroGatesToValidation,
  evaluateFormattingGateEffect,
  evaluateSectionParityGate,
  evaluateSymbolValidationGateEffect,
  evaluateUndefinedSymbolGateEffect,
  lintBannedIdioms,
  listUndefinedSymbolsEffect,
  summarizeMicroGates,
  type WorkerFormatCheckRunner,
  type WorkerSymbolCheckRunner,
  type WorkerMicroGateFlags,
  type WorkerMicroGates,
  type WorkerMicroGateResult,
} from "./micro-gates.js";
import { changedSourcePathsFromDiff, runClangFormatCheck } from "@server/core/validation/format/clang-format.js";
import { SYMBOL_BASELINE_DIR, SYMBOL_CHECK_SOURCE_RE, changedCppPathsFromDiff, runSymbolCheck, snapshotBaselineObjectsEffect } from "@server/core/validation/symbols/symbol-check.js";
import type { WorkerRunnerValidation } from "./runner-validation.js";
import { evaluateWorkerSteeringGateEffect, type WorkerSteeringGateOptions } from "./steering-validation.js";
import {
  CERTIFICATION_LANE_REASON_PREFIX,
  diffChangedPaths,
  laneTargetDrivenRegression,
  resolveCertificationLaneEffect,
  type CertificationLaneOptions,
} from "./certification-lane.js";
import { evaluateWorkerEditScopeGateEffect, evaluateWorkerEditScopeUnusedEffect, type WorkerEditScopeGateOptions } from "./edit-scope-validation.js";
import { uploadThroughExec } from "@server/core/validation/steering/steering-check.js";
import { configUnitsInSandboxEffect, objdiffReportArgsInSandboxEffect, objdiffUnitNamesInSandboxEffect } from "./sandbox-source-queries.js";
import { lintBannedIdiomsInSandboxEffect } from "./banned-idioms-sandbox.js";
import {
  decodeSandboxRaw,
  firstDiffInSandboxEffect,
  sandboxAttemptArtifactDir,
  summarizeUnitReportInSandboxEffect,
  unitReportPlacementEffect,
  type SandboxFirstDiffData,
  type UnitReportPlacementError,
} from "./unit-report-summary.js";
import type { StackFramePolicy } from "@server/core/game-registry/resolver.js";
import {
  STACK_HUNK_CHECK_MAX_HUNKS,
  checkStackHunksEffect,
  compareStackObjectsEffect,
  countDiffHunks,
  stackOnlyPerturbationReason,
  stackPerturbation,
  stackRemainingForSymbol,
  stopsAtFrame,
  targetObjectPathForUnit,
  workspaceStackCheckRunner,
  type StackCheckRunner,
  type StackRemaining,
  type WorkerStackPolicyResult,
} from "@server/core/validation/stack/stack-check.js";
import { Data, Effect, Schema } from "effect"
import { fromPromise, fromSync, runPromise, type Rejected } from "@server/core/shared/run";
import { attempt } from "@server/core/agent-catalog/attempt";

/** A worker-change validation step could not read what it needs from the workspace. */
export class WorkerChangeValidationError extends Data.TaggedError("WorkerChangeValidationError")<{ readonly message: string }> {}

const writeText = (path: string, data: string) => fromPromise(() => writeFile(path, data));
const makeDir = (path: string) => fromPromise(() => mkdir(path, { recursive: true }));
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const SCORE_EPSILON = 0.000001;

// The board/report pipeline scores units with the game's objdiff report
// config (build.ninja `objdiff_report_args`, e.g. functionRelocDiffs=data_value).
// Worker unit diffs must score with the same config: a mismatch lets a worker
// baseline read 100 while the board reads <100, which strands the target in an
// unwinnable accept loop (nothing can improve over a baseline of 100).
const objdiffReportConfigCache = new Map<string, string[]>();
const readWorkspaceText = (
  _repoRoot: string,
  path: string,
  workspaceExec: WorkspaceExec,
) => Effect.gen(function* () {
  const result = yield* fromPromise(() => workspaceExec.exec(["cat", path]));
  if (result.exitCode !== 0) {
    return yield* new WorkerChangeValidationError({ message: result.stderr.trim() || `unable to read sandbox workspace file ${path}` });
  }
  return result.stdout;
});

/** The objdiff `--config` arguments from build.ninja `objdiff_report_args` (sandbox by default; host only under the explicit opt-in). */
export const objdiffReportConfigArgsEffect = (
  repoRoot: string,
  workspaceExec: WorkspaceExec,
) => Effect.gen(function* () {
  const placement = yield* unitReportPlacementEffect();
  const cacheKey = `${placement}\0${repoRoot}`;
  const cached = objdiffReportConfigCache.get(cacheKey);
  if (cached) return cached;
  if (placement === "sandbox") {
    // Parsed in the sandbox; only the arguments return. A query that does not
    // answer is not cached, so the next call asks again.
    const args = yield* objdiffReportArgsInSandboxEffect(workspaceExec);
    if (args) objdiffReportConfigCache.set(cacheKey, args);
    return args ?? [];
  }
  const read = yield* attempt(readWorkspaceText(repoRoot, "build.ninja", workspaceExec));
  const args: string[] = [];
  if (read.ok) {
    const line = read.value.match(/^objdiff_report_args\s*=\s*(.+)$/m);
    const tokens = (line?.[1] ?? "").trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i + 1 < tokens.length; i += 1) {
      const value = tokens[i + 1];
      if ((tokens[i] === "--config" || tokens[i] === "-c") && value !== undefined) args.push("--config", value);
    }
  }
  objdiffReportConfigCache.set(cacheKey, args);
  return args;
});

/** The objdiff `--config` arguments from build.ninja `objdiff_report_args` (sandbox by default; host only under the explicit opt-in). */
export function objdiffReportConfigArgs(repoRoot: string, workspaceExec: WorkspaceExec): Promise<string[]> {
  return runPromise(objdiffReportConfigArgsEffect(repoRoot, workspaceExec));
}

export const WorkerUnitScore = Schema.Struct({
  name: Schema.mutableKey(Schema.String),
  score: Schema.mutableKey(Schema.Number),
  size: Schema.mutableKey(Schema.optionalKey(Schema.Number))
})
export type WorkerUnitScore = typeof WorkerUnitScore.Type

export const WorkerUnitScoreSnapshot = Schema.Struct({
  schemaVersion: Schema.mutableKey(Schema.Literal(1)),
  capturedAt: Schema.mutableKey(Schema.String),
  unit: Schema.mutableKey(Schema.String),
  symbol: Schema.mutableKey(Schema.String),
  sourcePath: Schema.mutableKey(Schema.String),
  objectTarget: Schema.mutableKey(Schema.NullOr(Schema.String)),
  metrics: Schema.mutableKey(Schema.mutable(Schema.Array(WorkerUnitScore))),
  functions: Schema.mutableKey(Schema.mutable(Schema.Array(WorkerUnitScore))),
  sections: Schema.mutableKey(Schema.mutable(Schema.Array(WorkerUnitScore))),
  targetScore: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
export type WorkerUnitScoreSnapshot = typeof WorkerUnitScoreSnapshot.Type

// WorkerValidationCommandResult stays a TypeScript type: it uses the imported type CommandResult.
export interface WorkerValidationCommandResult extends CommandResult {
  command: string[];
  stdoutPath: string;
  stderrPath: string;
}

export const WorkerFirstDiffRow = Schema.Struct({
  side: Schema.mutableKey(Schema.Literals(["left", "right"])),
  address: Schema.mutableKey(Schema.String),
  kind: Schema.mutableKey(Schema.String),
  text: Schema.mutableKey(Schema.String)
})
export type WorkerFirstDiffRow = typeof WorkerFirstDiffRow.Type

export const WorkerFirstDiff = Schema.Struct({
  status: Schema.mutableKey(Schema.Literals(["available", "unavailable"])),
  reason: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  rows: Schema.mutableKey(Schema.mutable(Schema.Array(WorkerFirstDiffRow))),
  row_counts_by_kind: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Number))),
  truncated: Schema.mutableKey(Schema.Boolean)
})
export type WorkerFirstDiff = typeof WorkerFirstDiff.Type

// WorkerChangeBaseline stays a TypeScript type: it uses WorkerValidationCommandResult, which stays a TypeScript type.
export interface WorkerChangeBaseline {
  status: "available" | "build_failed" | "snapshot_unavailable";
  reasons: string[];
  snapshot: WorkerUnitScoreSnapshot | null;
  firstDiff: WorkerFirstDiff | null;
  snapshotPath?: string;
  diffPath?: string;
  objectTarget?: string | null;
  objectBuild?: WorkerValidationCommandResult;
  unitDiff?: WorkerValidationCommandResult;
  /** Directory holding pre-attempt copies of the target source files (repo-relative layout). */
  sourceSnapshotDir?: string;
  /** Repo-relative paths that were actually copied into sourceSnapshotDir. */
  sourceSnapshotPaths?: string[];
  /**
   * Worker-sandbox twin of sourceSnapshotDir (workspace-relative, raw bytes)
   * the L1 QA diff runs against in the sandbox; absent when the placement is
   * `build` or the sandbox copy failed.
   */
  sandboxQaSnapshotDir?: string;
  /** Repo-relative paths copied into sandboxQaSnapshotDir. */
  sandboxQaSnapshotPaths?: string[];
  /**
   * Path → commit whose blob equals the path's pre-attempt bytes (clean at
   * capture, or added from HEAD later): the only paths a lost twin copy may be
   * rebuilt for, with `git show <commit>:<path>` in the sandbox.
   */
  sandboxQaSnapshotRevs?: Record<string, string>;
  /** Undefined-symbol names of the pre-worker object; null when capture was disabled or failed. */
  undefinedSymbols?: string[] | null;
  /** Why undefined-symbol capture failed; informational, capture is fail-open. */
  undefinedSymbolsError?: string | null;
  /** Sandbox directory holding the pre-attempt object (+ objdiff.json) for the symbol validation gate; null when not captured. */
  symbolBaselineDir?: string | null;
  /**
   * stop_at_frame games: workspace-relative copy of the last accepted object
   * (the pre-worker object until an attempt is accepted), the reference for the
   * stack-only perturbation check; null when the copy failed.
   */
  stackReferenceObject?: string | null;
  /** stop_at_frame games: what the target had left to match before the worker started; null when unclassified. */
  stackRemaining?: StackRemaining | null;
  /** stop_at_frame games: why the pre-worker stack classification is missing (fail open). */
  stackWarnings?: string[];
}

const FIRST_DIFF_ROW_LIMIT = 40;

/** Injectable scan_diff runner so tests (and callers) can fake the QA scanner. */
export type QaScanRunner = (options: RunQaScanDiffOptions) => Promise<QaScanInvocation>;

// WorkerQaLint stays a TypeScript type: it uses the imported type QaScanFinding.
export interface WorkerQaLint {
  status: "clean" | "warnings" | "violations" | "tool_unavailable" | "skipped";
  /** scan_diff.py exit code; null when the scanner was never invoked. */
  exitCode: number | null;
  findings: QaScanFinding[];
  /** Path to the attempt's qa_diff.patch handed to the scanner; null when no scan ran. */
  scanPath: string | null;
  /** Scanner/diff infrastructure failure detail; L1 fails open but records it. */
  toolError: string | null;
  /** Where scan_diff.py ran; set when the placement router chose the surface (absent for injected runners). */
  executionSurface?: QaScanExecutionSurface;
  /** Advisory partition; attached only when advisory adjudication is on (shadow, enforce), so `off` output is unchanged. */
  advisory?: WorkerQaLintAdvisory;
  /**
   * Effective view only (enforce): the remaining findings failed advisory
   * adjudication, so repair feedback ends with
   * QA_LINT_ADVISORY_REPAIR_INSTRUCTION_ENFORCE. Never set on a raw scan.
   */
  advisoryGateFailed?: true;
}

// WorkerQaLintAdvisory stays a TypeScript type: it uses the imported type QaScanFinding.
/** `llm_review` advisories versus every other (deterministic) finding of one scan. */
export interface WorkerQaLintAdvisory {
  /** detail.llm_review findings of severity warning or info: the only findings a model may adjudicate. */
  findings: QaScanFinding[];
  /** Every other finding, `llm_review` errors included; never deferred or adjudicated. */
  deterministic: QaScanFinding[];
  /** Status "warnings", no deterministic error or warning, and at least one `llm_review` warning. */
  advisoryOnly: boolean;
}

// WorkerPreQa stays a TypeScript type: it uses `WorkerRunnerValidation["status"]`, which has no exact Schema.
/** Verdict from score validation and micro-gates before QA lint (retainPreQa). */
export interface WorkerPreQa {
  status: WorkerRunnerValidation["status"];
  reasons: string[];
}

// WorkerAdvisoryResolution stays a TypeScript type: it uses the imported type QaScanFinding.
/** Enforce: advisories the adjudication accepted, and the findings that still count. */
export interface WorkerAdvisoryResolution {
  acceptedFingerprints: string[];
  remaining: QaScanFinding[];
}

export const ScopedCheckMode = Schema.Literals(["strict-object", "section-measure"])
export type ScopedCheckMode = typeof ScopedCheckMode.Type

export const ScopedUnitCheck = Schema.Struct({
  sourcePath: Schema.mutableKey(Schema.String),
  mode: Schema.mutableKey(ScopedCheckMode),
  triggerPaths: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  status: Schema.mutableKey(Schema.Literals(["passed", "failed"])),
  reasons: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  reportPath: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type ScopedUnitCheck = typeof ScopedUnitCheck.Type

export const WidenedScopedChecks = Schema.Struct({
  status: Schema.mutableKey(Schema.Literals(["passed", "failed", "skipped"])),
  /** A passing widened patch is bankable, but only tentatively until the epoch confirmation pass. */
  verdict: Schema.mutableKey(Schema.Literals(["tentative", "rejected", "not_run"])),
  reasons: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  units: Schema.mutableKey(Schema.mutable(Schema.Array(ScopedUnitCheck))),
  consumerMaps: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ headerPath: Schema.mutableKey(Schema.String), derivedFrom: Schema.mutableKey(Schema.Literals(["ninja-deps", "grep-includes"])), consumers: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))), truncated: Schema.mutableKey(Schema.Boolean) })))),
  evidencePath: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type WidenedScopedChecks = typeof WidenedScopedChecks.Type

// WorkerChangeValidation stays a TypeScript type: it intersects `WorkerRunnerValidation`, which is not a struct of this file.
export type WorkerChangeValidation = WorkerRunnerValidation & {
  qaLint: WorkerQaLint | null;
  scopedChecks?: WidenedScopedChecks;
  microGates?: WorkerMicroGates;
  /** retainPreQa (shadow, enforce): the verdict before QA lint, which the final verdict cannot give back. */
  preQa?: WorkerPreQa;
  /**
   * Enforce only. "pending": advisory-only QA findings were deferred and the
   * verdict left unflipped until adjudication; "failed": failForPendingAdvisories
   * applied today's QA failure after adjudication did not accept them.
   */
  advisoryGate?: "pending" | "failed";
  /** Enforce only: set by the worker cycle after adjudication; read through effectiveQaLint. */
  advisoryResolution?: WorkerAdvisoryResolution;
};

// ScopedUnitCheckRunnerOptions stays a TypeScript type: it uses the imported type GameBuildValidation.
export interface ScopedUnitCheckRunnerOptions {
  repoRoot: string;
  outputDir: string;
  attemptIndex: number;
  sourcePath: string;
  mode: ScopedCheckMode;
  triggerPaths: string[];
  validation?: GameBuildValidation | null;
  workspaceExec: WorkspaceExec;
}

export type ScopedUnitCheckRunner = (options: ScopedUnitCheckRunnerOptions) => Promise<ScopedUnitCheck>;

export interface WidenedValidationRunners {
  resolveHeaderConsumers?: typeof resolveHeaderConsumers;
  resolveHeaderOwner?: (headerPath: string) => Promise<string | null> | string | null;
  resolveConfigUnits?: (options: {
    repoRoot: string;
    baseRev: string;
    metadataPath: string;
  }) => Promise<string[]>;
  checkUnit?: ScopedUnitCheckRunner;
}

const ObjdiffSideRows = Schema.Struct({
  functions: Schema.mutableKey(Schema.mutable(Schema.Array(WorkerUnitScore))),
  sections: Schema.mutableKey(Schema.mutable(Schema.Array(WorkerUnitScore)))
})
type ObjdiffSideRows = typeof ObjdiffSideRows.Type

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numberValue(value: unknown, fallback = NaN): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function scoreFromRow(row: Record<string, unknown>): number {
  return objdiffRowScore(row);
}

function objectTargetFromSourcePath(
  sourcePath: string,
  validation?: GameBuildValidation | null,
  unit?: string | null,
): string | null {
  if (!sourcePath) return null;
  const withoutExtension = sourcePath.replace(/\.[^./\\]+$/, "");
  if (withoutExtension === sourcePath) return null;
  const layout = gameBuildLayout(validation);
  return (unit ? layout.objectPathForUnit(unit) : null) ?? layout.objectPathForSource(sourcePath);
}

function scoredSideRows(side: unknown): ObjdiffSideRows {
  const record = isRecord(side) ? side : {};
  const sections: WorkerUnitScore[] = [];
  const functions: WorkerUnitScore[] = [];

  for (const sectionValue of arrayValue(record.sections)) {
    const section = isRecord(sectionValue) ? sectionValue : {};
    const name = stringValue(section.name);
    const score = scoreFromRow(section);
    if (!name || !Number.isFinite(score)) continue;
    sections.push(scoreRow(name, score, finiteOptionalNumber(section.size)));
  }

  for (const symbolValue of arrayValue(record.symbols)) {
    const symbol = isRecord(symbolValue) ? symbolValue : {};
    const name = stringValue(symbol.name);
    const score = scoreFromRow(symbol);
    if (!name || !Number.isFinite(score) || !Array.isArray(symbol.instructions)) continue;
    functions.push(scoreRow(name, score, finiteOptionalNumber(symbol.size)));
  }

  return { functions, sections };
}

/** One score row; `size` only when it is known. */
function scoreRow(name: string, score: number, size: number | undefined): WorkerUnitScore {
  return size === undefined ? { name, score } : { name, score, size };
}

function finiteOptionalNumber(value: unknown): number | undefined {
  const parsed = numberValue(value, NaN);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function scoreCount(rows: ObjdiffSideRows): number {
  return rows.functions.length + rows.sections.length;
}

function chooseObjdiffRows(report: Record<string, unknown>): ObjdiffSideRows {
  const left = scoredSideRows(report.left);
  const right = scoredSideRows(report.right);
  return scoreCount(right) > scoreCount(left) ? right : left;
}

function weightedPercent(rows: WorkerUnitScore[], exactOnly = false): number | null {
  let totalSize = 0;
  let matchedSize = 0;
  for (const row of rows) {
    const size = row.size ?? 0;
    if (size <= 0) continue;
    totalSize += size;
    matchedSize += exactOnly ? (row.score >= EXACT_SCORE ? size : 0) : (size * row.score) / 100;
  }
  if (totalSize <= 0) return null;
  return Number(((matchedSize / totalSize) * 100).toFixed(6));
}

function percent(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return Number(((part / whole) * 100).toFixed(6));
}

function unitMetrics(rows: ObjdiffSideRows): WorkerUnitScore[] {
  const metrics: WorkerUnitScore[] = [];
  const textSection = rows.sections.find((section) => section.name === ".text");
  const fuzzy = textSection?.score ?? weightedPercent(rows.functions);
  if (fuzzy !== null && fuzzy !== undefined && Number.isFinite(fuzzy)) {
    metrics.push(scoreRow("fuzzy_match_percent", fuzzy, textSection?.size));
  }

  const functionBytes = rows.functions.reduce((sum, row) => sum + (row.size ?? 0), 0);
  const matchedFunctionBytes = rows.functions.reduce((sum, row) => sum + (row.score >= EXACT_SCORE ? row.size ?? 0 : 0), 0);
  const matchedCodePercent = percent(matchedFunctionBytes, functionBytes);
  if (matchedCodePercent !== null) {
    metrics.push({ name: "matched_code_percent", score: matchedCodePercent, size: functionBytes });
  }

  const dataSections = rows.sections.filter((section) => section.name !== ".text");
  const dataBytes = dataSections.reduce((sum, row) => sum + (row.size ?? 0), 0);
  const matchedDataPercent = weightedPercent(dataSections, true);
  if (matchedDataPercent !== null) {
    metrics.push({ name: "matched_data_percent", score: matchedDataPercent, size: dataBytes });
  }

  if (rows.functions.length > 0) {
    const matchedFunctions = rows.functions.filter((row) => row.score >= EXACT_SCORE).length;
    metrics.push({ name: "matched_functions_percent", score: Number(((matchedFunctions / rows.functions.length) * 100).toFixed(6)), size: rows.functions.length });
  }

  return metrics;
}

function snapshotFromObjdiffReport(params: {
  report: Record<string, unknown>;
  unit: string;
  symbol: string;
  sourcePath: string;
  objectTarget: string | null;
}): WorkerUnitScoreSnapshot | null {
  const rows = chooseObjdiffRows(params.report);
  if (rows.functions.length === 0 && rows.sections.length === 0) return null;
  const functionTarget = rows.functions.find((row) => row.name === params.symbol);
  const sectionTarget = rows.sections.find((row) => row.name === params.symbol);
  const target = params.symbol.startsWith(".")
    ? sectionTarget ?? functionTarget
    : functionTarget ?? sectionTarget;
  return {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    unit: params.unit,
    symbol: params.symbol,
    sourcePath: params.sourcePath,
    objectTarget: params.objectTarget,
    metrics: unitMetrics(rows),
    functions: rows.functions,
    sections: rows.sections,
    targetScore: target?.score ?? null,
  };
}

function unavailableFirstDiff(reason: string): WorkerFirstDiff {
  return {
    status: "unavailable",
    reason,
    score: null,
    rows: [],
    row_counts_by_kind: {},
    truncated: false,
  };
}

function objdiffTargetRow(side: Record<string, unknown>, symbol: string): Record<string, unknown> | null {
  for (const collection of [side.symbols, side.sections]) {
    for (const value of arrayValue(collection)) {
      const row = isRecord(value) ? value : {};
      if (stringValue(row.name) === symbol) return row;
    }
  }
  return null;
}

function firstDiffRowsFromTarget(
  sideName: WorkerFirstDiffRow["side"],
  target: Record<string, unknown>,
): WorkerFirstDiffRow[] {
  const rows: WorkerFirstDiffRow[] = [];
  for (const value of arrayValue(target.instructions)) {
    const entry = isRecord(value) ? value : {};
    const instruction = isRecord(entry.instruction) ? entry.instruction : {};
    const explicitKind = stringValue(entry.diff_kind);
    const hasArgDiff = entry.arg_diff !== null && entry.arg_diff !== undefined && entry.arg_diff !== false;
    const kind = explicitKind && explicitKind !== "DIFF_NONE"
      ? explicitKind
      : hasArgDiff
        ? "DIFF_ARG_MISMATCH"
        : "";
    if (!kind) continue;
    rows.push({
      side: sideName,
      address: instruction.address === null || instruction.address === undefined
        ? ""
        : String(instruction.address),
      kind,
      text: stringValue(instruction.formatted),
    });
  }

  for (const value of arrayValue(target.data_diff)) {
    const entry = isRecord(value) ? value : {};
    rows.push({
      side: sideName,
      address: "data",
      kind: stringValue(entry.kind, "DIFF"),
      text: `size=${entry.size ?? "?"}`,
    });
  }
  return rows;
}

function firstDiffFromObjdiffReport(report: Record<string, unknown>, symbol: string): WorkerFirstDiff {
  const allRows: WorkerFirstDiffRow[] = [];
  let score: number | null = null;
  let foundTarget = false;

  for (const sideName of ["left", "right"] as const) {
    const side = isRecord(report[sideName]) ? report[sideName] : {};
    const target = objdiffTargetRow(side, symbol);
    if (!target) continue;
    foundTarget = true;
    const sideScore = numberValue(target.match_percent, NaN);
    if (score === null && Number.isFinite(sideScore)) score = sideScore;
    allRows.push(...firstDiffRowsFromTarget(sideName, target));
  }

  if (!foundTarget) {
    return unavailableFirstDiff(`pre-worker first diff did not contain target ${symbol}`);
  }

  const rowCountsByKind: Record<string, number> = {};
  for (const row of allRows) {
    rowCountsByKind[row.kind] = (rowCountsByKind[row.kind] ?? 0) + 1;
  }
  return {
    status: "available",
    score,
    rows: allRows.slice(0, FIRST_DIFF_ROW_LIMIT),
    row_counts_by_kind: rowCountsByKind,
    truncated: allRows.length > FIRST_DIFF_ROW_LIMIT,
  };
}

const writeFirstDiffArtifact = (outputDir: string, firstDiff: WorkerFirstDiff) =>
  writeText(resolve(outputDir, "pre_worker_first_diff.json"), JSON.stringify(firstDiff, null, 2));

/**
 * `firstDiffFromObjdiffReport` from the sandbox reduction: the raw values
 * (score, addresses, sizes) are formatted here with the same rules.
 */
function firstDiffFromSandboxData(data: SandboxFirstDiffData, symbol: string): WorkerFirstDiff {
  if (data.targets.length === 0) return unavailableFirstDiff(`pre-worker first diff did not contain target ${symbol}`);
  let score: number | null = null;
  for (const target of data.targets) {
    const sideScore = numberValue(decodeSandboxRaw(target.match_percent), NaN);
    if (score === null && Number.isFinite(sideScore)) score = sideScore;
  }
  const rows: WorkerFirstDiffRow[] = data.rows.map((row) => {
    if (row.data) {
      const size = "size" in row ? decodeSandboxRaw(row.size) : undefined;
      return { side: row.side, address: "data", kind: row.kind, text: `size=${size ?? "?"}` };
    }
    const address = "address" in row ? decodeSandboxRaw(row.address) : undefined;
    return { side: row.side, address: address === null || address === undefined ? "" : String(address), kind: row.kind, text: row.text ?? "" };
  });
  return {
    status: "available",
    score,
    rows: rows.slice(0, FIRST_DIFF_ROW_LIMIT),
    row_counts_by_kind: { ...data.counts },
    truncated: data.total > FIRST_DIFF_ROW_LIMIT,
  };
}

const captureWorkerFirstDiff = (params: {
  repoRoot: string;
  outputDir: string;
  unit: string;
  symbol: string;
  configArgs: string[];
  workspaceExec: WorkspaceExec;
}) => Effect.gen(function* () {
  if ((yield* unitReportPlacementEffect()) === "sandbox") {
    // The full symbol report stays in the sandbox; only the bounded reduction comes back.
    const command = ["build/tools/objdiff-cli", "diff", "-p", ".", "-u", params.unit, ...params.configArgs, params.symbol, "--format", "json-pretty"];
    const reportPath = `${sandboxAttemptArtifactDir(params.outputDir)}/pre_worker_first_diff.json`;
    const job = yield* firstDiffInSandboxEffect(params.workspaceExec, { command, reportPath, symbol: params.symbol });
    const stdoutPath = resolve(params.outputDir, "pre_worker_first_diff.stdout.txt");
    const stderrPath = resolve(params.outputDir, "pre_worker_first_diff.stderr.txt");
    if ("failed" in job) {
      yield* writeText(stdoutPath, "");
      yield* writeText(stderrPath, job.error);
      return unavailableFirstDiff(`pre-worker first diff exited ${job.exitCode}: ${job.error}`);
    }
    yield* writeText(stdoutPath, job.stdout);
    yield* writeText(stderrPath, job.stderr);
    if (job.exitCode !== 0) {
      const stderr = job.stderr.trim();
      return unavailableFirstDiff(`pre-worker first diff exited ${job.exitCode}${stderr ? `: ${stderr}` : ""}`);
    }
    if (job.reportError) return unavailableFirstDiff(`could not parse pre-worker first diff: ${job.reportError}`);
    if (!job.isObject || !job.firstDiff) return unavailableFirstDiff("pre-worker first diff was not a JSON object");
    return firstDiffFromSandboxData(job.firstDiff, params.symbol);
  }
  const result = yield* runValidationCommand(
    params.repoRoot,
    [
      "build/tools/objdiff-cli",
      "diff",
      "-p",
      ".",
      "-u",
      params.unit,
      ...params.configArgs,
      params.symbol,
      "--format",
      "json-pretty",
      "-o",
      "/dev/stdout",
    ],
    resolve(params.outputDir, "pre_worker_first_diff.stdout.txt"),
    resolve(params.outputDir, "pre_worker_first_diff.stderr.txt"),
    params.workspaceExec,
  );
  if (result.exitCode !== 0) {
    const stderr = result.stderr.trim();
    return unavailableFirstDiff(
      `pre-worker first diff exited ${result.exitCode}${stderr ? `: ${stderr}` : ""}`,
    );
  }
  const parsed = yield* attempt(fromSync(() => JSON.parse(result.stdout) as unknown));
  if (!parsed.ok) return unavailableFirstDiff(`could not parse pre-worker first diff: ${errorMessage(parsed.failure)}`);
  return isRecord(parsed.value)
    ? firstDiffFromObjdiffReport(parsed.value, params.symbol)
    : unavailableFirstDiff("pre-worker first diff was not a JSON object");
});

const runValidationCommand = (
  _repoRoot: string,
  command: string[],
  stdoutPath: string,
  stderrPath: string,
  workspaceExec: WorkspaceExec,
) => Effect.gen(function* () {
  const ran = yield* attempt(fromPromise(() => workspaceExec.exec(command)));
  const result: CommandResult = ran.ok
    ? ran.value
    : { exitCode: 127, stdout: "", stderr: ran.failure instanceof Error ? ran.failure.stack ?? ran.failure.message : String(ran.failure) };
  yield* writeText(stdoutPath, result.stdout);
  yield* writeText(stderrPath, result.stderr);
  const commandResult: WorkerValidationCommandResult = { ...result, command, stdoutPath, stderrPath };
  return commandResult;
});

const runObjdiffReportCommand = (params: {
  repoRoot: string;
  command: string[];
  reportPath: string;
  stdoutPath: string;
  stderrPath: string;
  workspaceExec: WorkspaceExec;
}) => Effect.gen(function* () {
  const command = [
    ...params.command,
    "-o",
    "/dev/stdout",
  ];
  const result = yield* runValidationCommand(
    params.repoRoot,
    command,
    params.stdoutPath,
    params.stderrPath,
    params.workspaceExec,
  );
  if (result.exitCode === 0) yield* writeText(params.reportPath, result.stdout);
  return result;
});

// UnitReportRun stays a TypeScript type: it uses WorkerValidationCommandResult, which stays a TypeScript type.
interface UnitReportRun {
  unitDiff: WorkerValidationCommandResult;
  /** Host artifact: the full report (`host` placement) or `<name>.summary.json` naming the sandbox report. */
  reportPath: string;
  /** Absolute sandbox path of the full report (sandbox placement). */
  sandboxReportPath?: string;
  /** objdiff succeeded and its report reached a usable artifact. */
  ok: boolean;
  /** The report object the snapshot/rows read; null when it is not a JSON object. */
  report: Record<string, unknown> | null;
  /** Why the report is not valid JSON. */
  parseError: string | null;
}

/**
 * One objdiff unit report for the worker path. Sandbox placement (default):
 * the full report stays in the sandbox and only the rows summary comes back
 * (unit-report-summary.ts); a job that does not answer is a failed unit diff.
 * `ORCH_UNIT_REPORT_PLACEMENT=host` is the explicit opt-in to transferring and
 * parsing the full report on the host.
 */
const runUnitReport = (params: {
  repoRoot: string;
  workspaceExec: WorkspaceExec;
  outputDir: string;
  unit: string;
  /** Precomputed objdiff config args; read from build.ninja when absent. */
  configArgs?: string[];
  /** Host artifact stem under outputDir, e.g. `attempt-0.unit_diff`. */
  hostReportName: string;
}) => Effect.gen(function* () {
  const command = [
    "build/tools/objdiff-cli",
    "diff",
    "-p",
    ".",
    "-u",
    params.unit,
    ...(params.configArgs ?? (yield* objdiffReportConfigArgsEffect(params.repoRoot, params.workspaceExec))),
    "--format",
    "json-pretty",
  ];
  const stdoutPath = resolve(params.outputDir, `${params.hostReportName}.stdout.txt`);
  const stderrPath = resolve(params.outputDir, `${params.hostReportName}.stderr.txt`);
  if ((yield* unitReportPlacementEffect()) === "host") {
    const reportPath = resolve(params.outputDir, `${params.hostReportName}.json`);
    const unitDiff = yield* runObjdiffReportCommand({ repoRoot: params.repoRoot, command, reportPath, stdoutPath, stderrPath, workspaceExec: params.workspaceExec });
    if (unitDiff.exitCode !== 0 || !existsSync(reportPath)) {
      const failed: UnitReportRun = { unitDiff, reportPath, ok: false, report: null, parseError: null };
      return failed;
    }
    const read = yield* attempt(Effect.gen(function* () {
      const text = yield* fromPromise(() => readFile(reportPath, "utf8"));
      return yield* fromSync(() => JSON.parse(text) as unknown);
    }));
    const hostRun: UnitReportRun = read.ok
      ? { unitDiff, reportPath, ok: true, report: isRecord(read.value) ? read.value : null, parseError: null }
      : { unitDiff, reportPath, ok: true, report: null, parseError: errorMessage(read.failure) };
    return hostRun;
  }
  const relativeReport = `${sandboxAttemptArtifactDir(params.outputDir)}/${params.hostReportName}.json`;
  const sandboxReportPath = `${params.repoRoot.replace(/\/+$/, "")}/${relativeReport}`;
  const reportPath = resolve(params.outputDir, `${params.hostReportName}.summary.json`);
  const summarized = yield* summarizeUnitReportInSandboxEffect(params.workspaceExec, { command, reportPath: relativeReport });
  const sandboxCommand = [...command, "-o", relativeReport];
  if ("failed" in summarized) {
    yield* writeText(stdoutPath, "");
    yield* writeText(stderrPath, summarized.error);
    const failed: UnitReportRun = {
      unitDiff: { exitCode: summarized.exitCode, stdout: "", stderr: summarized.error, command: sandboxCommand, stdoutPath, stderrPath },
      reportPath,
      sandboxReportPath,
      ok: false,
      report: null,
      parseError: null,
    };
    return failed;
  }
  yield* writeText(stdoutPath, summarized.stdout);
  yield* writeText(stderrPath, summarized.stderr);
  const unitDiff = { exitCode: summarized.exitCode, stdout: summarized.stdout, stderr: summarized.stderr, command: sandboxCommand, stdoutPath, stderrPath };
  if (summarized.exitCode !== 0) {
    const failed: UnitReportRun = { unitDiff, reportPath, sandboxReportPath, ok: false, report: null, parseError: null };
    return failed;
  }
  yield* writeText(reportPath, JSON.stringify({ sandbox_report_path: sandboxReportPath, report: summarized.report }, null, 2));
  const run: UnitReportRun = { unitDiff, reportPath, sandboxReportPath, ok: true, report: summarized.report, parseError: summarized.reportError };
  return run;
});

function isSafeRepoRelativePath(path: string): boolean {
  return Boolean(path) && !isAbsolute(path) && !path.split(/[\\/]/).includes("..");
}

/**
 * The sandbox copy of the pre-attempt sources the L1 QA diff runs against in
 * the worker sandbox. Skipped for the explicit `build` placement. A failed copy
 * is not fatal here: the scan rebuilds what git can reproduce, else reports
 * the lint unavailable.
 */
const snapshotSandboxQaBaseline = (
  outputDir: string,
  paths: string[],
  workspaceExec: WorkspaceExec,
) => Effect.gen(function* () {
  const none: Pick<WorkerChangeBaseline, "sandboxQaSnapshotDir" | "sandboxQaSnapshotPaths" | "sandboxQaSnapshotRevs"> = {};
  if (paths.length === 0) return none;
  // The banned-idiom context reads this twin too, so only skip when both opt into the host.
  if ((yield* qaLintPlacementEffect()) === "build" && (yield* unitReportPlacementEffect()) === "host") return none;
  const dir = `${sandboxQaWorkDir(outputDir)}/pre_worker_source`;
  const { copied, revs } = yield* snapshotSandboxQaSourcesEffect(workspaceExec, { dir, paths });
  return copied.length > 0 || Object.keys(revs).length > 0
    ? { sandboxQaSnapshotDir: dir, sandboxQaSnapshotPaths: copied, sandboxQaSnapshotRevs: revs }
    : none;
});

const snapshotPreWorkerSources = (params: {
  repoRoot: string;
  outputDir: string;
  paths: string[];
  workspaceExec: WorkspaceExec;
}) => Effect.gen(function* () {
  const dir = resolve(params.outputDir, "pre_worker_source");
  const copied: string[] = [];
  for (const relPath of new Set(params.paths)) {
    if (!isSafeRepoRelativePath(relPath)) continue;
    const destination = resolve(dir, relPath);
    // A failed copy only degrades the QA lint scan to "skipped" later;
    // baseline capture must never fail on it.
    const copy = yield* attempt(Effect.gen(function* () {
      const contents = yield* readWorkspaceText(params.repoRoot, relPath, params.workspaceExec);
      yield* makeDir(dirname(destination));
      yield* writeText(destination, contents);
    }));
    if (copy.ok) copied.push(relPath);
  }
  return { dir, copied };
});

/** The parameters of the pre-worker baseline capture. */
export interface CaptureWorkerChangeBaselineParams {
  repoRoot: string;
  outputDir: string;
  target: Record<string, unknown>;
  dryRun?: boolean | undefined;
  /** Additional repo-relative paths to snapshot for the L1 QA lint diff. */
  extraPaths?: string[] | undefined;
  captureUndefinedSymbols?: boolean | undefined;
  validation?: GameBuildValidation | null | undefined;
  workspaceExec: WorkspaceExec;
  /** The game's stack-frame policy; `stop_at_frame` also captures the stack reference object and classification. */
  stackFramePolicy?: StackFramePolicy | null | undefined;
  /** Injectable stack_check.py runner; defaults to the toolpack copy in the sandbox. */
  stackCheckRunner?: StackCheckRunner | undefined;
}

export function captureWorkerChangeBaseline(params: CaptureWorkerChangeBaselineParams): Promise<WorkerChangeBaseline> {
  return runPromise(captureWorkerChangeBaselineEffect(params));
}

export const captureWorkerChangeBaselineEffect = (params: CaptureWorkerChangeBaselineParams) => Effect.gen(function* () {
  yield* makeDir(params.outputDir);
  const unit = stringValue(params.target.unit);
  const symbol = stringValue(params.target.symbol);
  const sourcePath = stringValue(params.target.source_path);
  const objectTarget = objectTargetFromSourcePath(sourcePath, params.validation, unit);
  const reasons: string[] = [];

  if (params.dryRun) {
    const firstDiff = unavailableFirstDiff("dry-run agents do not execute pre-worker first diff");
    yield* writeFirstDiffArtifact(params.outputDir, firstDiff);
    const dryRun: WorkerChangeBaseline = {
      status: "snapshot_unavailable",
      reasons: ["dry-run agents do not execute pre-worker same-unit baseline validation"],
      snapshot: null,
      firstDiff,
      objectTarget,
    };
    return dryRun;
  }

  const sourceSnapshot = yield* snapshotPreWorkerSources({
    repoRoot: params.repoRoot,
    outputDir: params.outputDir,
    paths: [sourcePath, ...(params.extraPaths ?? [])],
    workspaceExec: params.workspaceExec,
  });
  const sourceSnapshotDir = sourceSnapshot.dir;
  const sourceSnapshotPaths = sourceSnapshot.copied;
  const sandboxQaSnapshot = yield* snapshotSandboxQaBaseline(params.outputDir, sourceSnapshotPaths, params.workspaceExec);

  if (!unit) reasons.push("target unit is missing");
  if (!symbol) reasons.push("target symbol is missing");
  if (!sourcePath) reasons.push("target source_path is missing");
  if (!objectTarget) reasons.push("could not derive object target from target source_path");
  if (reasons.length > 0 || !objectTarget) {
    const firstDiff = unavailableFirstDiff(reasons.join("; "));
    yield* writeFirstDiffArtifact(params.outputDir, firstDiff);
    const incomplete: WorkerChangeBaseline = { status: "snapshot_unavailable", reasons, snapshot: null, firstDiff, objectTarget, sourceSnapshotDir, sourceSnapshotPaths, ...sandboxQaSnapshot };
    return incomplete;
  }

  const objectBuild = yield* runValidationCommand(
    params.repoRoot,
    ["ninja", objectTarget],
    resolve(params.outputDir, "pre_worker_object_build.stdout.txt"),
    resolve(params.outputDir, "pre_worker_object_build.stderr.txt"),
    params.workspaceExec,
  );
  if (objectBuild.exitCode !== 0) {
    const firstDiff = unavailableFirstDiff(`pre-worker object build exited ${objectBuild.exitCode}`);
    yield* writeFirstDiffArtifact(params.outputDir, firstDiff);
    const buildFailed: WorkerChangeBaseline = {
      status: "build_failed",
      reasons: [`pre-worker object build exited ${objectBuild.exitCode}`],
      snapshot: null,
      firstDiff,
      objectTarget,
      objectBuild,
      sourceSnapshotDir,
      sourceSnapshotPaths,
      ...sandboxQaSnapshot,
    };
    return buildFailed;
  }

  // The pre-attempt object is the symbol gate's baseline: copy it aside now,
  // before the attempt's build overwrites it. Fail-open like the other captures.
  let symbolBaselineDir: string | null = null;
  if (params.validation?.symbolCheck && SYMBOL_CHECK_SOURCE_RE.test(sourcePath)) {
    const snapshot = yield* snapshotBaselineObjectsEffect({ exec: (command, options) => params.workspaceExec.exec(command, options), files: [sourcePath], dir: SYMBOL_BASELINE_DIR });
    yield* writeText(resolve(params.outputDir, "pre_worker_symbol_baseline.txt"), `${snapshot.stdout}\n${snapshot.stderr}`);
    if (snapshot.exitCode === 0) symbolBaselineDir = SYMBOL_BASELINE_DIR;
  }

  const stackBaseline = stopsAtFrame(params.stackFramePolicy)
    ? yield* captureStackBaseline({
        workspaceExec: params.workspaceExec,
        runner: params.stackCheckRunner ?? workspaceStackCheckRunner(params.workspaceExec),
        objectTarget,
        unit,
        symbol,
        validation: params.validation ?? null,
      })
    : {};

  const reportConfigArgs = yield* objdiffReportConfigArgsEffect(params.repoRoot, params.workspaceExec);
  const captured = yield* attempt(captureWorkerFirstDiff({
    repoRoot: params.repoRoot,
    outputDir: params.outputDir,
    unit,
    symbol,
    configArgs: reportConfigArgs,
    workspaceExec: params.workspaceExec,
  }));
  const firstDiff: WorkerFirstDiff = captured.ok
    ? captured.value
    : unavailableFirstDiff(`could not capture pre-worker first diff: ${errorMessage(captured.failure)}`);
  yield* writeFirstDiffArtifact(params.outputDir, firstDiff);

  let undefinedSymbols: string[] | null = null;
  let undefinedSymbolsError: string | null = null;
  if (params.captureUndefinedSymbols) {
    const listed = yield* listUndefinedSymbolsEffect({ objectPath: objectTarget, workspaceExec: params.workspaceExec });
    undefinedSymbols = listed.symbols;
    undefinedSymbolsError = listed.error;
  }

  const unitReport = yield* runUnitReport({
    repoRoot: params.repoRoot,
    workspaceExec: params.workspaceExec,
    outputDir: params.outputDir,
    unit,
    configArgs: reportConfigArgs,
    hostReportName: "pre_worker_unit_diff",
  });
  const { unitDiff } = unitReport;
  const diffPath = unitReport.reportPath;
  if (!unitReport.ok) {
    const unavailable: WorkerChangeBaseline = {
      status: "snapshot_unavailable",
      reasons: [`pre-worker unit diff exited ${unitDiff.exitCode}`],
      snapshot: null,
      firstDiff,
      diffPath,
      objectTarget,
      objectBuild,
      unitDiff,
      sourceSnapshotDir,
      sourceSnapshotPaths,
      ...sandboxQaSnapshot,
      undefinedSymbols,
      undefinedSymbolsError,
      symbolBaselineDir,
      ...stackBaseline,
    };
    return unavailable;
  }

  if (unitReport.parseError) reasons.push(`could not parse pre-worker unit diff: ${unitReport.parseError}`);
  const snapshot = unitReport.report ? snapshotFromObjdiffReport({ report: unitReport.report, unit, symbol, sourcePath, objectTarget }) : null;
  if (!snapshot) {
    const unusable: WorkerChangeBaseline = {
      status: "snapshot_unavailable",
      reasons: reasons.length > 0 ? reasons : ["pre-worker unit diff did not contain usable same-unit scores"],
      snapshot: null,
      firstDiff,
      diffPath,
      objectTarget,
      objectBuild,
      unitDiff,
      sourceSnapshotDir,
      sourceSnapshotPaths,
      ...sandboxQaSnapshot,
      undefinedSymbols,
      undefinedSymbolsError,
      symbolBaselineDir,
      ...stackBaseline,
    };
    return unusable;
  }

  const snapshotPath = resolve(params.outputDir, "pre_worker_unit_snapshot.json");
  yield* writeText(snapshotPath, JSON.stringify(snapshot, null, 2));
  const available: WorkerChangeBaseline = {
    status: "available",
    reasons: [],
    snapshot,
    firstDiff,
    snapshotPath,
    diffPath,
    objectTarget,
    objectBuild,
    unitDiff,
    sourceSnapshotDir,
    sourceSnapshotPaths,
    ...sandboxQaSnapshot,
    undefinedSymbols,
    undefinedSymbolsError,
    symbolBaselineDir,
    ...stackBaseline,
  };
  return available;
});

/**
 * Post-attempt hook: add newly discovered out-of-write-set paths to the
 * baseline's pre-worker source snapshot so the per-attempt L1 QA lint diff
 * covers them. The pre-worker content is recovered from `git show HEAD:<path>`
 * — the worker worktree is created clean at the claim base rev, and callers
 * only pass paths that carried no pre-attempt modifications, so HEAD content
 * is the pre-worker content. Mutates the baseline in place (the baseline
 * object is threaded through every attempt of the worker loop) and returns
 * the paths actually added.
 */
export const extendWorkerChangeBaselineSourceSnapshotEffect = (params: ExtendBaselineSnapshotParams) => Effect.gen(function* () {
  const dir = params.baseline.sourceSnapshotDir;
  const added: string[] = [];
  if (!dir) return added;
  const existing = new Set(params.baseline.sourceSnapshotPaths ?? []);
  for (const relPath of new Set(params.extraPaths)) {
    if (!isSafeRepoRelativePath(relPath) || existing.has(relPath)) continue;
    const shown = yield* attempt(fromPromise(() => params.workspaceExec.exec(["git", "show", `HEAD:${relPath}`])));
    if (!shown.ok) continue;
    const show: CommandResult = shown.value;
    // A path absent at HEAD (worker-created file) has no pre-worker content;
    // skipping only degrades QA visibility for that path, never fails capture.
    if (show.exitCode !== 0) continue;
    const destination = resolve(dir, relPath);
    // Same fail-open contract as snapshotPreWorkerSources.
    const copy = yield* attempt(Effect.gen(function* () {
      yield* makeDir(dirname(destination));
      yield* writeText(destination, show.stdout);
    }));
    if (!copy.ok) continue;
    added.push(relPath);
    // Keep the sandbox twin in step (same HEAD content, raw bytes); a miss
    // leaves the path unreproducible and the sandbox lint unavailable.
    const sandboxDir = params.baseline.sandboxQaSnapshotDir;
    const restored: Record<string, string> = sandboxDir ? yield* restoreSandboxQaSnapshotFromGitEffect(params.workspaceExec, { dir: sandboxDir, entries: [{ path: relPath, rev: "HEAD" }] }) : {};
    const restoredRev = restored[relPath];
    if (restoredRev) {
      params.baseline.sandboxQaSnapshotPaths = [...(params.baseline.sandboxQaSnapshotPaths ?? []), relPath];
      params.baseline.sandboxQaSnapshotRevs = { ...params.baseline.sandboxQaSnapshotRevs, [relPath]: restoredRev };
    }
  }
  if (added.length > 0) {
    params.baseline.sourceSnapshotPaths = [...(params.baseline.sourceSnapshotPaths ?? []), ...added];
  }
  return added;
});

/** The baseline to extend and the paths to add to its pre-worker source snapshot. */
export interface ExtendBaselineSnapshotParams {
  repoRoot: string;
  baseline: WorkerChangeBaseline;
  extraPaths: string[];
  workspaceExec: WorkspaceExec;
}

/** Post-attempt hook (see extendWorkerChangeBaselineSourceSnapshotEffect); returns the paths actually added. */
export function extendWorkerChangeBaselineSourceSnapshot(params: ExtendBaselineSnapshotParams): Promise<string[]> {
  return runPromise(extendWorkerChangeBaselineSourceSnapshotEffect(params));
}

function scoreMap(rows: WorkerUnitScore[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows) map.set(row.name, row.score);
  return map;
}

function compareRows(params: {
  kind: "unit" | "function" | "section";
  unit: string;
  beforeRows: WorkerUnitScore[];
  afterRows: WorkerUnitScore[];
  regressions: NonNullable<WorkerRunnerValidation["regressions"]>;
  improvements: NonNullable<WorkerRunnerValidation["improvements"]>;
  reasons: string[];
  ignoreRegression?: ((item: string, beforeScore: number, afterScore: number) => boolean) | undefined;
}): void {
  const before = scoreMap(params.beforeRows);
  const after = scoreMap(params.afterRows);
  for (const [item, beforeScore] of before) {
    const afterScore = after.get(item) ?? 0;
    if (afterScore + SCORE_EPSILON < beforeScore) {
      if (params.ignoreRegression?.(item, beforeScore, afterScore)) continue;
      params.regressions.push({ kind: params.kind, unit: params.unit, item, before: beforeScore, after: afterScore });
      if (beforeScore >= EXACT_SCORE && afterScore < EXACT_SCORE) {
        params.reasons.push(`already-exact ${params.kind} regressed: ${item} ${beforeScore} -> ${afterScore}`);
      }
    } else if (afterScore > beforeScore + SCORE_EPSILON) {
      params.improvements.push({ kind: params.kind, unit: params.unit, item, before: beforeScore, after: afterScore });
    }
  }
}

export function compareWorkerUnitSnapshots(params: {
  before: WorkerUnitScoreSnapshot;
  after: WorkerUnitScoreSnapshot;
  claimedExact: boolean;
  summaryPath?: string | undefined;
  reportPath?: string | undefined;
  baselinePath?: string | undefined;
  /**
   * Enforce, target with open verification (certification-lane.ts): an
   * attempt that does not raise the target score stays `passed` with a
   * pending lane (when nothing but the target moved down), for the steering
   * gate to certify or `resolveCertificationLane` to reject.
   */
  certificationLane?: CertificationLaneOptions["reason"] | null;
}): WorkerRunnerValidation {
  const regressions: NonNullable<WorkerRunnerValidation["regressions"]> = [];
  const improvements: NonNullable<WorkerRunnerValidation["improvements"]> = [];
  const reasons: string[] = [];
  const beforeTarget = params.before.targetScore;
  const afterTarget = params.after.targetScore;
  const targetHasScores = beforeTarget !== null && afterTarget !== null;
  const targetImproved = targetHasScores && afterTarget > beforeTarget + SCORE_EPSILON;
  const targetReachedExact = targetHasScores && beforeTarget < EXACT_SCORE && afterTarget >= EXACT_SCORE;
  const targetIsExact = targetHasScores && afterTarget >= EXACT_SCORE;
  const targetRegressed = targetHasScores && afterTarget + SCORE_EPSILON < beforeTarget;
  const sectionTarget = params.before.symbol.startsWith(".");
  // The runner owns the durable outcome: a measured official improvement is
  // accepted progress even when the model over-claimed exact. The over-claim
  // is surfaced in reasons and target.exact stays truthful, so the recorded
  // result downgrades to "improved" instead of discarding real score movement.
  //
  // If the pre-worker worktree is already exact, treat an exact post-worker
  // target as accepted too. This happens when the admission board is stale but
  // the harness worktree already contains the exact source.
  const targetAccepted = targetImproved || targetReachedExact || targetIsExact;
  // The lane only applies to a non-section target with scores that the score rule would reject.
  const lane = params.certificationLane && !sectionTarget && targetHasScores && (targetRegressed || !targetAccepted)
    ? params.certificationLane
    : null;
  const laneIgnores = (kind: "unit" | "function" | "section") => (item: string) => lane !== null && laneTargetDrivenRegression(kind, item, params.before.symbol);

  compareRows({
    kind: "unit",
    unit: params.before.unit,
    beforeRows: params.before.metrics,
    afterRows: params.after.metrics,
    regressions,
    improvements,
    reasons,
    ignoreRegression: sectionTarget ? (item) => item === "matched_data_percent" : lane ? laneIgnores("unit") : undefined,
  });
  compareRows({
    kind: "function",
    unit: params.before.unit,
    beforeRows: params.before.functions,
    afterRows: params.after.functions,
    regressions,
    improvements,
    reasons,
    ignoreRegression: sectionTarget ? (_item, beforeScore) => beforeScore < EXACT_SCORE : lane ? laneIgnores("function") : undefined,
  });
  compareRows({
    kind: "section",
    unit: params.before.unit,
    beforeRows: params.before.sections,
    afterRows: params.after.sections,
    regressions,
    improvements,
    reasons,
    ignoreRegression: lane ? laneIgnores("section") : undefined,
  });

  let status: WorkerRunnerValidation["status"] = "passed";
  let certificationLane: WorkerRunnerValidation["certificationLane"];
  if (lane && regressions.length === 0) {
    const scoreStatus = targetRegressed ? "target_regressed" : "no_official_score_change";
    const scoreReasons = [
      targetRegressed
        ? `target ${params.before.symbol} regressed from ${beforeTarget} to ${afterTarget}`
        : `target ${params.before.symbol} did not improve in runner-owned same-unit validation`,
    ];
    certificationLane = { reason: lane, scoreStatus, scoreReasons, outcome: "pending" };
    reasons.push(
      `${CERTIFICATION_LANE_REASON_PREFIX} target ${params.before.symbol} ${beforeTarget} -> ${afterTarget} is checked by the steering gate instead of the score (${lane}); accepted only if certified`,
    );
  } else if (!targetHasScores) {
    status = "no_official_score_change";
    reasons.push(`target symbol score unavailable in ${beforeTarget === null ? "baseline" : "current"} same-unit snapshot`);
  } else if (targetRegressed) {
    status = "target_regressed";
    reasons.push(`target ${params.before.symbol} regressed from ${beforeTarget} to ${afterTarget}`);
  } else if (regressions.length > 0) {
    status = "same_unit_regression";
    reasons.push(`${regressions.length} same-unit score regression(s) detected`);
  } else if (!targetAccepted) {
    status = "no_official_score_change";
    reasons.push(
      params.claimedExact
        ? `target ${params.before.symbol} did not reach exact in runner-owned same-unit validation`
        : `target ${params.before.symbol} did not improve in runner-owned same-unit validation`,
    );
  } else if (params.claimedExact && targetHasScores && afterTarget < EXACT_SCORE) {
    reasons.push(
      `target ${params.before.symbol} improved from ${beforeTarget} to ${afterTarget} but did not reach exact as claimed; runner records improved progress`,
    );
  }

  return {
    status,
    reasons,
    target: {
      unit: params.before.unit,
      symbol: params.before.symbol,
      before: beforeTarget,
      after: afterTarget,
      improved: Boolean(targetImproved),
      exact: Boolean(targetIsExact),
    },
    regressions,
    improvements,
    ...(certificationLane ? { certificationLane } : {}),
    summaryPath: params.summaryPath,
    reportPath: params.reportPath,
    baselinePath: params.baselinePath,
  };
}

const STACK_REFERENCE_DIR = "build/.stack_ref";

function stackReferencePath(objectTarget: string): string {
  return `${STACK_REFERENCE_DIR}/${objectTarget.replaceAll("\\", "/").replace(/^\.\//, "").replaceAll("/", "__")}`;
}

/** Copies an object inside the workspace; the error text, or null on success. */
const copyWorkspaceObject = (workspaceExec: WorkspaceExec, from: string, to: string): Effect.Effect<string | null> =>
  attempt(Effect.gen(function* () {
    const mkdirResult = yield* fromPromise(() => workspaceExec.exec(["mkdir", "-p", dirname(to)], { timeoutMs: 30_000 }));
    if (mkdirResult.exitCode !== 0) return mkdirResult.stderr.trim() || `mkdir exited ${mkdirResult.exitCode}`;
    const copy = yield* fromPromise(() => workspaceExec.exec(["cp", from, to], { timeoutMs: 30_000 }));
    return copy.exitCode === 0 ? null : copy.stderr.trim() || `cp exited ${copy.exitCode}`;
  })).pipe(Effect.map((copied) => (copied.ok ? copied.value : errorMessage(copied.failure))));

function warnStackCheck(message: string): void {
  console.warn(`[stack-policy] ${message}; keeping the normal score rules`);
}

/**
 * stop_at_frame, pre-worker: keep a copy of the object as the perturbation
 * reference and classify what the target still has to match. Fails open.
 */
const captureStackBaseline = (params: {
  workspaceExec: WorkspaceExec;
  runner: StackCheckRunner;
  objectTarget: string;
  unit: string;
  symbol: string;
  validation?: GameBuildValidation | null;
}) => Effect.gen(function* () {
  const warnings: string[] = [];
  const reference = stackReferencePath(params.objectTarget);
  const copyError = yield* copyWorkspaceObject(params.workspaceExec, params.objectTarget, reference);
  if (copyError) warnings.push(`could not keep the pre-worker object as the stack reference: ${copyError}`);
  let stackRemaining: StackRemaining | null = null;
  const targetObject = targetObjectPathForUnit(params.unit, params.validation);
  if (!targetObject) {
    warnings.push(`no target object path for unit ${params.unit}`);
  } else if (!params.symbol.startsWith(".")) {
    const compared = yield* compareStackObjectsEffect(params.runner, params.objectTarget, targetObject);
    if (compared.ok) stackRemaining = stackRemainingForSymbol(compared.value, params.symbol);
    else warnings.push(compared.error);
  }
  for (const warning of warnings) warnStackCheck(warning);
  const baseline: Pick<WorkerChangeBaseline, "stackReferenceObject" | "stackRemaining" | "stackWarnings"> = { stackReferenceObject: copyError ? null : reference, stackRemaining, stackWarnings: warnings };
  return baseline;
});

/**
 * stop_at_frame, per attempt: classify the target against the target object
 * (stack-only = done), and the attempt against the reference object (every
 * changed function stack-only = banned perturbation). With at most
 * STACK_HUNK_CHECK_MAX_HUNKS hunks, a leave-one-out pass names any hunk whose
 * only effect is the stack frame. Every checker failure fails open.
 */
export const evaluateWorkerStackPolicyEffect = (params: WorkerStackPolicyParams) => Effect.gen(function* () {
  const warnings: string[] = [];
  let unavailable = false;
  let remaining: StackRemaining | null = null;
  const targetObject = targetObjectPathForUnit(params.unit, params.validation);
  if (!targetObject) {
    warnings.push(`no target object path for unit ${params.unit}`);
  } else if (!params.symbol.startsWith(".")) {
    const compared = yield* compareStackObjectsEffect(params.runner, params.objectTarget, targetObject);
    if (compared.ok) remaining = stackRemainingForSymbol(compared.value, params.symbol);
    else {
      unavailable = true;
      warnings.push(compared.error);
    }
  }

  let perturbation: WorkerStackPolicyResult["perturbation"] = null;
  if (params.baseline.stackReferenceObject) {
    const compared = yield* compareStackObjectsEffect(params.runner, params.baseline.stackReferenceObject, params.objectTarget);
    if (compared.ok) perturbation = stackPerturbation(compared.value);
    else {
      unavailable = true;
      warnings.push(compared.error);
    }
  } else {
    warnings.push("no stack reference object; perturbation check skipped");
  }

  let hunks: WorkerStackPolicyResult["hunks"] = null;
  if (!perturbation?.stackOnly && (perturbation?.changedFunctions.length ?? 0) > 0) {
    const diffText = params.postAttemptDiffText ?? "";
    const count = countDiffHunks(diffText);
    const paths = changedSourcePathsFromDiff(diffText);
    if (count === 0 || paths.length === 0) {
      hunks = { status: "skipped", count, reason: "no source hunks in the attempt diff", stackOnly: [] };
    } else if (!params.baseRevision) {
      hunks = { status: "skipped", count, reason: "no claim base revision", stackOnly: [] };
    } else if (count > STACK_HUNK_CHECK_MAX_HUNKS) {
      hunks = { status: "skipped", count, reason: `more than ${STACK_HUNK_CHECK_MAX_HUNKS} hunks`, stackOnly: [] };
    } else {
      const checked = yield* checkStackHunksEffect(params.runner, { baseRevision: params.baseRevision, paths });
      if (checked.ok) {
        hunks = { status: "evaluated", count, stackOnly: checked.value.filter((hunk) => hunk.class === "stack_only") };
      } else {
        warnings.push(checked.error);
        hunks = { status: "unavailable", count, reason: checked.error, stackOnly: [] };
      }
    }
  }

  const rejectedByFunctions = perturbation?.stackOnly === true;
  const rejectedByHunks = (hunks?.stackOnly.length ?? 0) > 0;
  const reason = rejectedByFunctions
    ? stackOnlyPerturbationReason({ functions: perturbation!.stackOnlyFunctions })
    : rejectedByHunks
      ? stackOnlyPerturbationReason({ hunks: hunks!.stackOnly })
      : null;
  for (const warning of warnings) warnStackCheck(warning);
  const result: WorkerStackPolicyResult = {
    policy: "stop_at_frame",
    status: unavailable ? "unavailable" : "evaluated",
    warnings,
    remaining,
    targetStackOnly: remaining?.class === "stack_only",
    perturbation,
    hunks,
    rejected: rejectedByFunctions || rejectedByHunks,
    reason,
  };
  return result;
});

/** The parameters of the per-attempt stack policy check. */
export interface WorkerStackPolicyParams {
  runner: StackCheckRunner;
  baseline: WorkerChangeBaseline;
  objectTarget: string;
  unit: string;
  symbol: string;
  validation?: GameBuildValidation | null | undefined;
  postAttemptDiffText?: string | undefined;
  baseRevision?: string | null | undefined;
}

/** stop_at_frame, per attempt (see evaluateWorkerStackPolicyEffect). Every checker failure fails open. */
export function evaluateWorkerStackPolicy(params: WorkerStackPolicyParams): Promise<WorkerStackPolicyResult> {
  return runPromise(evaluateWorkerStackPolicyEffect(params));
}

/** A rejected stack-only perturbation fails the attempt; anything else only records the classification. */
export function applyStackPolicyToValidation<T extends WorkerRunnerValidation>(validation: T, stackPolicy: WorkerStackPolicyResult): T {
  if (!stackPolicy.rejected) return { ...validation, stackPolicy };
  return {
    ...validation,
    status: "stack_only_perturbation",
    reasons: [...validation.reasons, stackPolicy.reason ?? stackOnlyPerturbationReason({})],
    stackPolicy,
  };
}

/** stop_at_frame: an accepted attempt's object becomes the reference for the next perturbation check. */
export const promoteWorkerStackReferenceEffect = (params: {
  workspaceExec: WorkspaceExec;
  baseline: WorkerChangeBaseline;
}): Effect.Effect<void> => Effect.gen(function* () {
  const reference = params.baseline.stackReferenceObject;
  const objectTarget = params.baseline.objectTarget;
  if (!reference || !objectTarget) return;
  const error = yield* copyWorkspaceObject(params.workspaceExec, objectTarget, reference);
  if (error) {
    // A stale reference would compare later attempts against an older object; drop it instead.
    params.baseline.stackReferenceObject = null;
    warnStackCheck(`could not promote the accepted object to the stack reference: ${error}`);
  }
});

/** stop_at_frame: an accepted attempt's object becomes the reference for the next perturbation check. */
export function promoteWorkerStackReference(params: { workspaceExec: WorkspaceExec; baseline: WorkerChangeBaseline }): Promise<void> {
  return runPromise(promoteWorkerStackReferenceEffect(params));
}

/**
 * Rewrite a `git diff --no-index <preCopy> <current>` header so scan_diff.py
 * sees the repo-relative path (`a/src/melee/... b/src/melee/...`) instead of
 * the absolute snapshot/worktree paths. Returns "" when the diff has no hunks
 * (identical or binary files).
 */
export function rewriteNoIndexDiffPaths(diffText: string, repoRelativePath: string): string {
  const lines = diffText.split("\n");
  const hunkStart = lines.findIndex((line) => line.startsWith("@@"));
  if (hunkStart === -1) return "";
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return [
    `diff --git a/${repoRelativePath} b/${repoRelativePath}`,
    `--- a/${repoRelativePath}`,
    `+++ b/${repoRelativePath}`,
    ...lines.slice(hunkStart),
  ].join("\n");
}

export function qaLintFromInvocation(invocation: QaScanInvocation, scanPath: string | null): WorkerQaLint {
  const lint = qaLintVerdictFromInvocation(invocation, scanPath);
  return invocation.executionSurface ? { ...lint, executionSurface: invocation.executionSurface } : lint;
}

function qaLintVerdictFromInvocation(invocation: QaScanInvocation, scanPath: string | null): WorkerQaLint {
  const findings = invocation.result?.findings ?? [];
  if (invocation.toolError !== null) {
    // L1 fails open on scanner infrastructure failure (L2 fails closed): a
    // broken environment must not mass-reject worker attempts, but the failure
    // is recorded so operators can see the gate was blind.
    return { status: "tool_unavailable", exitCode: invocation.exitCode, findings, scanPath, toolError: invocation.toolError };
  }
  const hasErrorFindings = findings.some((finding) => finding.severity === "error");
  if (invocation.exitCode === 1 || hasErrorFindings) {
    return { status: "violations", exitCode: invocation.exitCode, findings, scanPath, toolError: null };
  }
  if (invocation.exitCode === 2) {
    return { status: "warnings", exitCode: invocation.exitCode, findings, scanPath, toolError: null };
  }
  return { status: "clean", exitCode: invocation.exitCode, findings, scanPath, toolError: null };
}

/**
 * Split a scan into `llm_review` advisories and deterministic findings. Only
 * a "warnings" scan whose every warning is an advisory is advisory-only:
 * info findings (advisory or not) never block, and an `llm_review` error is
 * deterministic, so it can never be deferred to a model.
 */
export function qaLintAdvisoryPartition(qaLint: Pick<WorkerQaLint, "status" | "findings">): WorkerQaLintAdvisory {
  const findings = qaLint.findings.filter(isAdvisoryFinding);
  const deterministic = qaLint.findings.filter((finding) => !isAdvisoryFinding(finding));
  const advisoryOnly = qaLint.status === "warnings"
    && !deterministic.some((finding) => finding.severity === "error" || finding.severity === "warning")
    && findings.some((finding) => finding.severity === "warning");
  return { findings, deterministic, advisoryOnly };
}

function withQaLintAdvisory(qaLint: WorkerQaLint): WorkerQaLint {
  return { ...qaLint, advisory: qaLintAdvisoryPartition(qaLint) };
}

export const QA_LINT_REPAIR_INSTRUCTION =
  "QA gates win over match %: an attempt that keeps any QA finding will never be accepted, at any score. First try a compliant idiom that preserves the match inside your claimed write set (game assert/report macros, inline helpers with evidence at this site), including typing in-slice code to the foreign types already present on the base ref. When that measurably fails because the canonical fix is a declaration in the owning header or a symbols.txt/splits.txt update, never substitute a source-local shim: if write-set widening is enabled, submit a structured widening_request with the mismatched declaration, objdiff evidence, expected owner, and why the lower rung failed. Until the runner authorizes it, an edit outside the write set is dropped at patch capture. If widening is disabled, denied, or routed at rung 4, state \"exact requires cross-file edit to <path>\" in your note's blockers and return the best gate-clean version confined to your write set. If the match truly requires the banned pattern, remove the pattern and return the best gate-clean version — a lower match % is the successful outcome. Do not re-add maintainer-rejected patterns, and do not resubmit an unchanged diff: if no gate-clean improvement is possible, say so in your note's blockers with the reason.";

/** Enforce only: replaces QA_LINT_REPAIR_INSTRUCTION when the remaining QA findings are `llm_review` advisories that adjudication did not accept. */
export const QA_LINT_ADVISORY_REPAIR_INSTRUCTION_ENFORCE =
  "The QA findings above are llm_review advisories that the reviewer did not accept; the runner validation reasons name each rejected advisory and why (justification missing, judged unjustified, unclear, reviewer unavailable, or insufficient time). An advisory may stay only when matching the original binary requires it. For each rejected advisory, either remove the flagged pattern and return the best gate-clean version inside your claimed write set (a lower match % is a successful outcome), or keep it and record it in your note's kept_advisories as { rule_id, file, line, justification }, one entry per finding, citing concrete evidence: the objdiff result, and the instruction, register or stack offset the pattern produces, and why the cleaner alternative does not match. A missing, vague or unclear justification fails the attempt like any other QA finding, and so does a reviewer that is unavailable or runs out of time. Do not resubmit an unchanged diff with a justification the reviewer already rejected.";

function qaLintRequiresRepair(qaLint: WorkerQaLint | null | undefined): qaLint is WorkerQaLint {
  return qaLint?.status === "violations" || qaLint?.status === "warnings";
}

/** Worker-facing repair feedback: one verbatim reason per finding plus the standing instruction. */
function qaLintFindingRepairDetail(finding: QaScanFinding): string {
  const detail = isRecord(finding.detail) ? finding.detail : {};
  const parts: string[] = [];
  const repairHint = stringValue(detail.repair_hint);
  if (repairHint) parts.push(`repair_hint: ${repairHint}`);

  const dataOrderingRepair = isRecord(detail.data_ordering_repair) ? detail.data_ordering_repair : null;
  if (dataOrderingRepair) {
    const kind = stringValue(dataOrderingRepair.kind);
    const when = stringValue(dataOrderingRepair.when);
    const tool = stringValue(dataOrderingRepair.tool);
    const command = stringValue(dataOrderingRepair.command);
    const repairParts = [
      kind ? `kind=${kind}` : "",
      when ? `when=${when}` : "",
      tool ? `tool=${tool}` : "",
      command ? `command=${command}` : "",
    ].filter(Boolean);
    if (repairParts.length > 0) parts.push(`data_ordering_repair: ${repairParts.join("; ")}`);
  }

  const suggestedTool = detail.suggested_tool;
  if (typeof suggestedTool === "string" && suggestedTool.trim()) {
    parts.push(`suggested_tool: ${suggestedTool.trim()}`);
  } else if (isRecord(suggestedTool)) {
    const tool = stringValue(suggestedTool.tool ?? suggestedTool.id);
    const command = stringValue(suggestedTool.command);
    const suggestedParts = [tool ? `tool=${tool}` : "", command ? `command=${command}` : ""].filter(Boolean);
    if (suggestedParts.length > 0) parts.push(`suggested_tool: ${suggestedParts.join("; ")}`);
  }

  return parts.length > 0 ? ` repair: ${parts.join(" | ")}` : "";
}

export function qaLintRepairReasons(qaLint: WorkerQaLint | null | undefined): string[] {
  if (!qaLintRequiresRepair(qaLint)) return [];
  const reasons = qaLint.findings.map(
    (finding) =>
      `qa_lint_finding: ${finding.severity} ${finding.rule_id} at ${finding.file}:${finding.line} — ${finding.message} [standard: ${finding.standard_id ?? "unknown"}] excerpt: ${finding.excerpt}${qaLintFindingRepairDetail(finding)}`,
  );
  if (reasons.length === 0) {
    reasons.push(`qa_lint_finding: scan_diff gate failed (exit ${qaLint.exitCode ?? "unknown"}) without parseable findings`);
  }
  reasons.push(qaLint.advisoryGateFailed ? QA_LINT_ADVISORY_REPAIR_INSTRUCTION_ENFORCE : QA_LINT_REPAIR_INSTRUCTION);
  return reasons;
}

/** Today's QA failure: a passed verdict turns failed and one reason names the finding count. */
function withQaLintFailure<T extends WorkerRunnerValidation>(validation: T, qaLint: WorkerQaLint | null): T & { qaLint: WorkerQaLint | null } {
  return {
    ...validation,
    status: validation.status === "passed" ? "failed" : validation.status,
    reasons: [
      ...validation.reasons,
      `qa lint found ${qaLint?.findings.length ?? 0} QA finding(s) requiring repair (gate exit ${qaLint?.exitCode ?? "unknown"})`,
    ],
    qaLint,
  };
}

/**
 * Fold the L1 QA lint outcome into the runner validation verdict. A
 * score-improving attempt that re-adds or leaves a maintainer-rejected pattern
 * is the exact failure mode L1 exists to stop. Even warning-level findings are
 * repair targets during automated work; the right next step is to remove them
 * or prove a false positive, not ship them as incidental score progress.
 * tool_unavailable and clean never change the score verdict.
 *
 * `deferAdvisories` (enforce only) leaves a passed verdict passed, marked
 * `advisoryGate: "pending"`, when every blocking finding is an `llm_review`
 * advisory; the worker cycle then adjudicates and calls
 * failForPendingAdvisories unless the advisories are accepted. A verdict that
 * already failed, or any deterministic error or warning, takes today's path.
 */
export function applyQaLintToValidation(
  validation: WorkerRunnerValidation,
  qaLint: WorkerQaLint | null,
  options: { deferAdvisories?: boolean } = {},
): WorkerChangeValidation {
  if (!qaLintRequiresRepair(qaLint)) return { ...validation, qaLint };
  if (options.deferAdvisories && validation.status === "passed" && qaLintAdvisoryPartition(qaLint).advisoryOnly) {
    return { ...validation, qaLint, advisoryGate: "pending" };
  }
  return withQaLintFailure(validation, qaLint);
}

/**
 * Enforce: the deferred advisories were not accepted (rejection, outage,
 * missing key, timeout, insufficient budget, exception). Applies exactly the
 * flip and reason applyQaLintToValidation applies without deferral, then
 * `extraReasons` (the per-advisory verdicts), and marks the gate "failed".
 * A validation that is not pending is returned unchanged.
 */
export function failForPendingAdvisories(validation: WorkerChangeValidation, extraReasons: string[] = []): WorkerChangeValidation {
  if (validation.advisoryGate !== "pending") return validation;
  const { advisoryGate: _pending, ...undeferred } = validation;
  const failed = withQaLintFailure(undeferred, undeferred.qaLint);
  return { ...failed, reasons: [...failed.reasons, ...extraReasons], advisoryGate: "failed" };
}

function qaFindingKey(finding: QaScanFinding): string {
  return JSON.stringify([finding.rule_id, finding.severity, finding.file, finding.line, finding.excerpt, finding.message]);
}

/**
 * The QA view that drives error classification and repair feedback. Without
 * adjudication (off, shadow, enforce before or without it) it is the raw
 * `qaLint` itself. After enforce adjudication of an advisory-only scan, the
 * status is recomputed from `advisoryResolution.remaining` (`clean` when no
 * error or warning remains); deterministic findings are never dropped, and any
 * scan that was not a "warnings" scan keeps its raw verdict. A failed gate
 * switches the standing repair instruction to the enforce advisory variant.
 * The raw `qaLint` stays on the validation, in the summary, and in `qa_status`.
 */
export function effectiveQaLint(validation: WorkerChangeValidation): WorkerQaLint | null {
  const qaLint = validation.qaLint;
  const resolution = validation.advisoryResolution;
  const gateFailed = validation.advisoryGate === "failed";
  if (!qaLint || qaLint.status !== "warnings" || (!resolution && !gateFailed)) return qaLint;
  let effective = qaLint;
  if (resolution) {
    const remaining = new Set(resolution.remaining.map(qaFindingKey));
    const findings = qaLint.findings.filter((finding) => !isAdvisoryFinding(finding) || remaining.has(qaFindingKey(finding)));
    const status: WorkerQaLint["status"] = findings.some((finding) => finding.severity === "error")
      ? "violations"
      : findings.some((finding) => finding.severity === "warning")
        ? "warnings"
        : "clean";
    effective = {
      ...qaLint,
      status,
      exitCode: status === "clean" && qaLint.exitCode === 2 ? 0 : qaLint.exitCode,
      findings,
      ...(qaLint.advisory ? { advisory: qaLintAdvisoryPartition({ status, findings }) } : {}),
    };
  }
  return gateFailed && qaLintRequiresRepair(effective) ? { ...effective, advisoryGateFailed: true } : effective;
}

export function applyScopedChecksToValidation(
  validation: WorkerChangeValidation,
  scopedChecks: WidenedScopedChecks,
): WorkerChangeValidation {
  if (scopedChecks.status !== "failed") return { ...validation, scopedChecks };
  return {
    ...validation,
    status: validation.status === "passed" ? "failed" : validation.status,
    reasons: [...validation.reasons, ...scopedChecks.reasons],
    scopedChecks,
  };
}

const SplitUnitRange = Schema.Struct({
  sourcePath: Schema.mutableKey(Schema.String),
  start: Schema.mutableKey(Schema.Number),
  end: Schema.mutableKey(Schema.Number)
})
type SplitUnitRange = typeof SplitUnitRange.Type

function normalizeRepoPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function sourcePathForSplitUnit(unit: string): string | null {
  let normalized = normalizeRepoPath(unit.trim());
  if (normalized.endsWith(".o")) normalized = `${normalized.slice(0, -2)}.c`;
  if (!/\.(?:c|cc|cpp|cxx)$/i.test(normalized)) return null;
  return normalized.startsWith("src/") ? normalized : `src/${normalized}`;
}

/** Parse the TU address ownership table used to scope symbols/splits edits. */
export function parseSplitUnitRanges(text: string): SplitUnitRange[] {
  const ranges: SplitUnitRange[] = [];
  let sourcePath: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const unit = line.match(/^(\S.*?):\s*$/);
    if (unit) {
      const [, name = ""] = unit;
      sourcePath = name === "Sections" ? null : sourcePathForSplitUnit(name);
      continue;
    }
    if (!sourcePath) continue;
    const section = line.match(/^\s+\.\w+\s+.*?start:0x([0-9a-f]+)\s+end:0x([0-9a-f]+)/i);
    if (!section) continue;
    const [, startHex = "", endHex = ""] = section;
    const start = Number.parseInt(startHex, 16);
    const end = Number.parseInt(endHex, 16);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) ranges.push({ sourcePath, start, end });
  }
  return ranges;
}

/** Only addresses on added/removed hunk lines affect scoped metadata checks. */
export function configHunkAddresses(diff: string): number[] {
  const addresses = new Set<number>();
  for (const line of diff.split(/\r?\n/)) {
    if ((!line.startsWith("+") && !line.startsWith("-")) || line.startsWith("+++") || line.startsWith("---")) continue;
    for (const [, hex = ""] of line.matchAll(/0x([0-9a-f]{8})\b/gi)) addresses.add(Number.parseInt(hex, 16));
  }
  return [...addresses].filter(Number.isFinite).sort((left, right) => left - right);
}

/** Where a config-metadata edit is and how to read the workspace. */
export interface ResolveConfigUnitsOptions {
  repoRoot: string;
  baseRev: string;
  metadataPath: string;
  validation?: GameBuildValidation | null | undefined;
  workspaceExec: WorkspaceExec;
}

/** Units whose split ranges a config-metadata edit touches (sandbox by default; host only under the explicit opt-in). */
export const resolveConfigUnitsFromHunksEffect = (options: ResolveConfigUnitsOptions) => Effect.gen(function* () {
  const splitsPath = gameBuildLayout(options.validation).splitsTxtPath;
  if ((yield* unitReportPlacementEffect()) === "sandbox") {
    // Diff, hunk addresses and both splits.txt versions are read in the sandbox; only the unit list returns.
    const units = yield* configUnitsInSandboxEffect(options.workspaceExec, { baseRev: options.baseRev, metadataPath: options.metadataPath, splitsPath });
    if (!units) return yield* new WorkerChangeValidationError({ message: `sandbox splits query for ${options.metadataPath} did not answer` });
    return units;
  }
  const runWorkspaceCommand = (command: string[]) => fromPromise(() => options.workspaceExec.exec(command));
  const diff = yield* runWorkspaceCommand(["git", "diff", "--unified=0", options.baseRev, "--", options.metadataPath]);
  const none: string[] = [];
  if (diff.exitCode !== 0) return none;
  const addresses = configHunkAddresses(diff.stdout);
  if (addresses.length === 0) return none;

  const current = yield* attempt(readWorkspaceText(options.repoRoot, splitsPath, options.workspaceExec));
  const currentSplits = current.ok ? current.value : "";
  const baselineSplits = yield* runWorkspaceCommand(["git", "show", `${options.baseRev}:${splitsPath}`]);
  const ranges = [
    ...parseSplitUnitRanges(currentSplits),
    ...(baselineSplits.exitCode === 0 ? parseSplitUnitRanges(baselineSplits.stdout) : []),
  ];
  const units = new Set<string>();
  for (const address of addresses) {
    for (const range of ranges) {
      // Include the end boundary as metadata hunks commonly replace the exact
      // end address; the adjacent range will be checked too when it shares it.
      if (address >= range.start && address <= range.end) units.add(range.sourcePath);
    }
  }
  return [...units].sort();
});

/** Units whose split ranges a config-metadata edit touches (sandbox by default; host only under the explicit opt-in). */
export function resolveConfigUnitsFromHunks(options: ResolveConfigUnitsOptions): Promise<string[]> {
  return runPromise(resolveConfigUnitsFromHunksEffect(options));
}

/** The objdiff unit built from `sourcePath` (sandbox by default; host only under the explicit opt-in). */
export const objdiffUnitNameForSourceEffect = (
  repoRoot: string,
  sourcePath: string,
  workspaceExec: WorkspaceExec,
) => Effect.gen(function* () {
  if ((yield* unitReportPlacementEffect()) === "sandbox") {
    // Resolved against the sandbox objdiff.json; only the mapping returns.
    return (yield* objdiffUnitNamesInSandboxEffect(workspaceExec, [sourcePath]))?.[sourcePath] ?? null;
  }
  const found = yield* attempt(Effect.gen(function* () {
    const text = yield* readWorkspaceText(repoRoot, "objdiff.json", workspaceExec);
    const config = yield* fromSync(() => JSON.parse(text) as unknown);
    const units = isRecord(config) && Array.isArray(config.units) ? config.units : [];
    const normalized = normalizeRepoPath(sourcePath);
    for (const value of units) {
      if (!isRecord(value)) continue;
      const metadata = isRecord(value.metadata) ? value.metadata : {};
      const candidate = normalizeRepoPath(stringValue(metadata.source_path));
      if (candidate === normalized) return stringValue(value.name, candidate.replace(/^src\//, "")) || null;
    }
    return null;
  }));
  return found.ok ? found.value : null;
});

/** The objdiff unit built from `sourcePath` (sandbox by default; host only under the explicit opt-in). */
export function objdiffUnitNameForSource(repoRoot: string, sourcePath: string, workspaceExec: WorkspaceExec): Promise<string | null> {
  return runPromise(objdiffUnitNameForSourceEffect(repoRoot, sourcePath, workspaceExec));
}

function scopedArtifactSlug(sourcePath: string): string {
  return normalizeRepoPath(sourcePath).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
}

const checkScopedUnitEffect = (options: ScopedUnitCheckRunnerOptions): Effect.Effect<ScopedUnitCheck, Rejected | UnitReportPlacementError> => Effect.gen(function* () {
  const slug = scopedArtifactSlug(options.sourcePath);
  const prefix = `attempt-${options.attemptIndex}.scoped-${slug}`;
  const scopedUnit = yield* objdiffUnitNameForSourceEffect(options.repoRoot, options.sourcePath, options.workspaceExec);
  const objectTarget = objectTargetFromSourcePath(options.sourcePath, options.validation, scopedUnit);
  if (!objectTarget) {
    return {
      sourcePath: options.sourcePath,
      mode: options.mode,
      triggerPaths: options.triggerPaths,
      status: "failed",
      reasons: [`could not derive object target for scoped unit ${options.sourcePath}`],
    };
  }

  const objectBuild = yield* runValidationCommand(
    options.repoRoot,
    ["ninja", objectTarget],
    resolve(options.outputDir, `${prefix}.build.stdout.txt`),
    resolve(options.outputDir, `${prefix}.build.stderr.txt`),
    options.workspaceExec,
  );
  if (objectBuild.exitCode !== 0) {
    return {
      sourcePath: options.sourcePath,
      mode: options.mode,
      triggerPaths: options.triggerPaths,
      status: "failed",
      reasons: [`scoped object build failed for ${options.sourcePath} (exit ${objectBuild.exitCode})`],
    };
  }

  const unit = scopedUnit ?? (yield* objdiffUnitNameForSourceEffect(options.repoRoot, options.sourcePath, options.workspaceExec));
  if (!unit) {
    return {
      sourcePath: options.sourcePath,
      mode: options.mode,
      triggerPaths: options.triggerPaths,
      status: "failed",
      reasons: [`objdiff unit is unavailable for scoped source ${options.sourcePath}`],
    };
  }
  const unitReport = yield* runUnitReport({
    repoRoot: options.repoRoot,
    workspaceExec: options.workspaceExec,
    outputDir: options.outputDir,
    unit,
    hostReportName: `${prefix}.objdiff`,
  });
  const { unitDiff, reportPath } = unitReport;
  if (!unitReport.ok) {
    return {
      sourcePath: options.sourcePath,
      mode: options.mode,
      triggerPaths: options.triggerPaths,
      status: "failed",
      reasons: [`scoped objdiff failed for ${options.sourcePath} (exit ${unitDiff.exitCode})`],
      reportPath,
    };
  }

  const rows: ObjdiffSideRows | null = unitReport.report ? chooseObjdiffRows(unitReport.report) : null;
  if (!rows) {
    return {
      sourcePath: options.sourcePath,
      mode: options.mode,
      triggerPaths: options.triggerPaths,
      status: "failed",
      reasons: [`scoped objdiff report was unusable for ${options.sourcePath}`],
      reportPath,
    };
  }

  const checkedRows = options.mode === "strict-object" ? [...rows.functions, ...rows.sections] : rows.sections;
  if (checkedRows.length === 0) {
    return {
      sourcePath: options.sourcePath,
      mode: options.mode,
      triggerPaths: options.triggerPaths,
      status: "failed",
      reasons: [`scoped ${options.mode} report had no comparable rows for ${options.sourcePath}`],
      reportPath,
    };
  }
  const nonExact = checkedRows.filter((row) => row.score < EXACT_SCORE);
  return {
    sourcePath: options.sourcePath,
    mode: options.mode,
    triggerPaths: options.triggerPaths,
    status: nonExact.length === 0 ? "passed" : "failed",
    reasons: nonExact.map((row) => `${options.mode} mismatch in ${options.sourcePath}: ${row.name} scored ${row.score}`),
    reportPath,
  };
});

/**
 * Candidate owning sources of a header, in probe order: `include/X.h` →
 * `src/X.c` (then `src/X.cpp`), `X.hpp` → `X.cpp`, extensions matched
 * case-insensitively.
 */
export function headerOwnerCandidates(headerPath: string): string[] {
  const normalized = normalizeRepoPath(headerPath);
  const match = /\.(h|hpp)$/i.exec(normalized);
  // Other extensions keep the legacy probe of the path itself (under src/).
  if (!match) return [normalized.startsWith("include/") ? `src/${normalized.slice("include/".length)}` : normalized];
  const stem = normalized.slice(0, -match[0].length);
  const base = stem.startsWith("include/") ? `src/${stem.slice("include/".length)}` : stem;
  return match[1]!.toLowerCase() === "hpp" ? [`${base}.cpp`] : [`${base}.c`, `${base}.cpp`];
}

const inferredHeaderOwner = (
  _repoRoot: string,
  headerPath: string,
  workspaceExec: WorkspaceExec,
) => Effect.gen(function* () {
  const candidates = headerOwnerCandidates(headerPath);
  for (const candidate of candidates) {
    const result = yield* fromPromise(() => workspaceExec.exec(["test", "-f", candidate]));
    if (result.exitCode === 0) return candidate;
  }
  return null;
});

/** Both sides of every file a `git diff` text touches. */
export function diffTouchedPaths(diffText: string): string[] {
  const paths = new Set<string>();
  for (const line of diffText.split(/\r?\n/)) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (!match) continue;
    paths.add(normalizeRepoPath(match[1]!));
    paths.add(normalizeRepoPath(match[2]!));
  }
  return [...paths];
}

/** The inputs of the §8 scope-following checks. */
export interface ValidateWidenedChangeParams {
  validation: WorkerChangeValidation;
  repoRoot: string;
  outputDir: string;
  attemptIndex: number;
  targetSourcePath: string;
  writeSetEntries: WriteSetEntry[];
  baseRev: string;
  runStateDir: string;
  /**
   * Paths the attempt's cumulative write-set diff touches. A widened entry outside
   * it is identical to baseRev, so it cannot change any other unit and is not checked.
   */
  changedPaths?: string[];
  maxConsumers?: number;
  headerOwnerByPath?: Record<string, string>;
  gameValidation?: GameBuildValidation | null;
  runners?: WidenedValidationRunners;
  workspaceExec: WorkspaceExec;
}

/**
 * Run §8 scope-following checks after the existing target-TU validation
 * (see validateWidenedChangeEffect).
 */
export function validateWidenedChange(params: ValidateWidenedChangeParams): Promise<WorkerChangeValidation> {
  return runPromise(validateWidenedChangeEffect(params));
}

/**
 * Run §8 scope-following checks after the existing target-TU validation.
 * This function never runs a full build. A passing result is explicitly only
 * tentative; the epoch-boundary confirmation pass owns global confirmation.
 */
export const validateWidenedChangeEffect = (params: ValidateWidenedChangeParams) => Effect.gen(function* () {
  yield* makeDir(params.outputDir);
  const evidencePath = resolve(params.outputDir, `attempt-${params.attemptIndex}.widened_validation.json`);
  if (params.validation.status !== "passed") {
    const scopedChecks: WidenedScopedChecks = {
      status: "skipped",
      verdict: "not_run",
      reasons: ["scoped widening checks require the target translation-unit check to pass first"],
      units: [],
      consumerMaps: [],
      evidencePath,
    };
    yield* writeText(evidencePath, JSON.stringify(scopedChecks, null, 2));
    return applyScopedChecksToValidation(params.validation, scopedChecks);
  }

  const reasons: string[] = [];
  const consumerMaps: WidenedScopedChecks["consumerMaps"] = [];
  const unitScopes = new Map<string, { mode: ScopedCheckMode; triggerPaths: Set<string> }>();
  const addUnit = (sourcePath: string, mode: ScopedCheckMode, triggerPath: string): void => {
    const normalized = normalizeRepoPath(sourcePath);
    if (!normalized || normalized === normalizeRepoPath(params.targetSourcePath)) return;
    const current = unitScopes.get(normalized);
    if (current) {
      current.triggerPaths.add(triggerPath);
      if (mode === "strict-object") current.mode = mode;
      return;
    }
    unitScopes.set(normalized, { mode, triggerPaths: new Set([triggerPath]) });
  };

  const injectedConsumers = params.runners?.resolveHeaderConsumers;
  const resolveConsumers = (options: Parameters<typeof resolveHeaderConsumers>[0]): Effect.Effect<Awaited<ReturnType<typeof resolveHeaderConsumers>>, Rejected | ConsumerMapLimitError> =>
    injectedConsumers ? fromPromise(() => injectedConsumers(options)) : resolveHeaderConsumersEffect(options);
  const changedPaths = params.changedPaths ? new Set(params.changedPaths.map(normalizeRepoPath)) : null;
  for (const entry of params.writeSetEntries) {
    if (entry.category === "target-source") continue;
    if (changedPaths && !changedPaths.has(normalizeRepoPath(entry.path))) continue;
    if (entry.category === "foreign-source") {
      addUnit(entry.path, "strict-object", entry.path);
      continue;
    }
    if (entry.category === "owning-header") {
      const resolved = yield* attempt(resolveConsumers({
        repoRoot: params.repoRoot,
        runStateDir: params.runStateDir,
        baseRev: params.baseRev,
        headerPath: entry.path,
        ...(params.maxConsumers === undefined ? {} : { maxConsumers: params.maxConsumers }),
        runCommand: (_cwd: string, command: string[]) => params.workspaceExec.exec(command),
      }));
      if (!resolved.ok) {
        reasons.push(`header consumer resolution failed for ${entry.path}: ${errorMessage(resolved.failure)}`);
        continue;
      }
      const consumers = resolved.value;
      consumerMaps.push({
        headerPath: entry.path,
        derivedFrom: consumers.derivedFrom,
        consumers: consumers.consumers,
        truncated: consumers.truncated,
      });
      if (consumers.truncated) {
        reasons.push(`header consumer scope exceeded the explicit maxConsumers ceiling for ${entry.path}; no full-build escalation was attempted`);
      }
      const configuredOwner = params.headerOwnerByPath?.[entry.path];
      let owner = configuredOwner ?? null;
      if (owner === null) {
        const resolveOwner = params.runners?.resolveHeaderOwner;
        const ownerOf = yield* attempt(resolveOwner
          ? fromPromise(() => resolveOwner(entry.path))
          : inferredHeaderOwner(params.repoRoot, entry.path, params.workspaceExec));
        if (ownerOf.ok) owner = ownerOf.value;
        else reasons.push(`header owner resolution failed for ${entry.path}: ${errorMessage(ownerOf.failure)}`);
      }
      if (owner) addUnit(owner, "strict-object", entry.path);
      for (const consumer of consumers.consumers) addUnit(consumer, "strict-object", entry.path);
      if (!owner && consumers.consumers.length === 0) reasons.push(`no owner unit or direct includers were found for ${entry.path}`);
      continue;
    }
    if (entry.category === "config-metadata") {
      const resolveUnits = params.runners?.resolveConfigUnits;
      const resolvedUnits = yield* attempt(resolveUnits
        ? fromPromise(() => resolveUnits({ repoRoot: params.repoRoot, baseRev: params.baseRev, metadataPath: entry.path }))
        : resolveConfigUnitsFromHunksEffect({
            repoRoot: params.repoRoot,
            baseRev: params.baseRev,
            metadataPath: entry.path,
            validation: params.gameValidation,
            workspaceExec: params.workspaceExec,
          }));
      const units: string[] = resolvedUnits.ok ? resolvedUnits.value : [];
      if (!resolvedUnits.ok) reasons.push(`config metadata scope resolution failed for ${entry.path}: ${errorMessage(resolvedUnits.failure)}`);
      if (units.length === 0) reasons.push(`no units were found for address ranges touched by ${entry.path}`);
      for (const unit of units) addUnit(unit, "section-measure", entry.path);
      continue;
    }
    reasons.push(`write-set category other is not valid for scoped checking: ${entry.path}`);
  }

  const injectedCheck = params.runners?.checkUnit;
  const checkUnit = (options: ScopedUnitCheckRunnerOptions) => (injectedCheck ? fromPromise(() => injectedCheck(options)) : checkScopedUnitEffect(options));
  const units: ScopedUnitCheck[] = [];
  for (const [sourcePath, scope] of [...unitScopes.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const triggerPaths = [...scope.triggerPaths].sort();
    const ran = yield* attempt(checkUnit({
      repoRoot: params.repoRoot,
      outputDir: params.outputDir,
      attemptIndex: params.attemptIndex,
      sourcePath,
      mode: scope.mode,
      triggerPaths,
      validation: params.gameValidation ?? null,
      workspaceExec: params.workspaceExec,
    }));
    const checked: ScopedUnitCheck = ran.ok
      ? ran.value
      : {
          sourcePath,
          mode: scope.mode,
          triggerPaths,
          status: "failed",
          reasons: [`scoped ${scope.mode} check crashed for ${sourcePath}: ${errorMessage(ran.failure)}`],
        };
    units.push(checked);
    if (checked.status === "failed") {
      reasons.push(...(checked.reasons.length > 0 ? checked.reasons : [`scoped ${checked.mode} check failed for ${checked.sourcePath}`]));
    }
  }

  const scopedChecks: WidenedScopedChecks = {
    status: reasons.length === 0 ? "passed" : "failed",
    verdict: reasons.length === 0 ? "tentative" : "rejected",
    reasons: [...new Set(reasons)],
    units,
    consumerMaps,
    evidencePath,
  };
  yield* writeText(evidencePath, JSON.stringify(scopedChecks, null, 2));
  return applyScopedChecksToValidation(params.validation, scopedChecks);
});

/** The inputs of one attempt's L1 QA lint scan. */
interface WorkerQaLintScanParams {
  repoRoot: string;
  hostRepoRoot: string;
  outputDir: string;
  attemptIndex: number;
  baseline: WorkerChangeBaseline;
  orchestratorRoot: string;
  /** Game descriptor; the scan runner resolves the standards tree from it and fails closed without one. */
  game?: RunGameMetadata | undefined;
  stateDir?: string | undefined;
  /** Injected runner (tests) runs exactly as given; absent, ORCH_QA_LINT_PLACEMENT routes the scan (worker sandbox or build path). */
  qaScanRunner?: QaScanRunner | undefined;
  workspaceExec: WorkspaceExec;
}

/** Null only for the explicit `build` placement (host diff below); every other outcome stays in the sandbox. */
const runWorkerQaLintScanInSandbox = (params: WorkerQaLintScanParams, snapshotPaths: string[]) => Effect.gen(function* () {
  const sandboxScanPath = resolve(params.outputDir, `attempt-${params.attemptIndex}.qa_diff.patch`);
  const options = workerQaScanOptions(params, sandboxScanPath);
  const route = yield* routeWorkerQaScanEffect({ exec: params.workspaceExec, options, sandboxRepoRoot: params.repoRoot });
  if (route.route === "failed") return qaLintFromInvocation(route.invocation, null);
  if (route.route === "build") return null;
  const unavailable = (toolError: string): WorkerQaLint => ({ status: "tool_unavailable", exitCode: null, findings: [], scanPath: null, toolError, executionSurface: "worker_sandbox" });
  const workDir = sandboxQaWorkDir(params.outputDir);
  const sandboxDir = params.baseline.sandboxQaSnapshotDir ?? `${workDir}/pre_worker_source`;
  const sandboxPaths = new Set(params.baseline.sandboxQaSnapshotPaths ?? []);
  const missing = snapshotPaths.filter((path) => !sandboxPaths.has(path));
  if (missing.length > 0) {
    // Rebuild lost twin copies from git, only for paths whose pre-attempt bytes
    // were proven equal to a commit's blob; anything else cannot be reproduced.
    const revs = params.baseline.sandboxQaSnapshotRevs ?? {};
    const unprovable = missing.filter((path) => !revs[path]);
    const restored: Record<string, string> = unprovable.length > 0 ? {} : yield* restoreSandboxQaSnapshotFromGitEffect(params.workspaceExec, {
      dir: sandboxDir,
      entries: missing.map((path) => ({ path, rev: revs[path] ?? "" })),
    });
    const lost = missing.filter((path) => !restored[path]);
    if (lost.length > 0) {
      return unavailable(`pre-attempt sandbox snapshot is incomplete and cannot be rebuilt from git: ${lost.join(", ")}`);
    }
    params.baseline.sandboxQaSnapshotDir = sandboxDir;
    params.baseline.sandboxQaSnapshotPaths = [...sandboxPaths, ...missing];
  }
  const sandboxDiffPath = `${params.repoRoot.replace(/\/+$/, "")}/${workDir}/attempt-${params.attemptIndex}.qa_diff.patch`;
  const diff = yield* generateSandboxQaDiffEffect(params.workspaceExec, {
    snapshotDir: sandboxDir,
    scratchDir: `${workDir}/attempt-${params.attemptIndex}.qa_scratch`,
    patchPath: sandboxDiffPath,
    paths: snapshotPaths,
  });
  if (diff.status === "error") {
    const failed: WorkerQaLint = { status: "tool_unavailable", exitCode: null, findings: [], scanPath: null, toolError: diff.toolError };
    return failed;
  }
  if (diff.sections === 0) {
    const clean: WorkerQaLint = { status: "clean", exitCode: null, findings: [], scanPath: null, toolError: null };
    return clean;
  }
  const scanPath = options.diffFile ?? sandboxScanPath;
  yield* writeText(scanPath, diff.patchText);
  const invocation = yield* runSandboxQaScanDiffEffect(params.workspaceExec, {
    plan: route.plan,
    options,
    sandboxRepoRoot: params.repoRoot,
    sandboxDiffPath,
    diffInSandbox: true,
  });
  return qaLintFromInvocation(invocation, scanPath);
});

function workerQaScanOptions(params: WorkerQaLintScanParams, scanPath: string): RunQaScanDiffOptions {
  return {
    repoRoot: params.hostRepoRoot,
    orchestratorRoot: params.orchestratorRoot,
    ...(params.game === undefined ? {} : { game: params.game }),
    ...(params.stateDir === undefined ? {} : { stateDir: params.stateDir }),
    diffFile: scanPath,
    surface: "worker",
  };
}

const runWorkerQaLintScan = (params: WorkerQaLintScanParams) => Effect.gen(function* () {
  const unavailable = (toolError: string): WorkerQaLint => ({ status: "tool_unavailable", exitCode: null, findings: [], scanPath: null, toolError });
  const snapshotDir = params.baseline.sourceSnapshotDir;
  const snapshotPaths = params.baseline.sourceSnapshotPaths ?? [];
  if (!snapshotDir || snapshotPaths.length === 0) {
    const skipped: WorkerQaLint = { status: "skipped", exitCode: null, findings: [], scanPath: null, toolError: "pre-worker source snapshot is unavailable" };
    return skipped;
  }

  // Worker-sandbox placement: diff and scan both run in the sandbox, against
  // the sandbox twin of the pre-attempt snapshot; the host only keeps a copy
  // of the patch (advisory adjudication reads it). Only the explicit `build`
  // placement (or an injected test runner) reaches the host diff below.
  if (!params.qaScanRunner) {
    const sandboxScan = yield* runWorkerQaLintScanInSandbox(params, snapshotPaths);
    if (sandboxScan) return sandboxScan;
  }

  const sections: string[] = [];
  // Scratch file for git's raw per-file output: --output is used instead of a
  // stdout pipe because piped git stdout has proven unreliable under bun test.
  const rawDiffPath = resolve(params.outputDir, `attempt-${params.attemptIndex}.qa_diff.raw.patch`);
  for (const relPath of snapshotPaths) {
    const preWorkerCopy = resolve(snapshotDir, relPath);
    const currentPath = resolve(params.outputDir, `attempt-${params.attemptIndex}.qa_current`, relPath);
    // A file the worker deleted (or a copy that vanished) has no post-edit
    // content to scan; the score validation owns judging that situation.
    if (!existsSync(preWorkerCopy)) continue;
    const copied = yield* attempt(Effect.gen(function* () {
      yield* makeDir(dirname(currentPath));
      yield* writeText(currentPath, yield* readWorkspaceText(params.repoRoot, relPath, params.workspaceExec));
    }));
    if (!copied.ok) continue;
    const diffed = yield* attempt(fromPromise(() => runCommand(
      params.outputDir,
      ["git", "diff", "--no-index", `--output=${rawDiffPath}`, preWorkerCopy, currentPath],
    )));
    if (!diffed.ok) return unavailable(`git diff --no-index failed for ${relPath}: ${errorMessage(diffed.failure)}`);
    const diff: CommandResult = diffed.value;
    // git diff --no-index exits 0 (identical) or 1 (differences); anything else is a tool failure.
    if (diff.exitCode !== 0 && diff.exitCode !== 1) {
      return unavailable(`git diff --no-index exited ${diff.exitCode} for ${relPath}: ${diff.stderr.trim().slice(0, 400)}`);
    }
    const raw = yield* attempt(fromPromise(() => readFile(rawDiffPath, "utf8")));
    const section = rewriteNoIndexDiffPaths(raw.ok ? raw.value : "", relPath);
    if (section) sections.push(section);
  }
  if (sections.length === 0) {
    const clean: WorkerQaLint = { status: "clean", exitCode: null, findings: [], scanPath: null, toolError: null };
    return clean;
  }

  const scanPath = resolve(params.outputDir, `attempt-${params.attemptIndex}.qa_diff.patch`);
  yield* writeText(scanPath, `${sections.join("\n")}\n`);
  // Build path: lint policy files come from the host checkout, which may lag
  // the claim revision. Worker-sandbox path: they come from the sandbox
  // checkout (claim base plus the worker's edits).
  const scanOptions = workerQaScanOptions(params, scanPath);
  const injectedRunner = params.qaScanRunner;
  const invocation = injectedRunner
    ? yield* fromPromise(() => injectedRunner(scanOptions))
    : yield* runWorkerQaScanEffect({
      exec: params.workspaceExec,
      options: scanOptions,
      sandboxRepoRoot: params.repoRoot,
      sandboxDiffPath: `${params.repoRoot.replace(/\/+$/, "")}/${sandboxQaWorkDir(params.outputDir)}/attempt-${params.attemptIndex}.qa_diff.patch`,
    });
  return qaLintFromInvocation(invocation, scanPath);
});

/** The inputs of one attempt's runner-owned validation. */
export interface ValidateWorkerChangeParams {
  repoRoot: string;
  hostRepoRoot: string;
  outputDir: string;
  attemptIndex: number;
  baseline: WorkerChangeBaseline;
  target: Record<string, unknown>;
  dryRun: boolean;
  shouldRun: boolean;
  claimedExact: boolean;
  /** Orchestrator root containing the GameCube toolpack; defaults to the orchestrator repo root. */
  orchestratorRoot?: string | undefined;
  /** Game descriptor for the QA scan's standards tree; the default runner fails closed without it. */
  game?: RunGameMetadata | undefined;
  /** Game state dir for tool cache/worktree roots. */
  stateDir?: string | undefined;
  /** Injectable scan_diff runner; absent, ORCH_QA_LINT_PLACEMENT picks the worker sandbox or runQaScanDiff. */
  qaScanRunner?: QaScanRunner | undefined;
  /** Per-gate enable flags from the game descriptor; defaults to all-on. */
  microGateFlags?: WorkerMicroGateFlags | undefined;
  /** The attempt's write-set diff text for the banned-idiom and formatting micro-gates. */
  postAttemptDiffText?: string | undefined;
  /** Injectable clang-format dry-run; defaults to running the tool in the attempt's sandbox via workspaceExec. */
  formatCheckRunner?: WorkerFormatCheckRunner | undefined;
  /** Injectable map-symbol check; defaults to running the checkout's CI driver in the attempt's sandbox via workspaceExec. */
  symbolCheckRunner?: WorkerSymbolCheckRunner | undefined;
  /** Claim base revision: the symbol gate builds baseline objects from it when the pre-attempt snapshot does not cover a changed unit. */
  baseRevision?: string | null | undefined;
  validation?: GameBuildValidation | null | undefined;
  workspaceExec: WorkspaceExec;
  /** Advisory adjudication shadow and enforce: also return `preQa` (and attach the QA advisory partition). No other effect. */
  retainPreQa?: boolean | undefined;
  /** Advisory adjudication enforce only: defer advisory-only QA failures of an otherwise passing attempt (`advisoryGate: "pending"`). */
  deferAdvisories?: boolean | undefined;
  /** The game's stack-frame policy; `stop_at_frame` classifies the attempt and rejects stack-only perturbations. */
  stackFramePolicy?: StackFramePolicy | null | undefined;
  /** Injectable stack_check.py runner; defaults to the toolpack copy in the sandbox. */
  stackCheckRunner?: StackCheckRunner | undefined;
  /** The game's steering gate (`matching.steeringGate` not `off`); absent or `off` never runs it. */
  steeringGate?: WorkerSteeringGateOptions | null | undefined;
  /**
   * The game's order-and-scope fence (`ordering.mode` shadow/enforce); absent
   * or `off` never runs it. Runs after the micro-gates, before steering.
   */
  editScope?: WorkerEditScopeGateOptions | null | undefined;
  /**
   * Enforce, target with open verification (`unverified_match`, or the latest
   * attempt `steering_located`): the certification lane. Absent never opens it.
   */
  certificationLane?: CertificationLaneOptions | null | undefined;
}

export function validateWorkerChange(params: ValidateWorkerChangeParams): Promise<WorkerChangeValidation> {
  return runPromise(validateWorkerChangeEffect(params));
}

export const validateWorkerChangeEffect = (params: ValidateWorkerChangeParams) => Effect.gen(function* () {
  yield* makeDir(params.outputDir);
  const summaryPath = resolve(params.outputDir, `attempt-${params.attemptIndex}.runner_validation.summary.json`);
  const skipped = (reason: string): WorkerChangeValidation => {
    const validation: WorkerChangeValidation = { status: "skipped", reasons: [reason], summaryPath, qaLint: null };
    return params.retainPreQa ? { ...validation, preQa: { status: "skipped", reasons: [reason] } } : validation;
  };

  if (params.dryRun) return skipped("dry-run agents do not execute runner-owned worker-change validation");
  if (!params.shouldRun) return skipped("runner checkpoint validation was not requested");

  // The QA lint scan runs even when the score comparison below cannot (build
  // failure, missing snapshot): QA findings must be reported regardless of
  // whether the attempt's score evidence is usable.
  const scannedQaLint = yield* runWorkerQaLintScan({
    repoRoot: params.repoRoot,
    hostRepoRoot: params.hostRepoRoot,
    outputDir: params.outputDir,
    attemptIndex: params.attemptIndex,
    baseline: params.baseline,
    orchestratorRoot: params.orchestratorRoot ?? (yield* fromSync(() => packageRoot())),
    game: params.game,
    stateDir: params.stateDir,
    qaScanRunner: params.qaScanRunner,
    workspaceExec: params.workspaceExec,
  });
  // Shadow and enforce only, so `off` output stays byte-identical.
  const qaLint = params.retainPreQa || params.deferAdvisories ? withQaLintAdvisory(scannedQaLint) : scannedQaLint;
  const flags = params.microGateFlags ?? DEFAULT_WORKER_MICRO_GATE_FLAGS;
  const layout = gameBuildLayout(params.validation);
  const scored = yield* validateWorkerScoreChange(params, summaryPath);
  const { afterSnapshot } = scored;
  let scoreValidation = scored.validation;
  const sectionParity = evaluateSectionParityGate({
    enabled: flags.sectionParity,
    before: params.baseline.snapshot,
    after: afterSnapshot,
  });
  // The rebuilt object only exists when the attempt's object build succeeded.
  const objectBuilt = scoreValidation.status !== "build_failed" && afterSnapshot !== null;
  if (stopsAtFrame(params.stackFramePolicy) && objectBuilt && scoreValidation.objectTarget) {
    const stackPolicy = yield* evaluateWorkerStackPolicyEffect({
      runner: params.stackCheckRunner ?? workspaceStackCheckRunner(params.workspaceExec),
      baseline: params.baseline,
      objectTarget: scoreValidation.objectTarget,
      unit: stringValue(params.target.unit),
      symbol: stringValue(params.target.symbol),
      validation: params.validation,
      postAttemptDiffText: params.postAttemptDiffText,
      baseRevision: params.baseRevision,
    });
    scoreValidation = applyStackPolicyToValidation(scoreValidation, stackPolicy);
  }
  const undefinedSymbolGate = yield* evaluateUndefinedSymbolGateEffect({
    enabled: flags.undefinedSymbols,
    objectTarget: objectBuilt
      ? (params.baseline.objectTarget ?? objectTargetFromSourcePath(stringValue(params.target.source_path), params.validation, stringValue(params.target.unit)))
      : null,
    baselineUndefined: params.baseline.undefinedSymbols ?? null,
    workspaceExec: params.workspaceExec,
    symbolsTxtPath: layout.symbolsTxtPath,
  });
  const bannedIdiomsInSandbox = flags.bannedIdioms && (yield* unitReportPlacementEffect()) === "sandbox";
  const bannedIdiomContext = flags.bannedIdioms && !bannedIdiomsInSandbox
    ? yield* loadBannedIdiomContextEffect(
        params.postAttemptDiffText ?? "",
        params.baseline,
        params.workspaceExec,
        layout.symbolsTxtPath,
        stringValue(params.target.symbol),
      )
    : {};
  // Sandbox placement: the whole lint (context reads and rules) runs in the
  // sandbox and only the verdict returns; host only under the explicit opt-in.
  const bannedIdioms: WorkerMicroGateResult = !flags.bannedIdioms
    ? { gate: "banned_idioms", status: "skipped", reasons: ["banned idiom gate disabled by game validation config"] }
    : !bannedIdiomsInSandbox
      ? lintBannedIdioms(params.postAttemptDiffText ?? "", bannedIdiomContext)
      : !(params.postAttemptDiffText ?? "").trim()
        ? { gate: "banned_idioms", status: "skipped", reasons: ["empty write_set diff"] }
        : yield* lintBannedIdiomsInSandboxEffect(params.workspaceExec, {
          diff: params.postAttemptDiffText ?? "",
          targetFunction: stringValue(params.target.symbol),
          snapshotDir: params.baseline.sandboxQaSnapshotDir ?? null,
          snapshotPaths: params.baseline.sandboxQaSnapshotPaths ?? [],
          symbolsPath: layout.symbolsTxtPath,
        }, `${sandboxAttemptArtifactDir(params.outputDir)}/attempt-${params.attemptIndex}.banned_idioms.json`);
  // Formatting runs in the same sandbox session as the object build above; its
  // image bakes the game's pinned clang-format, so no host tool is consulted.
  const formatting = yield* evaluateFormattingGateEffect({
    enabled: flags.formatting,
    formatting: params.validation?.formatting ?? null,
    changedPaths: changedSourcePathsFromDiff(params.postAttemptDiffText ?? ""),
    runFormatCheck: params.formatCheckRunner
      ?? ((files) => runClangFormatCheck({ files, exec: (command, options) => params.workspaceExec.exec(command, options) })),
  });
  // Map-symbol validation runs the checkout's own CI driver in the attempt's
  // sandbox against the image's linker map; the pre-attempt object captured
  // in the baseline is the base-revision object for the target unit.
  const symbolCheck = params.validation?.symbolCheck ?? null;
  const symbolValidation = yield* evaluateSymbolValidationGateEffect({
    enabled: flags.symbolValidation,
    symbolCheck,
    changedPaths: objectBuilt ? changedCppPathsFromDiff(params.postAttemptDiffText ?? "") : [],
    // The gate calls the runner only with a symbolCheck config (it skips without one).
    runSymbolCheck: params.symbolCheckRunner
      ?? ((files) => symbolCheck === null ? Promise.resolve(null) : runSymbolCheck({
        files,
        config: symbolCheck,
        baseline: { dir: params.baseline.symbolBaselineDir ?? null, revision: params.baseRevision ?? null },
        repoRoot: params.repoRoot,
        version: layout.version,
        exec: (command, options) => params.workspaceExec.exec(command, options),
      })),
  });
  const microGates = summarizeMicroGates([sectionParity, undefinedSymbolGate, bannedIdioms, formatting, symbolValidation]);
  // Both QA flips only turn "passed" into "failed", so the pre-QA verdict
  // cannot be re-derived from the final one. Deferral is only worth an
  // adjudication when nothing but the advisories stands in the way.
  const preQa = applyMicroGatesToValidation(scoreValidation, microGates);
  const withQaLint = applyQaLintToValidation(scoreValidation, qaLint, {
    deferAdvisories: params.deferAdvisories === true && preQa.status === "passed",
  });
  // The order-and-scope fence runs on every attempt that changed source while
  // ordering is active; enforce rejects only an otherwise-passing attempt, so
  // the steering gate below (passed attempts only) never runs after it rejects.
  const editScopeOptions: WorkerEditScopeGateOptions | null = params.editScope
    ? {
        ...params.editScope,
        uploadToSandbox: params.editScope.uploadToSandbox
          ?? ((workspacePath, content) => uploadThroughExec(params.workspaceExec, workspacePath, content)),
      }
    : null;
  const scoped = yield* evaluateWorkerEditScopeGateEffect({
    validation: applyMicroGatesToValidation(withQaLint, microGates),
    options: editScopeOptions,
    targetUnit: stringValue(params.target.unit),
    outputDir: params.outputDir,
    attemptIndex: params.attemptIndex,
    postAttemptDiffText: params.postAttemptDiffText,
  });
  // The steering gate runs last, only on an attempt that otherwise passed and
  // changed source: it is the most expensive gate and only certifies.
  const steered = yield* evaluateWorkerSteeringGateEffect({
    validation: scoped,
    options: params.steeringGate,
    symbol: stringValue(params.target.symbol),
    outputDir: params.outputDir,
    attemptIndex: params.attemptIndex,
    postAttemptDiffText: params.postAttemptDiffText,
    stackFramePolicy: params.stackFramePolicy,
  });
  // UNUSED bodies the fence deferred are re-checked with this attempt's steering certificates.
  const unusedChecked = yield* evaluateWorkerEditScopeUnusedEffect({
    validation: steered,
    options: editScopeOptions,
    targetUnit: stringValue(params.target.unit),
    outputDir: params.outputDir,
    attemptIndex: params.attemptIndex,
  });
  // The certification lane is decided last: only a certified result (or a
  // base-identity proof) keeps an attempt that did not raise the target score.
  const gated = yield* resolveCertificationLaneEffect(unusedChecked, {
    lane: params.certificationLane,
    target: { unit: stringValue(params.target.unit), symbol: stringValue(params.target.symbol) },
    changedPaths: diffChangedPaths(params.postAttemptDiffText ?? ""),
  });
  const validation: WorkerChangeValidation = params.retainPreQa
    ? { ...gated, preQa: { status: preQa.status, reasons: [...preQa.reasons] } }
    : gated;
  yield* writeText(summaryPath, JSON.stringify(validation, null, 2));
  return validation;
});

/** The host banned-idiom context: the symbols.txt text and the baseline and post-change sources of the changed C files. */
export interface HostBannedIdiomContext {
  symbolsTxt?: string | undefined;
  baselineSources: Map<string, string>;
  postChangeSources: Map<string, string>;
  targetFunction?: string | undefined;
}

/**
 * Host banned-idiom context (explicit `ORCH_UNIT_REPORT_PLACEMENT=host` only).
 * Its Python twin is `context_for` in banned-idioms-sandbox.ts BANNED_IDIOMS_PY;
 * banned-idioms-parity.test.ts keeps the two in step.
 */
export const loadBannedIdiomContextEffect = (
  diffText: string,
  baseline: WorkerChangeBaseline,
  workspaceExec: WorkspaceExec,
  symbolsTxtPath: string,
  targetFunction?: string,
): Effect.Effect<HostBannedIdiomContext> => Effect.gen(function* () {
  const baselineSources = new Map<string, string>();
  const postChangeSources = new Map<string, string>();
  const diffLines = diffText.split(/\r?\n/);
  const needsContext = diffLines.some((line) => /^\+\s*static\b/.test(line))
    || (diffLines.some((line) => /^\+[^+].*;/.test(line)) && diffLines.some((line) => /^-[^-].*;/.test(line)));
  if (!needsContext) return { baselineSources, postChangeSources, targetFunction };
  const changedPaths = new Set(
    [...diffText.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)]
      .map((match) => match[1] ?? "")
      .filter((path) => /\.(?:c|h)$/i.test(path)),
  );
  const snapshotDir = baseline.sourceSnapshotDir;
  if (snapshotDir) {
    const snapshotted = new Set(baseline.sourceSnapshotPaths ?? []);
    // Removed diff lines still provide a baseline signal when a snapshot is unavailable.
    yield* Effect.forEach([...changedPaths], (path) => !snapshotted.has(path)
      ? Effect.void
      : attempt(fromPromise(() => readFile(resolve(snapshotDir, path), "utf8"))).pipe(
          Effect.map((read) => { if (read.ok) baselineSources.set(path, read.value); }),
        ), { concurrency: "unbounded", discard: true });
  }
  // A missing post-change source makes this conservative heuristic skip the finding.
  yield* Effect.forEach([...changedPaths], (path) =>
    attempt(fromPromise(() => workspaceExec.exec(["cat", path]))).pipe(
      Effect.map((read) => { if (read.ok && read.value.exitCode === 0) postChangeSources.set(path, read.value.stdout); }),
    ), { concurrency: "unbounded", discard: true });
  const symbols = yield* attempt(fromPromise(() => workspaceExec.exec(["cat", symbolsTxtPath])));
  if (!symbols.ok) return { baselineSources, postChangeSources, targetFunction };
  return { symbolsTxt: symbols.value.exitCode === 0 ? symbols.value.stdout : undefined, baselineSources, postChangeSources, targetFunction };
});

/** Host banned-idiom context (see loadBannedIdiomContextEffect). */
export function loadBannedIdiomContext(
  diffText: string,
  baseline: WorkerChangeBaseline,
  workspaceExec: WorkspaceExec,
  symbolsTxtPath: string,
  targetFunction?: string,
): Promise<HostBannedIdiomContext> {
  return runPromise(loadBannedIdiomContextEffect(diffText, baseline, workspaceExec, symbolsTxtPath, targetFunction));
}

const validateWorkerScoreChange = (
  params: {
    repoRoot: string;
    outputDir: string;
    attemptIndex: number;
    baseline: WorkerChangeBaseline;
    target: Record<string, unknown>;
    claimedExact: boolean;
    validation?: GameBuildValidation | null | undefined;
    workspaceExec: WorkspaceExec;
    certificationLane?: CertificationLaneOptions | null | undefined;
  },
  summaryPath: string,
): Effect.Effect<{ validation: WorkerRunnerValidation; afterSnapshot: WorkerUnitScoreSnapshot | null }, Rejected | UnitReportPlacementError> => Effect.gen(function* () {
  if (!params.baseline.snapshot) {
    return {
      validation: {
        status: "snapshot_unavailable",
        reasons: params.baseline.reasons.length > 0 ? params.baseline.reasons : ["pre-worker same-unit baseline snapshot is unavailable"],
        summaryPath,
        baselinePath: params.baseline.snapshotPath,
        reportPath: params.baseline.diffPath,
      },
      afterSnapshot: null,
    };
  }

  const unit = stringValue(params.target.unit);
  const symbol = stringValue(params.target.symbol);
  const sourcePath = stringValue(params.target.source_path);
  const objectTarget = params.baseline.objectTarget ?? objectTargetFromSourcePath(sourcePath, params.validation, unit);
  if (!unit || !symbol || !sourcePath || !objectTarget) {
    return {
      validation: {
        status: "snapshot_unavailable",
        reasons: ["target metadata is incomplete for runner-owned worker-change validation"],
        summaryPath,
        baselinePath: params.baseline.snapshotPath,
      },
      afterSnapshot: null,
    };
  }

  const objectBuild = yield* runValidationCommand(
    params.repoRoot,
    ["ninja", objectTarget],
    resolve(params.outputDir, `attempt-${params.attemptIndex}.object_build.stdout.txt`),
    resolve(params.outputDir, `attempt-${params.attemptIndex}.object_build.stderr.txt`),
    params.workspaceExec,
  );
  if (objectBuild.exitCode !== 0) {
    return {
      validation: {
        status: "build_failed",
        reasons: [`post-worker object build exited ${objectBuild.exitCode}`],
        summaryPath,
        baselinePath: params.baseline.snapshotPath,
        command: objectBuild.command.join(" "),
        exitCode: objectBuild.exitCode,
        stdoutPath: objectBuild.stdoutPath,
        stderrPath: objectBuild.stderrPath,
      },
      afterSnapshot: null,
    };
  }

  const unitReport = yield* runUnitReport({
    repoRoot: params.repoRoot,
    workspaceExec: params.workspaceExec,
    outputDir: params.outputDir,
    unit,
    hostReportName: `attempt-${params.attemptIndex}.unit_diff`,
  });
  const { unitDiff } = unitReport;
  const diffPath = unitReport.reportPath;
  const sandboxReport = unitReport.sandboxReportPath ? { sandboxReportPath: unitReport.sandboxReportPath } : {};
  if (!unitReport.ok) {
    return {
      validation: {
        status: "snapshot_unavailable",
        reasons: [`post-worker unit diff exited ${unitDiff.exitCode}`],
        summaryPath,
        baselinePath: params.baseline.snapshotPath,
        reportPath: diffPath,
        ...sandboxReport,
        command: unitDiff.command.join(" "),
        exitCode: unitDiff.exitCode,
        stdoutPath: unitDiff.stdoutPath,
        stderrPath: unitDiff.stderrPath,
      },
      afterSnapshot: null,
    };
  }

  const after = unitReport.report ? snapshotFromObjdiffReport({ report: unitReport.report, unit, symbol, sourcePath, objectTarget }) : null;
  if (!after) {
    return {
      validation: {
        status: "snapshot_unavailable",
        reasons: ["post-worker unit diff did not contain usable same-unit scores"],
        summaryPath,
        baselinePath: params.baseline.snapshotPath,
        reportPath: diffPath,
        ...sandboxReport,
      },
      afterSnapshot: null,
    };
  }

  const snapshotPath = resolve(params.outputDir, `attempt-${params.attemptIndex}.unit_snapshot.json`);
  yield* writeText(snapshotPath, JSON.stringify(after, null, 2));
  const validation = compareWorkerUnitSnapshots({
    before: params.baseline.snapshot,
    after,
    claimedExact: params.claimedExact,
    certificationLane: params.certificationLane?.reason ?? null,
    summaryPath,
    reportPath: snapshotPath,
    baselinePath: params.baseline.snapshotPath,
  });
  validation.command = `${objectBuild.command.join(" ")} && ${unitDiff.command.join(" ")}`;
  validation.exitCode = 0;
  validation.stdoutPath = objectBuild.stdoutPath;
  validation.stderrPath = unitDiff.stderrPath;
  validation.diffPath = diffPath;
  if (unitReport.sandboxReportPath) validation.sandboxReportPath = unitReport.sandboxReportPath;
  validation.objectTarget = objectTarget;
  return { validation, afterSnapshot: after };
});
