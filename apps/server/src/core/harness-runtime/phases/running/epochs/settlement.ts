import { remoteBuildsEnabledEffect, runBuildCommand } from "@server/core/validation/build/execution.js";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { readRegressionReportEffect, type RegressionReport, type ReportEntry } from "@server/core/validation/objdiff/report.js";
import { orderingQaScanFiles, runQaScanDiffEffect, type QaScanFinding, type QaScanInvocation } from "@server/core/validation/qa/scan-diff.js";
import { resolveAcceptedAdvisories, type AcceptedAdvisoryResolution } from "@server/core/validation/qa/accepted-advisories.js";
import { normalizeAdvisoryPath } from "@server/core/validation/qa/advisory-fingerprint.js";
import { runPreCommitAutofix as runPreCommitAutofixDefault, type PreCommitAutofixResult } from "@server/core/validation/ci-parity/index.js";
import { buildFixerFailureOutput } from "@server/core/validation/failure-output.js";
import { forceReportRunEffect, trustedReportFromRegressionReport, type ReportRunResult } from "@server/core/validation/report";
import { sectionMeasuresFromReport, type SectionMeasure } from "@server/core/validation/objdiff/section-measures.js";
import { ORCHESTRATOR_SCRATCH_EXCLUDES } from "@server/core/harness-runtime/phases/pr/boundary-commit.js";
import { addSavePoint, ensureCampaign, type SavePointRecord } from "@server/core/harness-runtime/phases/pr/state";
import {
  epochIntegrationCommitMessage,
  preparePendingIntegration,
  recordPendingIntegrationFailure,
  type DeferredSavePointEvidence,
} from "@server/core/harness-state";
import type { BoundarySavePointResult } from "@server/core/harness-runtime/phases/pr/save-points-runtime.js";
import { recordDashboardArtifactEffect, type StateStore } from "@server/core/orchestrator-state";
import type { SteeringGateMode } from "@server/core/game-registry/resolver.js";
import { withholdUnverifiedRegression, withholdUnverifiedStoredMeasures } from "@server/core/harness-runtime/phases/running/board/unverified-measures.js";
import { steeringCompletionIndex } from "@server/core/harness-runtime/phases/pr/checkpoint/completion-index.js";
import { steeringGateActive } from "@server/core/tools/steering-gate.js";
import { gitRevAncestry } from "@server/core/validation/steering/unverified-certification.js";
import { judgeRegressionReport } from "./certified-regression.js";
import { blockingWorkerOutputIntegrationCount } from "@server/core/harness-runtime/run-state";
import { addEvent } from "@server/core/harness-runtime/run-state/events.js";
import { activeLockedSourcePaths } from "@server/core/harness-runtime/run-state/targets.js";
import { processWorkerOutputIntegrationQueueEffect } from "@server/core/harness-runtime/phases/running/integration/worker-output-queue.js";
import { requireLease, requireLeaseEffect } from "@server/core/harness-state";
import { activeHarnessSessionId } from "@server/core/harness-state/session.js";
import { getDefaultMeleeKernelRuntime } from "@server/infrastructure/kernel/bridge/runtime.js";
import { submitMeleeWorkflowTraceEvent } from "@server/infrastructure/kernel/bridge/workflow-trace.js";
import type { TargetCandidate } from "@server/core/shared/types/index.js";
import {
  isHostToolPlatform,
  requiredStateToolArtifactError,
  resolveStateToolArtifact,
  resolveToolPlatformEffect,
  type ToolPlatform,
} from "@server/core/tools/platform.js";
import { installMwccCacheShim } from "@server/core/tools/mwcc-cache.js";
import { baseConfigureCommand, configureCommandWithWrapper } from "@server/core/game-registry/configure-command.js";
import {
  isCleanGlobalRegression,
  runConfirmationPass,
  type ConfirmationCandidate,
  type ConfirmationPassResult,
} from "./confirmation-pass.js";
import { completeUnitNames, linkCompleteUnitsFromReportEffect, type LinkCompleteUnitsCheckResult } from "./link-complete-units.js";
import { BUILD_FIXER_TIMEOUT_MS, runCodexBuildFixer, type BuildFixerResult } from "./build-fixer.js";
import { asBoundaryStepError, PhaseTracker, stepFailureCheckpoint } from "./step-failure.js";
import { baselineSourcePath, prepareEpochBaseline, writeBaselineSource } from "./epoch-baseline.js";
import { readinessBoardFields } from "../scheduler/readiness.js";
import { fromPromise, fromSync, reason, runPromise, type Rejected } from "@server/core/shared/run";
import { Config, Data, Effect, Option, Schema } from "effect"

/** An epoch settlement step failed: a git step, the configure, a probe restore or the build fixer. */
export class EpochSettlementError extends Data.TaggedError("EpochSettlementError")<{ readonly message: string }> {}

/** The build fixer's diff could not be propagated; the retained patch is the evidence. */
export class BoundaryBuildFixerPropagationError extends Data.TaggedError("BoundaryBuildFixerPropagationError")<{
  readonly message: string;
  readonly artifactDir: string;
  readonly logPaths: string[];
}> {}

const settlementError = (message: string) => new EpochSettlementError({ message });

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `catch (error) { cleanup(error); throw error }`: the cleanup runs on any failure, then the failure goes on (a cleanup failure wins). */
const onFailure = <A, E, E2>(body: Effect.Effect<A, E>, cleanup: (error: unknown) => Effect.Effect<unknown, E2>): Effect.Effect<A, E | E2> =>
  body.pipe(Effect.catchCause((cause) => Effect.andThen(cleanup(reason(cause)), Effect.failCause(cause))));

/** `try { body } finally { cleanup }`: the cleanup runs after the body, and a cleanup failure wins. */
const withFinally = <A, E, E2>(body: Effect.Effect<A, E>, cleanup: Effect.Effect<unknown, E2>): Effect.Effect<A, E | E2> =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(body);
    yield* cleanup;
    return yield* exit;
  });

/** Runs a lease check callback (it throws when the lease is gone). */
const checkLease = (revalidateLease: () => void) => fromSync(revalidateLease);

/** Paths never staged by an epoch commit: the nested orchestrator repo and generated state. */
const EPOCH_COMMIT_EXCLUDES = ["decomp-orchestrator", ".decomp-orchestrator-state", ...ORCHESTRATOR_SCRATCH_EXCLUDES];
const BUILD_FIXER_PATHSPEC = [".", ":(exclude)build", ":(exclude,glob)**/build/**"];
export const REPORT_BUILD_TIMEOUT_MS = 60 * 60_000;

/** `ORCH_REPORT_BUILD_TIMEOUT_MS`, else the default (an unset, empty, zero or non-numeric value). */
const reportBuildTimeoutMs = Effect.map(
  Config.option(Config.String("ORCH_REPORT_BUILD_TIMEOUT_MS")),
  (value) => Number(Option.getOrElse(value, () => "")) || REPORT_BUILD_TIMEOUT_MS,
);

export interface EpochSettlementOptions {
  baseRef?: string;
  gameKind?: string | null;
  /** Shell command run in the epoch worktree before the report build; "" skips it. */
  configureCommand?: string;
  /** Explicit opt-in for the boundary confirmation pass; default off. */
  confirmationPass?: boolean;
  /** Durable scheduler epoch identity for cycle timeline evidence. */
  epochId?: string;
  label?: string | null;
  /** Current dispatch fencing token for every checkout mutation. */
  leaseId: string;
  /** Untracked build inputs symlinked from the live repo into the worktree (e.g. orig assets). */
  linkPaths?: string[];
  gameId?: string | null;
  /** The game's steering gate: when active, progress withholds unverified and rollback-held functions from done. */
  steeringGate?: SteeringGateMode | null;
  /**
   * The game's ordering policy for the integration drain's scope gate (null =
   * off). Omitted: the queue resolves the run's game, recording
   * `ordering_unresolved` when the descriptor does not resolve.
   */
  orderingPolicy?: import("@server/core/validation/edit-scope/edit-scope.js").EditScopeOrderingPolicy | null;
  /** Format the harness worktree before its snapshot commit. Default on. */
  preCommitAutofixEnabled?: boolean;
  /** Promote units complete in the last published report before snapshotting. Default off. */
  linkCompleteUnitsEnabled?: boolean;
  runLinkCompleteUnitsCheck?: (input: { cwd: string; configureCommand: string; okTarget: string }) => Promise<LinkCompleteUnitsCheckResult>;
  runPreCommitAutofix?: (input: { worktreeDir: string; cacheDir: string }) => Promise<PreCommitAutofixResult>;
  /** One mechanical build-fixer attempt after the initial report build fails. Default on. */
  boundaryBuildFixerEnabled?: boolean;
  runBoundaryBuildFixer?: (input: BoundaryBuildFixerInput) => Promise<BoundaryBuildFixerResult>;
  deferBoundaryFindings?: (input: BoundaryDeferredFinding[]) => Promise<void> | void;
  /** Above this many regressed report rows the cycle pauses instead of admitting repairs. */
  regressionPauseThreshold?: number;
  regressionRequeueLimit?: number;
  reportRelPath?: string;
  reportChangesRelPath?: string;
  baselineRelPath?: string;
  /** When false the cycle plans regression repair but does not admit targets. */
  requeueRegressions?: boolean;
  stateDirRelative?: string | null;
  toolPlatform?: ToolPlatform;
  worktreeDir: string;
  /**
   * When provided, the review_lint QA scan runs against the epoch worktree
   * after the report build (observability only — the L2 ship gate in
   * regression-check is the hard stop). Omitted = no scan.
   */
  qaScan?: {
    orchestratorRoot: string;
    /** Game descriptor for the scan's standards tree; falls back to `{ gameId }` from the settlement options. */
    game?: import("@server/core/shared/types").RunGameMetadata;
    addressNamedStaticDataAllowlist?: import("@server/core/game-registry").AddressNamedStaticDataAllowlistEntry[];
  };
}

export const BoundaryBuildFixerInput = Schema.Struct({
  worktreeDir: Schema.mutableKey(Schema.String),
  failure: Schema.mutableKey(Schema.String),
  timeoutMs: Schema.mutableKey(Schema.Number)
})
export type BoundaryBuildFixerInput = typeof BoundaryBuildFixerInput.Type

// BoundaryBuildFixerResult stays a TypeScript type: it uses the imported type BuildFixerResult.
export type BoundaryBuildFixerResult = BuildFixerResult;

export const BoundaryBuildFixerBaseline = Schema.Struct({
  clean: Schema.Literal(true)
})
export type BoundaryBuildFixerBaseline = typeof BoundaryBuildFixerBaseline.Type

export const BoundaryDeferredFinding = Schema.Struct({
  reason: Schema.mutableKey(Schema.Literals(["boundary_regression_deferred", "boundary_qa_deferred", "boundary_qa_adjudicated"])),
  unit: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  symbol: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  sourcePath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  detail: Schema.mutableKey(Schema.String),
  /** Acceptance evidence; present only on `boundary_qa_adjudicated` (informational, nothing to re-admit). */
  adjudication: Schema.mutableKey(Schema.optionalKey(Schema.suspend(() => BoundaryAdvisoryAdjudication)))
})
export type BoundaryDeferredFinding = typeof BoundaryDeferredFinding.Type

export const BoundaryAdvisoryAdjudication = Schema.Struct({
  ruleId: Schema.mutableKey(Schema.String),
  file: Schema.mutableKey(Schema.String),
  /** af2 fingerprint of the complete flagged line. */
  fingerprint: Schema.mutableKey(Schema.String),
  checkpointIds: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type BoundaryAdvisoryAdjudication = typeof BoundaryAdvisoryAdjudication.Type

// EpochQaGateSummary stays a TypeScript type: it uses the imported type QaScanFinding.
export interface EpochQaGateSummary {
  exitCode: number;
  status: string;
  errors: number;
  warnings: number;
  /** Raw scanner findings; accepted advisories stay in this list and in the counts. */
  findings: QaScanFinding[];
  /**
   * Advisory warnings this settlement's run accepted, resolved at the settled
   * head (§6.10). Present only when at least one finding is exempt.
   */
  adjudicated?: AcceptedAdvisoryResolution["exempt"];
}

export const EpochRegressionSummary = Schema.Struct({
  brokenMatches: Schema.mutableKey(Schema.Number),
  fuzzyRegressions: Schema.mutableKey(Schema.Number),
  metricRegressions: Schema.mutableKey(Schema.Number),
  regressedFunctions: Schema.mutableKey(Schema.Number),
  regressedSections: Schema.mutableKey(Schema.Number)
})
export type EpochRegressionSummary = typeof EpochRegressionSummary.Type

export const EpochRepairResult = Schema.Struct({
  paused: Schema.mutableKey(Schema.Boolean),
  planned: Schema.mutableKey(Schema.Number),
  reasons: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  requeued: Schema.mutableKey(Schema.Number)
})
export type EpochRepairResult = typeof EpochRepairResult.Type

// EpochSettlementResult stays a TypeScript type: it uses the imported type ConfirmationPassResult.
export interface EpochSettlementResult {
  artifactDir: string;
  buildSteps: {
    name: string;
    command: string[];
    exitCode: number;
    durationMs: number;
    stdoutPath?: string;
    stderrPath?: string;
  }[];
  commitSha: string | null;
  committed: boolean;
  confirmation?: ConfirmationPassResult;
  durationMs: number;
  label: string | null;
  lockedPathsExcluded: string[];
  matchedCodePercent: number | null;
  matchedDataPercent: number | null;
  /** Progress measures: steering-gated games withhold unverified and rollback-held functions (see `progressView`). */
  measures: Record<string, unknown>;
  /** The epoch report's own measures (evidence); equal to `measures` without completion holds. */
  reportMeasures?: Record<string, unknown>;
  sectionMeasures: Record<string, SectionMeasure>;
  /** QA scan verdict for this epoch's diff, or null when the scan was not requested. */
  qaGate: EpochQaGateSummary | null;
  regressions: EpochRegressionSummary;
  repair: EpochRepairResult;
  reportCopiedToRepo: boolean;
  savePoint: BoundarySavePointResult;
  savePointEvidence: DeferredSavePointEvidence;
  savePointId: string | null;
  scoreDelta: number;
  worktreeDir: string;
}

const GitResult = Schema.Struct({
  ok: Schema.mutableKey(Schema.Boolean),
  text: Schema.mutableKey(Schema.String)
})
type GitResult = typeof GitResult.Type

// git stays a Promise function: it wraps Bun.spawn; gitEffect lifts it into an Effect.
async function git(cwd: string, args: string[]): Promise<GitResult> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: exitCode === 0, text: exitCode === 0 ? stdout.trimEnd() : [stderr.trim(), stdout.trim()].filter(Boolean).join("\n") };
}

const gitEffect = (cwd: string, args: string[]) => fromPromise(() => git(cwd, args));

function artifactTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function pathspecExcludes(paths: string[]): string[] {
  return paths.map((path) => `:(exclude)${path}`);
}

/** What `commitEpochSnapshot` reads. */
export interface CommitEpochSnapshotParams {
  store: StateStore;
  runId: string;
  epochId: string;
  repoRoot: string;
  excludePaths: string[];
  stateDirRelative: string | null;
  message: string;
  revalidateLease: () => void;
}

/**
 * Commit residual changes except in-flight worker files. Accepted worker
 * output is committed per-accept by the integration queue, so this snapshot
 * usually finds nothing and no-ops with the current head. Active-lease files
 * stay uncommitted on purpose: the epoch measures validated work only, and a
 * half-finished attempt must not poison the checkpoint build. Work excluded
 * here simply lands in a later commit.
 */
export async function commitEpochSnapshot(params: CommitEpochSnapshotParams): Promise<EpochSnapshot> {
  return runPromise(commitEpochSnapshotEffect(params));
}

/** The head an epoch snapshot settled on, and whether it committed. */
export interface EpochSnapshot {
  commitSha: string | null;
  committed: boolean;
  warning: string | null;
}

export const commitEpochSnapshotEffect = (params: CommitEpochSnapshotParams) =>
  Effect.map(Effect.gen(function* () {
    const candidateExcludes = [...EPOCH_COMMIT_EXCLUDES, ...(params.stateDirRelative ? [params.stateDirRelative] : []), ...params.excludePaths];
    // Gitignored paths can never be staged by `add -A`, and naming one in a
    // pathspec makes git exit non-zero ("paths are ignored by .gitignore"),
    // which silently aborted every epoch commit. Exclude only non-ignored paths.
    const excludes: string[] = [];
    for (const path of candidateExcludes) {
      const ignored = yield* gitEffect(params.repoRoot, ["check-ignore", "-q", path]);
      if (!ignored.ok) excludes.push(path);
    }
    yield* checkLease(params.revalidateLease);
    const scratchCleanup = yield* gitEffect(params.repoRoot, [
      "rm",
      "-r",
      "-q",
      "--cached",
      "--ignore-unmatch",
      "--",
      ...ORCHESTRATOR_SCRATCH_EXCLUDES,
    ]);
    if (!scratchCleanup.ok) {
      yield* Effect.logError(`[epoch] failed to remove orchestrator scratch from the index: ${scratchCleanup.text}`);
    }
    const add = yield* gitEffect(params.repoRoot, ["add", "-A", "--", ".", ...pathspecExcludes(excludes)]);
    if (!add.ok) {
      return yield* settlementError(`epoch integration git add failed: ${add.text}`);
    }
    // Per-accept integration commits make the boundary snapshot residual. When
    // nothing is staged the boundary skips the no-op commit and continues with
    // the current head (report build, save point, and epoch worktree still run).
    const staged = yield* gitEffect(params.repoRoot, ["diff", "--cached", "--quiet"]);
    if (staged.ok) {
      const head = yield* gitEffect(params.repoRoot, ["rev-parse", "HEAD"]);
      if (!head.ok || !head.text.trim()) {
        return yield* settlementError(`epoch integration head resolution failed: ${head.text}`);
      }
      return { commitSha: head.text, committed: false, warning: null };
    }
    const branch = yield* gitEffect(params.repoRoot, ["symbolic-ref", "--short", "HEAD"]);
    if (!branch.ok || !branch.text.trim()) {
      return yield* settlementError(`epoch integration branch resolution failed: ${branch.text || "detached HEAD"}`);
    }
    const parent = yield* gitEffect(params.repoRoot, ["rev-parse", "HEAD"]);
    if (!parent.ok || !parent.text.trim()) {
      return yield* settlementError(`epoch integration parent resolution failed: ${parent.text}`);
    }
    const pending = yield* fromSync(() => preparePendingIntegration(params.store, {
      runId: params.runId,
      epochId: params.epochId,
      branch: branch.text,
      parentSha: parent.text,
    }));
    const recordFailure = (failureReason: string) => fromSync(() => recordPendingIntegrationFailure(params.store, {
      runId: params.runId,
      epochId: params.epochId,
      attempt: pending.attempt,
      reason: failureReason,
    }));
    // Snapshot commits are internal checkpoints, and target-repo pre-commit
    // hooks must not abort them. --allow-empty guards a stage/commit race; the
    // truly-empty case already returned above with the current head.
    const commit = yield* onFailure(
      Effect.andThen(checkLease(params.revalidateLease), gitEffect(params.repoRoot, [
        "commit",
        "--allow-empty",
        "--no-verify",
        "-m",
        epochIntegrationCommitMessage(params.message, params.epochId),
      ])),
      (error) => recordFailure(errorText(error)),
    );
    if (!commit.ok) {
      const error = settlementError(`epoch integration git commit failed: ${commit.text}`);
      yield* recordFailure(error.message);
      return yield* error;
    }
    const head = yield* gitEffect(params.repoRoot, ["rev-parse", "HEAD"]);
    return { commitSha: head.ok ? head.text : null, committed: true, warning: null };
  }), (snapshot): EpochSnapshot => snapshot);

/**
 * The epoch worktree is a persistent sibling checkout used for checkpoint
 * builds. It trails the live tree by one epoch, so its ninja state makes each
 * report build incremental; only the first build pays full cost.
 */
const ensureEpochWorktree = (params: { repoRoot: string; worktreeDir: string; commitSha: string; linkPaths: string[]; revalidateLease: () => void }) =>
  Effect.gen(function* () {
    const lease = checkLease(params.revalidateLease);
    const hasGitFile = existsSync(resolve(params.worktreeDir, ".git"));
    const usable = hasGitFile ? yield* gitEffect(params.worktreeDir, ["rev-parse", "--is-inside-work-tree"]) : null;
    if (hasGitFile && !usable?.ok) {
      yield* lease;
      yield* gitEffect(params.repoRoot, ["worktree", "prune"]);
      yield* lease;
      yield* fromPromise(() => rm(params.worktreeDir, { recursive: true, force: true }));
    }

    if (!existsSync(resolve(params.worktreeDir, ".git"))) {
      yield* lease;
      yield* fromPromise(() => mkdir(resolve(params.worktreeDir, ".."), { recursive: true }));
      // A manually deleted worktree directory can stay registered; prune before
      // re-adding so the cycle recovers instead of failing forever. A stale .git
      // file can also point at an old checkout; in that case the generated epoch
      // worktree is discarded above and rebuilt from the current repo.
      yield* lease;
      yield* gitEffect(params.repoRoot, ["worktree", "prune"]);
      yield* lease;
      const added = yield* gitEffect(params.repoRoot, ["worktree", "add", "--detach", params.worktreeDir, params.commitSha]);
      if (!added.ok) return yield* settlementError(`epoch worktree add failed: ${added.text}`);
    } else {
      yield* lease;
      const checkout = yield* gitEffect(params.worktreeDir, ["checkout", "--force", "--detach", params.commitSha]);
      if (!checkout.ok) return yield* settlementError(`epoch worktree checkout failed: ${checkout.text}`);
    }
    for (const linkPath of params.linkPaths) {
      const source = resolve(params.repoRoot, linkPath);
      const destination = resolve(params.worktreeDir, linkPath);
      if (!existsSync(source)) continue;
      yield* lease;
      yield* fromSync(() => {
        if (statSync(source).isDirectory()) {
          linkMissingTree(source, destination);
        } else if (!existsSync(destination)) {
          symlinkSync(source, destination);
        }
      });
    }
  });

function linkMissingTree(sourceDir: string, targetDir: string): number {
  let linked = 0;
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir)) {
    const sourcePath = resolve(sourceDir, entry);
    const targetPath = resolve(targetDir, entry);
    if (statSync(sourcePath).isDirectory()) {
      linked += linkMissingTree(sourcePath, targetPath);
    } else if (!existsSync(targetPath)) {
      symlinkSync(sourcePath, targetPath);
      linked += 1;
    }
  }
  return linked;
}

const runConfigure = (worktreeDir: string, command: string) =>
  Effect.gen(function* () {
    if (!command.trim() || (yield* remoteBuildsEnabledEffect)) return; // Remote report task configures its own workspace.
    // Non-login shell on purpose: a login shell re-sources /etc/profile and can
    // shadow the orchestrator's PATH with stale interpreters (e.g. python 2.7).
    const [stdout, stderr, exitCode] = yield* fromPromise(() => {
      const proc = Bun.spawn(["/bin/sh", "-c", command], { cwd: worktreeDir, stdout: "pipe", stderr: "pipe" });
      return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    });
    if (exitCode !== 0) {
      const output = stderr || stdout || "no output";
      return yield* settlementError(`epoch configure failed (${exitCode}): ${output.slice(-2000)}`);
    }
  });

// runLinkCompleteUnitsCheck stays a Promise function: it is the default runLinkCompleteUnitsCheck callback.
async function runLinkCompleteUnitsCheck(input: { cwd: string; configureCommand: string; okTarget: string }): Promise<LinkCompleteUnitsCheckResult> {
  const command = `${input.configureCommand} && ninja ${shellQuote(input.okTarget)}`;
  const { stdout, stderr, exitCode } = await runBuildCommand(input.cwd, ["/bin/sh", "-c", command]);
  return { exitCode, output: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").slice(-4000) };
}

const seedEpochWibo = (worktreeDir: string, stateDir: string, toolPlatform: ToolPlatform) =>
  Effect.gen(function* () {
    if (yield* remoteBuildsEnabledEffect) return true; // Wibo is supplied by the Linux snapshot.
    const source = yield* fromSync(() => resolveStateToolArtifact({ stateDir, name: "wibo", platform: toolPlatform }));
    if (!source) {
      if (!isHostToolPlatform(toolPlatform)) {
        return yield* Effect.fail(requiredStateToolArtifactError({ stateDir, name: "wibo", platform: toolPlatform }));
      }
      return false;
    }
    const destination = resolve(worktreeDir, "build", "tools", "wibo");
    if (!isHostToolPlatform(toolPlatform)) yield* fromPromise(() => rm(destination, { recursive: true, force: true }));
    yield* fromPromise(() => mkdir(dirname(destination), { recursive: true }));
    yield* fromPromise(() => copyFile(source, destination));
    yield* Effect.ignore(fromPromise(() => chmod(destination, 0o755)));
    yield* fromSync(() => installMwccCacheShim(worktreeDir));
    return true;
  });

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function readJsonObject(path: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

/**
 * The epoch's progress view: the report's measures and regression report with
 * a steering-gated game's active unverified and rollback-held functions withheld (not
 * done: no matched, complete or fuzzy credit, no new match) plus the separate
 * "100% but unverified" figure. The save point, board snapshot, trusted report,
 * events, summary and score delta record this view; the archived report.json
 * and report_changes.json and `reportMeasures` keep the raw evidence. A report
 * that cannot be re-read while rows are active leaves the score unknown.
 */
const progressView = (
  store: StateStore,
  reportPath: string,
  measures: Record<string, unknown>,
  regressionReport: RegressionReport,
  options: EpochSettlementOptions,
) =>
  Effect.gen(function* () {
    const unverified = yield* fromPromise(() => steeringCompletionIndex(store, { gameId: options.gameId ?? null, steeringGate: options.steeringGate ?? null }, options.worktreeDir));
    return yield* fromSync(() => {
      const withheld = withholdUnverifiedStoredMeasures(measures, reportPath, unverified);
      const matchedCode = Number(withheld.matched_code_percent);
      const totalCode = Number(measures.total_code);
      return {
        measures: withheld,
        matchedCodePercent: withheld.matched_code_percent != null && Number.isFinite(matchedCode) ? matchedCode : null,
        regressionReport: withholdUnverifiedRegression(regressionReport, unverified, {
          totalCode: Number.isFinite(totalCode) ? totalCode : null,
          toMeasures: withheld,
        }),
      };
    });
  });

function reportMeasures(reportPath: string): Record<string, unknown> {
  try {
    const report = readJsonObject(reportPath);
    const measures = report.measures;
    return measures && typeof measures === "object" && !Array.isArray(measures) ? (measures as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function sourcePathByUnit(reportPath: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const report = readJsonObject(reportPath);
    for (const unitValue of Array.isArray(report.units) ? report.units : []) {
      const unit = unitValue as Record<string, unknown>;
      const name = typeof unit.name === "string" ? unit.name : "";
      const metadata = (unit.metadata ?? {}) as Record<string, unknown>;
      const sourcePath = typeof metadata.source_path === "string" ? metadata.source_path : "";
      if (name && sourcePath) map.set(name, sourcePath);
    }
  } catch {
    // Missing or malformed report: repair candidates without a source path are skipped.
  }
  return map;
}

function regressionSourcePaths(report: RegressionReport, reportPath: string): string[] {
  const sources = sourcePathByUnit(reportPath);
  return [
    ...report.brokenMatches,
    ...report.fuzzyRegressions,
  ]
    .map((entry) => sources.get(entry.unitName))
    .filter((path): path is string => Boolean(path));
}

const restoreProbePatches = (worktreeDir: string, removed: ConfirmationCandidate[], revalidateLease: () => void) =>
  Effect.gen(function* () {
    for (const candidate of [...removed].reverse()) {
      const patchPath = candidate.patchPath;
      if (!patchPath) continue;
      yield* checkLease(revalidateLease);
      const restored = yield* gitEffect(worktreeDir, ["apply", patchPath]);
      if (!restored.ok) return yield* settlementError(`confirmation probe could not restore ${candidate.integrationId}: ${restored.text}`);
    }
  });

const probeWithoutCandidates = (params: {
  candidates: ConfirmationCandidate[];
  reportPath: string;
  reportChangesPath: string;
  runId: string;
  toolPlatform: ToolPlatform;
  worktreeDir: string;
  revalidateLease: () => void;
  /** Steering-gated games: judges open-verification targets against their certified baseline (`judgeRegressionReport`). */
  judge?: (report: RegressionReport, reportChangesPath: string) => Effect.Effect<RegressionReport, Rejected>;
}) =>
  Effect.gen(function* () {
    const ordered = [...params.candidates].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    const removed: ConfirmationCandidate[] = [];
    const probe = Effect.gen(function* () {
      for (const candidate of ordered) {
        const patchPath = candidate.patchPath;
        if (!patchPath || !existsSync(patchPath)) return false;
        const check = yield* gitEffect(params.worktreeDir, ["apply", "--reverse", "--check", patchPath]);
        if (!check.ok) return false;
        yield* checkLease(params.revalidateLease);
        const reverse = yield* gitEffect(params.worktreeDir, ["apply", "--reverse", patchPath]);
        if (!reverse.ok) return false;
        removed.push(candidate);
      }
      // Report reuse is keyed by HEAD. Removing the generated report forces the
      // probe to observe these uncommitted reverse-applies as well.
      yield* fromPromise(() => rm(params.reportPath, { force: true }));
      yield* forceReportRunEffect(params.worktreeDir, { reportPath: params.reportPath, reportChangesPath: params.reportChangesPath, resetBaseline: false, toolPlatform: params.toolPlatform });
      const raw = yield* readRegressionReportEffect(params.reportChangesPath, `Confirmation probe for run ${params.runId}`, 50);
      const report = params.judge ? yield* params.judge(raw, params.reportChangesPath) : raw;
      return isCleanGlobalRegression(report);
    });
    return yield* withFinally(probe, restoreProbePatches(params.worktreeDir, removed, params.revalidateLease));
  });

const revertConfirmationCandidate = (repoRoot: string, candidate: ConfirmationCandidate, revalidateLease: () => void) =>
  Effect.gen(function* () {
    const patchPath = candidate.patchPath;
    if (!patchPath || !existsSync(patchPath)) {
      return { ok: false, error: `patch is missing: ${patchPath ?? "(none)"}` };
    }
    const lease = checkLease(revalidateLease);
    const paths = [...new Set(candidate.writeSet.filter(Boolean))];
    if (paths.length === 0) return { ok: false, error: "candidate write set is empty" };
    const check = yield* gitEffect(repoRoot, ["apply", "--reverse", "--check", patchPath]);
    if (!check.ok) return { ok: false, error: `reverse apply check failed: ${check.text}` };
    yield* lease;
    const reverse = yield* gitEffect(repoRoot, ["apply", "--reverse", patchPath]);
    if (!reverse.ok) return { ok: false, error: `reverse apply failed: ${reverse.text}` };
    const reapply = Effect.gen(function* () {
      yield* lease;
      yield* gitEffect(repoRoot, ["apply", patchPath]);
      yield* lease;
      yield* gitEffect(repoRoot, ["add", "--", ...paths]);
    });
    yield* lease;
    const stage = yield* gitEffect(repoRoot, ["add", "--", ...paths]);
    if (!stage.ok) {
      yield* reapply;
      return { ok: false, error: `revert staging failed: ${stage.text}` };
    }
    yield* lease;
    const commit = yield* gitEffect(repoRoot, [
      "commit",
      "--no-verify",
      "-m",
      `confirmation: revert regressed integration ${candidate.integrationId.slice(0, 8)}`,
      "--",
      ...paths,
    ]);
    if (!commit.ok) {
      yield* reapply;
      return { ok: false, error: `revert commit failed: ${commit.text}` };
    }
    const head = yield* gitEffect(repoRoot, ["rev-parse", "HEAD"]);
    return { ok: true, revision: head.ok ? head.text : null };
  });

function isSectionRow(entry: ReportEntry): boolean {
  return entry.itemName.startsWith(".");
}

// RegressionRepairPlan stays a TypeScript type: it uses the imported type TargetCandidate.
export interface RegressionRepairPlan {
  paused: boolean;
  reasons: string[];
  repairCandidates: TargetCandidate[];
  summary: EpochRegressionSummary;
}

export function boundaryDeferredFindings(
  plan: RegressionRepairPlan,
  qaGate: EpochQaGateSummary | null,
): BoundaryDeferredFinding[] {
  const findings: BoundaryDeferredFinding[] = plan.repairCandidates.map((candidate) => ({
    reason: "boundary_regression_deferred",
    unit: candidate.unit,
    symbol: candidate.symbol,
    sourcePath: candidate.sourcePath,
    detail: `epoch regression repair: ${candidate.size} bytes at ${candidate.fuzzy.toFixed(2)}%`,
  }));
  const adjudicated = new Map<string, NonNullable<EpochQaGateSummary["adjudicated"]>>();
  for (const exempt of qaGate?.adjudicated ?? []) {
    const key = JSON.stringify(exempt.finding);
    adjudicated.set(key, [...(adjudicated.get(key) ?? []), exempt]);
  }
  for (const finding of qaGate?.findings ?? []) {
    const detail = JSON.stringify(finding);
    // Each exemption covers one physical finding; identical findings beyond
    // the exempt count stay deferred.
    const exempt = adjudicated.get(detail)?.shift();
    if (exempt) {
      findings.push({
        reason: "boundary_qa_adjudicated",
        sourcePath: finding.file,
        detail,
        adjudication: {
          ruleId: finding.rule_id,
          file: finding.file,
          fingerprint: exempt.fingerprint,
          checkpointIds: [exempt.checkpointId],
        },
      });
      continue;
    }
    findings.push({
      reason: "boundary_qa_deferred",
      sourcePath: finding.file,
      detail,
    });
  }
  return findings;
}

function runHasAcceptedAdvisories(store: StateStore, runId: string): boolean {
  try {
    return store.db.query("SELECT 1 FROM accepted_advisory WHERE run_id = ? LIMIT 1").get(runId) !== null;
  } catch {
    // A store without the accepted_advisory table has nothing to honour.
    return false;
  }
}

/** What `epochQaGateSummary` reads. */
export interface EpochQaGateSummaryParams {
  store: StateStore;
  runId: string;
  worktreeDir: string;
  /** The settlement's committed epoch head the worktree was checked out at. */
  settledHead: string | null;
  invocation: QaScanInvocation;
  /** Defaults to resolveAcceptedAdvisories; tests wrap it to change the worktree while it runs. */
  resolveAdvisories?: typeof resolveAcceptedAdvisories;
}

/**
 * The epoch QA observability summary for one scan of the settled head. The
 * raw scanner verdict is kept as is. When the settlement's run has accepted
 * advisories, its advisory warnings are resolved against that run's records
 * at the settled head (clean files, full line, af2, integration, blame);
 * exempt ones are listed under `adjudicated`. Every doubt (tool error, a
 * worktree not at the settled head before or after resolution, an exempted
 * file no longer clean after it, a resolver failure) leaves the findings out
 * of `adjudicated`, so they are deferred exactly as before.
 */
export async function epochQaGateSummary(params: EpochQaGateSummaryParams): Promise<EpochQaGateSummary> {
  return runPromise(epochQaGateSummaryEffect(params));
}

export const epochQaGateSummaryEffect = (params: EpochQaGateSummaryParams): Effect.Effect<EpochQaGateSummary> =>
  Effect.gen(function* () {
    const { invocation } = params;
    const summary: EpochQaGateSummary = {
      exitCode: invocation.exitCode,
      status: invocation.toolError !== null ? "tool_error" : (invocation.result?.status ?? "unknown"),
      errors: invocation.result?.counts.errors ?? 0,
      warnings: invocation.result?.counts.warnings ?? 0,
      findings: invocation.result?.findings ?? [],
    };
    if (invocation.toolError !== null || summary.findings.length === 0) return summary;
    const settledHead = params.settledHead;
    if (!settledHead || !runHasAcceptedAdvisories(params.store, params.runId)) return summary;
    const adjudicate = Effect.gen(function* () {
      // The scan read the worktree's committed HEAD; only the settled head itself is resolvable.
      const head = yield* gitEffect(params.worktreeDir, ["rev-parse", "HEAD"]);
      if (!head.ok || head.text !== settledHead) {
        yield* Effect.logError(`[epoch] qa scan worktree is not at the settled head ${settledHead}; accepted advisories are not honoured`);
        return;
      }
      const resolution = yield* fromPromise(() => (params.resolveAdvisories ?? resolveAcceptedAdvisories)({
        store: params.store,
        runId: params.runId,
        repoRoot: params.worktreeDir,
        headRev: settledHead,
        findings: summary.findings,
      }));
      if (resolution.exempt.length === 0) return;
      // Resolution awaited several git reads: publish only evidence that still
      // describes the settled head, with every exempted file still clean.
      const headAfter = yield* gitEffect(params.worktreeDir, ["rev-parse", "HEAD"]);
      if (!headAfter.ok || headAfter.text !== settledHead) {
        yield* Effect.logError(`[epoch] qa scan worktree left the settled head ${settledHead} during resolution; accepted advisories are not honoured`);
        return;
      }
      const exemptFiles = [...new Set(resolution.exempt.map((entry) => normalizeAdvisoryPath(entry.finding.file)))];
      const status = yield* gitEffect(params.worktreeDir, ["--literal-pathspecs", "status", "--porcelain", "--untracked-files=all", "--", ...exemptFiles]);
      if (!status.ok || status.text.trim() !== "") {
        yield* Effect.logError("[epoch] an exempted file changed during resolution; accepted advisories are not honoured");
        return;
      }
      summary.adjudicated = resolution.exempt;
    });
    yield* adjudicate.pipe(Effect.catchCause((cause) =>
      Effect.logError(`[epoch] accepted-advisory resolution failed; every QA finding stays deferred: ${errorText(reason(cause))}`)));
    return summary;
  });

/**
 * Regressed functions become ordinary epoch targets through readmission instead
 * of revert-and-bisect.
 * Section rows (data/rodata) count toward the pause decision but are not
 * admissible as function targets.
 */
export function planRegressionRepair(
  report: Pick<RegressionReport, "brokenMatches" | "fuzzyRegressions" | "regressions">,
  params: {
    pauseThreshold: number;
    requeueLimit: number;
    sourcePaths: Map<string, string>;
  },
): RegressionRepairPlan {
  const regressed = [...report.brokenMatches, ...report.fuzzyRegressions];
  const regressedFunctions = regressed.filter((entry) => !isSectionRow(entry));
  const regressedSections = regressed.length - regressedFunctions.length;
  const summary: EpochRegressionSummary = {
    brokenMatches: report.brokenMatches.length,
    fuzzyRegressions: report.fuzzyRegressions.length,
    metricRegressions: report.regressions.length,
    regressedFunctions: regressedFunctions.length,
    regressedSections,
  };
  const reasons: string[] = [];

  const paused = params.pauseThreshold > 0 && regressed.length > params.pauseThreshold;
  if (paused) {
    reasons.push(`${regressed.length} regressed rows exceed pause threshold ${params.pauseThreshold}; refusing to admit repairs or continue`);
  }

  const ordered = [...regressedFunctions].sort((left, right) => left.bytesDelta - right.bytesDelta);
  const repairCandidates: TargetCandidate[] = [];
  for (const entry of ordered) {
    if (repairCandidates.length >= params.requeueLimit) {
      reasons.push(`repair admission limit ${params.requeueLimit} reached; ${ordered.length - repairCandidates.length} regressed functions left to next epoch`);
      break;
    }
    const sourcePath = params.sourcePaths.get(entry.unitName) ?? "";
    if (!sourcePath) {
      reasons.push(`no source path for regressed ${entry.unitName}::${entry.itemName}; skipped`);
      continue;
    }
    repairCandidates.push({
      unit: entry.unitName,
      sourcePath,
      symbol: entry.itemName,
      size: entry.size,
      fuzzy: entry.toPercent,
      kind: "function",
    });
  }
  return { paused, reasons, repairCandidates, summary };
}

function compactSteps(result: ReportRunResult): EpochSettlementResult["buildSteps"] {
  return result.steps.map((step) => ({
    name: step.name,
    command: step.command,
    exitCode: step.exitCode,
    durationMs: step.durationMs,
    ...(step.stdoutPath ? { stdoutPath: step.stdoutPath } : {}),
    ...(step.stderrPath ? { stderrPath: step.stderrPath } : {}),
  }));
}

// runCodexBoundaryBuildFixer stays a Promise function: it is the default runBoundaryBuildFixer callback.
export async function runCodexBoundaryBuildFixer(input: BoundaryBuildFixerInput): Promise<BoundaryBuildFixerResult> {
  const prompt = [
    "Fix only the mechanical build break described below in this epoch worktree.",
    "Limit edits to the named failing translation units and symbols. Typical allowed fixes are naming conflicts, signature drift, and residual shims.",
    "Do not perform new decompilation work, improve matching, refactor unrelated code, or broaden the diff. Make the smallest change that can make the existing report build green.",
    "Do not run Ninja, compilers, or builds on this host. Edit the source using the supplied diagnostics; the harness validates your patch in Daytona after you return.",
    "Failing translation units and compiler excerpts:",
    input.failure,
  ].join("\n\n");
  return runCodexBuildFixer({ worktreeDir: input.worktreeDir, prompt, timeoutMs: input.timeoutMs });
}

export async function prepareBoundaryBuildFixer(worktreeDir: string): Promise<BoundaryBuildFixerBaseline> {
  return runPromise(prepareBoundaryBuildFixerEffect(worktreeDir));
}

export const prepareBoundaryBuildFixerEffect = (worktreeDir: string) =>
  Effect.gen(function* () {
    const status = yield* gitEffect(worktreeDir, ["status", "--porcelain", "--untracked-files=all", "--", ...BUILD_FIXER_PATHSPEC]);
    if (!status.ok) return yield* settlementError(`boundary build-fixer baseline check failed: ${status.text}`);
    if (status.text.trim()) {
      return yield* settlementError(`boundary build-fixer requires a clean worktree before editing: ${status.text}`);
    }
    const baseline: BoundaryBuildFixerBaseline = { clean: true };
    return baseline;
  });

/** The steps of a report build with one fixer attempt, as Effects. */
export interface ReportBuildWithFixerSteps<T, E, EF> {
  enabled: boolean;
  runReport: Effect.Effect<T, E>;
  runFixer: (failure: unknown) => Effect.Effect<BoundaryBuildFixerResult, EF>;
  onFixerEvent?: (status: "started" | "finished", result?: BoundaryBuildFixerResult) => Effect.Effect<void, EF>;
  onFixerRetrySucceeded?: (result: BoundaryBuildFixerResult) => Effect.Effect<void, EF>;
  onFixerRetryFailed?: (result?: BoundaryBuildFixerResult) => Effect.Effect<void, EF>;
}

export async function runReportBuildWithFixer<T>(input: {
  enabled: boolean;
  runReport: () => Promise<T>;
  runFixer: (failure: unknown) => Promise<BoundaryBuildFixerResult>;
  onFixerEvent?: (status: "started" | "finished", result?: BoundaryBuildFixerResult) => void | Promise<void>;
  onFixerRetrySucceeded?: (result: BoundaryBuildFixerResult) => Promise<void>;
  onFixerRetryFailed?: (result?: BoundaryBuildFixerResult) => Promise<void>;
}): Promise<T> {
  const { onFixerEvent, onFixerRetrySucceeded, onFixerRetryFailed } = input;
  return runPromise(runReportBuildWithFixerEffect({
    enabled: input.enabled,
    runReport: fromPromise(input.runReport),
    runFixer: (failure) => fromPromise(() => input.runFixer(failure)),
    ...(onFixerEvent ? { onFixerEvent: (status, result) => Effect.asVoid(fromPromise(() => onFixerEvent(status, result))) } : {}),
    ...(onFixerRetrySucceeded ? { onFixerRetrySucceeded: (result) => fromPromise(() => onFixerRetrySucceeded(result)) } : {}),
    ...(onFixerRetryFailed ? { onFixerRetryFailed: (result) => fromPromise(() => onFixerRetryFailed(result)) } : {}),
  }));
}

/**
 * Runs the report; on a failure (when enabled) runs one fixer attempt and the
 * report once more. A failed attempt calls `onFixerRetryFailed` and fails with
 * the report's own failure (or the fixer's, or the retry's).
 */
export const runReportBuildWithFixerEffect = <T, E, EF>(input: ReportBuildWithFixerSteps<T, E, EF>): Effect.Effect<T, E | EF> =>
  input.runReport.pipe(Effect.catchCause((reportFailure) => Effect.gen(function* () {
    if (!input.enabled) return yield* Effect.failCause(reportFailure);
    const retryFailed = (result?: BoundaryBuildFixerResult) => input.onFixerRetryFailed?.(result) ?? Effect.void;
    const failAfter = <A>(step: Effect.Effect<A, E | EF>, result?: BoundaryBuildFixerResult) =>
      step.pipe(Effect.catchCause((cause) => Effect.andThen(retryFailed(result), Effect.failCause(cause))));
    yield* input.onFixerEvent?.("started") ?? Effect.void;
    const result = yield* failAfter(input.runFixer(reason(reportFailure)));
    yield* failAfter(input.onFixerEvent?.("finished", result) ?? Effect.void, result);
    if (result.timedOut || result.exitCode !== 0) {
      yield* retryFailed(result);
      return yield* Effect.failCause(reportFailure);
    }
    return yield* failAfter(Effect.gen(function* () {
      const retry = yield* input.runReport;
      yield* input.onFixerRetrySucceeded?.(result) ?? Effect.void;
      return retry;
    }), result);
  })));

function stateDirRelativeToRepo(repoRoot: string, stateDir: string): string | null {
  const rel = relative(repoRoot, stateDir);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : null;
}

// EpochProgressParams stays a TypeScript type: it intersects `Record<string, unknown>`, which is not a struct of this file.
type EpochProgressParams = {
  label: string | null;
  message: string;
  phase: string;
  status: "started" | "finished" | "skipped" | "warning" | "propagated" | "failed" | "reverted";
} & Record<string, unknown>;

type EpochProgressReporter = (params: EpochProgressParams) => void;

function epochProgress(
  store: StateStore,
  runId: string,
  params: EpochProgressParams,
): void {
  const { label, message, phase, status, ...extra } = params;
  console.error(`[epoch] ${label ?? runId.slice(0, 8)} ${phase} ${status}: ${message}`);
  addEvent(store, runId, "epoch_checkpoint_progress", "epoch-cycle", {
    label,
    message,
    phase,
    status,
    ...extra,
    created_by: "epoch-cycle",
  });
}

/** What `runLinkCompleteUnitsStep` reads. */
export interface LinkCompleteUnitsStepInput {
  store: StateStore;
  runId: string;
  repoRoot: string;
  reportRelPath: string;
  label: string | null;
  enabled: boolean;
  configureCommand: string;
  progress?: EpochProgressReporter;
  runCheck?: ((input: { cwd: string; configureCommand: string; okTarget: string }) => Promise<LinkCompleteUnitsCheckResult>) | undefined;
}

export async function runLinkCompleteUnitsStep(input: LinkCompleteUnitsStepInput): Promise<string[]> {
  return runPromise(runLinkCompleteUnitsStepEffect(input));
}

const readPublishedCompleteUnits = (path: string) =>
  Effect.gen(function* () {
    const text = yield* fromSync(() => readFileSync(path, "utf8"));
    return yield* fromSync(() => completeUnitNames(JSON.parse(text) as unknown));
  });

export const runLinkCompleteUnitsStepEffect = (input: LinkCompleteUnitsStepInput) =>
  Effect.gen(function* () {
    const progress = input.progress ?? ((params) => epochProgress(input.store, input.runId, params));
    const publishedReportPath = resolve(input.repoRoot, input.reportRelPath);
    const configurePath = resolve(input.repoRoot, "configure.py");
    if (!input.enabled) {
      const candidateUnits = existsSync(publishedReportPath)
        ? yield* readPublishedCompleteUnits(publishedReportPath)
        : [];
      progress({
        label: input.label, phase: "link_complete_units", status: candidateUnits.length > 0 ? "warning" : "skipped",
        message: candidateUnits.length > 0
          ? `${candidateUnits.length} complete unit candidate(s) not linked; enable --link-complete-units to verify the final DOL`
          : "complete-unit linking disabled",
        complete_units: candidateUnits, flipped_units: [],
      });
      return candidateUnits;
    }
    if (!existsSync(publishedReportPath) || !existsSync(configurePath)) {
      progress({
        label: input.label, phase: "link_complete_units", status: "skipped",
        message: !existsSync(publishedReportPath) ? "no published report available" : "configure.py not found",
        flipped_units: [],
      });
      return [];
    }

    const candidateUnits = yield* readPublishedCompleteUnits(publishedReportPath);
    const okTarget = join(dirname(input.reportRelPath), "ok");
    progress({
      label: input.label, phase: "link_complete_units", status: "started",
      message: "linking units complete in the previous published report",
      complete_units: candidateUnits, flipped_units: [],
    });
    const linked = yield* linkCompleteUnitsFromReportEffect({
      configurePath,
      reportPath: publishedReportPath,
      verify: () => (input.runCheck ?? runLinkCompleteUnitsCheck)({ cwd: input.repoRoot, configureCommand: input.configureCommand, okTarget }),
    });
    if (linked.status === "reverted") {
      progress({
        label: input.label, phase: "link_complete_units", status: "reverted",
        message: `final DOL check failed; restored configure.py: ${linked.check?.output || `ninja ${okTarget} exited ${linked.check?.exitCode}`}`.slice(0, 1000),
        complete_units: linked.completeUnits, flipped_units: linked.flippedUnits,
        failing_check: { target: okTarget, exit_code: linked.check?.exitCode, output: linked.check?.output },
      });
    } else {
      progress({
        label: input.label, phase: "link_complete_units", status: "finished",
        message: `linked ${linked.flippedUnits.length} complete unit(s) after the final DOL check passed`,
        complete_units: linked.completeUnits, flipped_units: linked.flippedUnits, missing_units: linked.missingUnits,
      });
    }
    return linked.completeUnits;
  });

/** What `propagateBoundaryBuildFixer` reads. */
export interface PropagateBoundaryBuildFixerInput {
  store: StateStore;
  runId: string;
  repoRoot: string;
  worktreeDir: string;
  artifactDir: string;
  label: string | null;
  revalidateLease: () => void;
  progress?: EpochProgressReporter;
  baseline?: BoundaryBuildFixerBaseline | undefined;
}

export async function propagateBoundaryBuildFixer(input: PropagateBoundaryBuildFixerInput): Promise<{ commitSha: string; files: string[]; patchPath: string }> {
  return runPromise(propagateBoundaryBuildFixerEffect(input));
}

export const propagateBoundaryBuildFixerEffect = (input: PropagateBoundaryBuildFixerInput) =>
  Effect.gen(function* () {
    const progress = input.progress ?? ((params) => epochProgress(input.store, input.runId, params));
    const lease = checkLease(input.revalidateLease);
    const diffPathspec = BUILD_FIXER_PATHSPEC;
    const [diff, changedFiles] = yield* Effect.all([
      gitEffect(input.worktreeDir, ["diff", "--binary", "HEAD", "--", ...diffPathspec]),
      gitEffect(input.worktreeDir, ["diff", "--name-only", "-z", "HEAD", "--", ...diffPathspec]),
    ], { concurrency: "unbounded" });
    if (!diff.ok) return yield* settlementError(`boundary build-fixer diff capture failed: ${diff.text}`);
    if (!changedFiles.ok) return yield* settlementError(`boundary build-fixer file capture failed: ${changedFiles.text}`);
    const files = changedFiles.text.split("\0").filter(Boolean).sort();
    if (input.baseline) {
      const untracked = yield* gitEffect(input.worktreeDir, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...BUILD_FIXER_PATHSPEC]);
      if (!untracked.ok) return yield* settlementError(`boundary build-fixer untracked file capture failed: ${untracked.text}`);
      const untrackedFiles = untracked.text.split("\0").filter(Boolean).sort();
      if (untrackedFiles.length > 0) {
        return yield* settlementError(`boundary build-fixer created untracked file(s) that cannot be propagated: ${untrackedFiles.join(", ")}`);
      }
    }
    yield* fromPromise(() => mkdir(input.artifactDir, { recursive: true }));
    const patchPath = resolve(input.artifactDir, "boundary-build-fixer.patch");
    yield* fromPromise(() => writeFile(patchPath, diff.text ? `${diff.text}\n` : ""));

    const fail = (message: string) => Effect.fail(new BoundaryBuildFixerPropagationError({
      message: `${message}; fixer diff retained at ${patchPath}`,
      artifactDir: input.artifactDir,
      logPaths: [patchPath],
    }));
    if (files.length === 0 || !diff.text.trim()) return yield* fail("boundary build-fixer produced no tracked diff to propagate");

    const existingChanges = yield* gitEffect(input.repoRoot, ["diff", "--quiet", "HEAD", "--", ...files]);
    if (!existingChanges.ok) return yield* fail("boundary build-fixer files already have harness-worktree changes");
    yield* lease;
    const check = yield* gitEffect(input.repoRoot, ["apply", "--3way", "--check", patchPath]);
    if (!check.ok) return yield* fail(`boundary build-fixer patch does not apply cleanly: ${check.text}`);
    const restoreHarnessFiles = Effect.gen(function* () {
      const reset = yield* gitEffect(input.repoRoot, ["reset", "--", ...files]);
      const checkout = yield* gitEffect(input.repoRoot, ["checkout", "--", ...files]);
      if (!reset.ok || !checkout.ok) {
        return yield* settlementError(`boundary build-fixer harness-worktree cleanup failed: ${[reset.text, checkout.text].filter(Boolean).join("\n")}`);
      }
    });
    // Nothing is committed until the last step succeeds, so any failure restores the harness files.
    yield* onFailure(Effect.gen(function* () {
      yield* lease;
      const apply = yield* gitEffect(input.repoRoot, ["apply", "--3way", patchPath]);
      if (!apply.ok) return yield* fail(`boundary build-fixer patch does not apply cleanly: ${apply.text}`);
      yield* lease;
      const stage = yield* gitEffect(input.repoRoot, ["add", "--", ...files]);
      if (!stage.ok) return yield* fail(`boundary build-fixer staging failed: ${stage.text}`);
      yield* lease;
      const commit = yield* gitEffect(input.repoRoot, [
        "commit", "--no-verify", "-m", `boundary build-fixer: ${files.join(", ")}`, "--", ...files,
      ]);
      if (!commit.ok) return yield* fail(`boundary build-fixer commit failed: ${commit.text}`);
    }), () => restoreHarnessFiles);
    const head = yield* gitEffect(input.repoRoot, ["rev-parse", "HEAD"]);
    if (!head.ok || !head.text.trim()) return yield* fail(`boundary build-fixer head resolution failed: ${head.text}`);
    yield* lease;
    const resync = yield* gitEffect(input.worktreeDir, ["checkout", "--force", "--detach", head.text]);
    if (!resync.ok) return yield* fail(`boundary build-fixer epoch worktree resync failed: ${resync.text}`);
    progress({
      label: input.label,
      phase: "report_build_fixer",
      status: "propagated",
      message: `propagated ${files.length} build-fixer file(s) at ${head.text.slice(0, 10)}`,
      files,
      commit_sha: head.text,
      artifact_path: patchPath,
    });
    return { commitSha: head.text, files, patchPath };
  });

export async function discardBoundaryBuildFixer(
  worktreeDir: string,
  revalidateLease: () => void,
  baseline?: BoundaryBuildFixerBaseline,
): Promise<void> {
  return runPromise(discardBoundaryBuildFixerEffect(worktreeDir, revalidateLease, baseline));
}

export const discardBoundaryBuildFixerEffect = (
  worktreeDir: string,
  revalidateLease: () => void,
  baseline?: BoundaryBuildFixerBaseline,
) =>
  Effect.gen(function* () {
    yield* checkLease(revalidateLease);
    const reset = yield* gitEffect(worktreeDir, ["reset", "--hard", "HEAD"]);
    if (!reset.ok) return yield* settlementError(`boundary build-fixer cleanup failed after report retry: ${reset.text}`);
    if (baseline) {
      yield* checkLease(revalidateLease);
      const untracked = yield* gitEffect(worktreeDir, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...BUILD_FIXER_PATHSPEC]);
      if (!untracked.ok) return yield* settlementError(`boundary build-fixer untracked cleanup scan failed after report retry: ${untracked.text}`);
      const untrackedFiles = untracked.text.split("\0").filter(Boolean).sort();
      if (untrackedFiles.length > 0) {
        const clean = yield* gitEffect(worktreeDir, ["clean", "-fd", "--", ...untrackedFiles]);
        if (!clean.ok) return yield* settlementError(`boundary build-fixer untracked cleanup failed after report retry: ${clean.text}`);
      }
    }
  });

/** What `runPreCommitAutofixStep` reads. */
export interface PreCommitAutofixStepInput {
  store: StateStore;
  runId: string;
  repoRoot: string;
  stateDir: string;
  label: string | null;
  enabled: boolean;
  progress?: EpochProgressReporter;
  runPreCommitAutofix?: EpochSettlementOptions["runPreCommitAutofix"];
}

export async function runPreCommitAutofixStep(input: PreCommitAutofixStepInput): Promise<PreCommitAutofixResult | null> {
  return runPromise(runPreCommitAutofixStepEffect(input));
}

export const runPreCommitAutofixStepEffect = (input: PreCommitAutofixStepInput) =>
  Effect.gen(function* () {
    const progress = input.progress ?? ((params) => epochProgress(input.store, input.runId, params));
    if (!input.enabled) {
      progress({ label: input.label, phase: "precommit_autofix", status: "skipped", message: "pre-commit autofix disabled", reformatted_file_count: 0 });
      return null;
    }
    progress({ label: input.label, phase: "precommit_autofix", status: "started", message: "running pre-commit autofix in harness worktree" });
    const autofix = yield* fromPromise(() => (input.runPreCommitAutofix ?? runPreCommitAutofixDefault)({ worktreeDir: input.repoRoot, cacheDir: resolve(input.stateDir, "pre-commit-cache") }));
    if (autofix.status === "skipped") {
      yield* Effect.logError(`[epoch] pre-commit autofix skipped: ${autofix.warnings.join("; ")}`);
      progress({ label: input.label, phase: "precommit_autofix", status: "skipped", message: autofix.warnings[0] ?? "pre-commit unavailable", reformatted_file_count: 0 });
      return autofix;
    }
    for (const warning of autofix.warnings) yield* Effect.logError(`[epoch] pre-commit autofix warning: ${warning}`);
    progress({
      label: input.label, phase: "precommit_autofix", status: "finished",
      message: `pre-commit autofix reformatted ${autofix.reformattedFiles.length} file(s)`,
      reformatted_file_count: autofix.reformattedFiles.length, reformatted_files: autofix.reformattedFiles.slice(0, 100),
      warning_count: autofix.warnings.length, warnings: autofix.warnings.slice(0, 20),
    });
    return autofix;
  });

const submitEpochWorkflowEvent = (input: {
  store: StateStore;
  gameId?: string | null | undefined;
  runId: string;
  epochId?: string | undefined;
  gameEventId: string;
  status: "started" | "completed" | "failed";
  detail?: string | undefined;
}) =>
  Effect.gen(function* () {
    const gameId = input.gameId?.trim();
    const epochId = input.epochId?.trim();
    if (!gameId || !epochId) return;
    const sessionId = yield* fromSync(() => activeHarnessSessionId(input.store.db, gameId));
    if (!sessionId) return;
    const runtime = yield* fromPromise(() => getDefaultMeleeKernelRuntime({
      database: { stateDir: input.store.stateDir },
    }));
    if (!runtime) return;
    yield* fromPromise(() => submitMeleeWorkflowTraceEvent({
      runtime,
      kind: "epoch",
      gameId,
      sessionId,
      correlationId: input.runId,
      gameEventId: input.gameEventId,
      causedByEventId: null,
      operation: `epoch.${input.status}`,
      status: input.status,
      detail: input.detail,
      metadata: { runId: input.runId, epochId },
    }));
  }).pipe(Effect.catchCause((cause) => Effect.logWarning(
    `Epoch trace emission failed for ${input.epochId ?? "unknown"} (${input.status}): ${errorText(reason(cause))}`,
  )));

/**
 * One epoch checkpoint: commit validated work (excluding in-flight worker
 * files), rebuild the full objdiff report in the trailing worktree, publish
 * the fresh report to the live repo for board scoring, admit regression
 * repairs, record the progress save point, and let the caller refresh target
 * availability from the now-fresh board after the boundary closes.
 */
export async function runEpochSettlement(store: StateStore, runId: string, repoRoot: string, stateDir: string, options: EpochSettlementOptions): Promise<EpochSettlementResult> {
  return runPromise(runEpochSettlementEffect(store, runId, repoRoot, stateDir, options));
}

export const runEpochSettlementEffect = (store: StateStore, runId: string, repoRoot: string, stateDir: string, options: EpochSettlementOptions) =>
  Effect.gen(function* () {
    // Bracket the cycle with events so observers (the dashboard) can tell an
    // in-flight checkpoint build apart from one that is merely due.
    const startedEventId = yield* fromSync(() => addEvent(store, runId, "epoch_started", "epoch-cycle", { label: options.label ?? null, created_by: "epoch-cycle" }));
    yield* submitEpochWorkflowEvent({
      store,
      gameId: options.gameId,
      runId,
      epochId: options.epochId,
      gameEventId: startedEventId,
      status: "started",
    });
    const settled = Effect.gen(function* () {
      const result = yield* runEpochSettlementInner(store, runId, repoRoot, stateDir, options);
      const finishedEventId = yield* fromSync(() => addEvent(store, runId, "epoch_finished", "epoch-cycle", {
        label: options.label ?? null,
        status: result.repair.paused ? "paused" : "success",
        matched_code_percent: result.matchedCodePercent,
        created_by: "epoch-cycle",
      }));
      yield* submitEpochWorkflowEvent({
        store,
        gameId: options.gameId,
        runId,
        epochId: options.epochId,
        gameEventId: finishedEventId,
        status: "completed",
        detail: result.repair.paused ? "epoch paused for regression repair" : undefined,
      });
      return result;
    });
    return yield* onFailure(settled, (error) => Effect.gen(function* () {
      const finishedEventId = yield* fromSync(() => addEvent(store, runId, "epoch_finished", "epoch-cycle", {
        label: options.label ?? null,
        status: "error",
        error: errorText(error).slice(0, 2000),
        created_by: "epoch-cycle",
      }));
      yield* submitEpochWorkflowEvent({
        store,
        gameId: options.gameId,
        runId,
        epochId: options.epochId,
        gameEventId: finishedEventId,
        status: "failed",
        detail: errorText(error),
      });
    }));
  });

const runEpochSettlementInner = (store: StateStore, runId: string, repoRoot: string, stateDir: string, options: EpochSettlementOptions) =>
  Effect.gen(function* () {
    const label = options.label ?? null;
    const artifactDir = resolve(stateDir, "epochs", artifactTimestamp());
    const tracker = new PhaseTracker<EpochProgressParams>((params) => epochProgress(store, runId, params));
    let attributablePhase = "integration_drain";
    const progress = (params: EpochProgressParams): void => {
      // A terminal event closes dashboard progress, but its phase stays attributable
      // until the next phase starts so failures between steps never lose their owner.
      if (params.status === "started") attributablePhase = params.phase;
      tracker.progress(params);
    };
    return yield* runEpochSettlementInnerTracked(store, runId, repoRoot, stateDir, options, artifactDir, progress).pipe(
      Effect.catchCause((cause) => Effect.gen(function* () {
        const phase = tracker.current() ?? attributablePhase;
        const failure = asBoundaryStepError(reason(cause), { phase, artifactDir });
        yield* fromSync(() => progress({
          label,
          phase,
          status: "failed",
          ...stepFailureCheckpoint(failure),
        }));
        return yield* Effect.fail(failure);
      })),
    );
  });

const runEpochSettlementInnerTracked = (
  store: StateStore,
  runId: string,
  repoRoot: string,
  stateDir: string,
  options: EpochSettlementOptions,
  artifactDir: string,
  progress: EpochProgressReporter,
) =>
  Effect.gen(function* () {
  const startedAt = Date.now();
  const lease = Effect.asVoid(requireLeaseEffect(store, options.leaseId, options.gameId ?? undefined));
  // The lease check as the callback the steps take; it throws when the lease is gone.
  const revalidateLease = (): void => {
    requireLease(store, options.leaseId, options.gameId ?? undefined);
  };
  yield* lease;
  const label = options.label ?? null;
  const reportRelPath = options.reportRelPath ?? "build/GALE01/report.json";
  const reportChangesRelPath = options.reportChangesRelPath ?? join(dirname(reportRelPath), "report_changes.json");
  const baselineRelPath = options.baselineRelPath ?? join(dirname(reportRelPath), "baseline.json");
  const reportPaths = { reportPath: reportRelPath, reportChangesPath: reportChangesRelPath, baselinePath: baselineRelPath };
  const toolPlatform = yield* resolveToolPlatformEffect({ targetPlatform: options.toolPlatform ?? null });
  const confirmationEnabled = options.confirmationPass ?? false;
  progress({
    label,
    phase: "integration_drain",
    status: "started",
    message: "checking worker integration queue before checkpoint build",
  });
  const integrationDrain = yield* processWorkerOutputIntegrationQueueEffect({
    dryRun: false,
    leaseId: options.leaseId,
    ...(options.orderingPolicy !== undefined ? { ordering: options.orderingPolicy } : {}),
    limit: 64,
    repoRoot,
    runId,
    stateDir,
    store,
  });
  const blockingIntegrations = yield* fromSync(() => blockingWorkerOutputIntegrationCount(store, runId));
  if (blockingIntegrations > 0) {
    return yield* settlementError(
      `epoch checkpoint blocked by ${blockingIntegrations} unresolved worker output integration item(s): ${JSON.stringify(integrationDrain.queueSummary)}`,
    );
  }
  progress({
    label,
    phase: "integration_drain",
    status: "finished",
    message: "worker integration queue drained",
    queue_summary: integrationDrain.queueSummary,
  });
  const lockedPaths = [...(yield* fromSync(() => activeLockedSourcePaths(store)))].sort();
  const stateDirRelative = options.stateDirRelative !== undefined ? options.stateDirRelative : stateDirRelativeToRepo(repoRoot, stateDir);
  const epochId = options.epochId?.trim();
  if (!epochId) return yield* settlementError("epochId is required for a recoverable epoch integration commit");

  const previousCompleteUnits = new Set<string>();
  const baseCommand = options.configureCommand ?? baseConfigureCommand(options.gameKind ? { kind: options.gameKind } : {});
  for (const unit of yield* runLinkCompleteUnitsStepEffect({
    store, runId, repoRoot, reportRelPath, label,
    enabled: options.linkCompleteUnitsEnabled === true,
    configureCommand: baseCommand,
    progress,
    runCheck: options.runLinkCompleteUnitsCheck,
  })) previousCompleteUnits.add(unit);

  yield* runPreCommitAutofixStepEffect({
    store, runId, repoRoot, stateDir, label,
    enabled: options.preCommitAutofixEnabled !== false,
    progress,
    runPreCommitAutofix: options.runPreCommitAutofix,
  });

  progress({
    label,
    phase: "snapshot_commit",
    status: "started",
    message: `committing epoch snapshot with ${lockedPaths.length} locked path(s) excluded`,
    locked_path_count: lockedPaths.length,
  });
  let snapshot = yield* commitEpochSnapshotEffect({
    store,
    runId,
    epochId,
    repoRoot,
    excludePaths: lockedPaths,
    stateDirRelative,
    message: `epoch(${runId.slice(0, 8)}): ${label ?? artifactTimestamp()}`,
    revalidateLease,
  });
  const snapshotCommit = snapshot.commitSha;
  if (!snapshotCommit) return yield* settlementError("epoch commit failed: could not resolve HEAD");
  if (snapshot.warning) {
    yield* Effect.logError(`[epoch] ${snapshot.warning}`);
    progress({
      label,
      phase: "snapshot_commit",
      status: "warning",
      message: `epoch snapshot commit failed: ${snapshot.warning.slice(0, 500)}`,
    });
  }
  progress({
    label,
    phase: "snapshot_commit",
    status: "finished",
    message: snapshot.committed ? `snapshot committed at ${snapshotCommit.slice(0, 10)}` : `using existing HEAD ${snapshotCommit.slice(0, 10)}`,
    commit_sha: snapshotCommit,
    committed: snapshot.committed,
  });

  progress({
    label,
    phase: "worktree_prepare",
    status: "started",
    message: `preparing epoch worktree at ${options.worktreeDir}`,
    worktree_dir: options.worktreeDir,
  });
  yield* ensureEpochWorktree({
    repoRoot,
    worktreeDir: options.worktreeDir,
    commitSha: snapshotCommit,
    linkPaths: options.linkPaths ?? ["orig"],
    revalidateLease,
  });
  yield* lease;
  progress({
    label,
    phase: "worktree_prepare",
    status: "finished",
    message: "epoch worktree prepared",
    worktree_dir: options.worktreeDir,
  });
  const hasLocalWibo = yield* seedEpochWibo(options.worktreeDir, stateDir, toolPlatform);
  const remoteBuilds = yield* remoteBuildsEnabledEffect;
  const configureCommand = hasLocalWibo
    ? configureCommandWithWrapper(baseCommand, "build/tools/wibo")
    : baseCommand;
  progress({
    label,
    phase: "configure",
    status: remoteBuilds ? "skipped" : configureCommand.trim() ? "started" : "skipped",
    message: remoteBuilds ? "configure runs inside the Daytona report task" : configureCommand.trim() ? `running configure command: ${configureCommand}` : "configure command is empty",
    worktree_dir: options.worktreeDir,
  });
  yield* lease;
  yield* runConfigure(options.worktreeDir, configureCommand);
  if (configureCommand.trim() && !remoteBuilds) {
    progress({
      label,
      phase: "configure",
      status: "finished",
      message: "configure command finished",
      worktree_dir: options.worktreeDir,
    });
  }

  const worktreeBaselinePath = resolve(options.worktreeDir, baselineRelPath);
  yield* lease;
  // Diff only against the report of the commit this epoch started from; a
  // persisted baseline from an older head yields false regressions.
  const baselineDecision = yield* fromPromise(() => prepareEpochBaseline({
    store, stateDir, epochId, gameId: options.gameId, baselinePath: worktreeBaselinePath,
  }));
  if (baselineDecision.status === "unverified") {
    yield* Effect.logError(`[epoch] baseline unverified, regressions not computed this epoch: ${baselineDecision.reason}`);
    progress({
      label, phase: "baseline_verify", status: "warning",
      message: `baseline unverified; resetting baseline so no regressions are computed: ${baselineDecision.reason}`,
      start_head: baselineDecision.startHead, stale_baseline_commit: baselineDecision.staleCommit,
    });
  } else {
    progress({
      label, phase: "baseline_verify", status: "finished",
      message: baselineDecision.status === "seeded"
        ? `baseline reseeded from accepted report for epoch start ${baselineDecision.startHead.slice(0, 10)}`
        : `baseline verified at epoch start ${baselineDecision.startHead.slice(0, 10)}`,
      start_head: baselineDecision.startHead,
      ...(baselineDecision.status === "seeded"
        ? { seeded_from: baselineDecision.seededFrom, save_point_id: baselineDecision.savePointId, stale_baseline_commit: baselineDecision.staleCommit }
        : {}),
    });
  }
  const resetBaseline = baselineDecision.resetBaseline || !existsSync(worktreeBaselinePath);
  progress({
    label,
    phase: "report_build",
    status: "started",
    message: `building objdiff report in epoch worktree${resetBaseline ? " with baseline reset" : ""}`,
    artifact_dir: artifactDir,
    reset_baseline: resetBaseline,
    worktree_dir: options.worktreeDir,
  });
  yield* lease;
  const timeoutMs = yield* reportBuildTimeoutMs;
  const runReport = forceReportRunEffect(options.worktreeDir, {
    configureCommand,
    ...reportPaths,
    logDir: artifactDir,
    resetBaseline,
    timeoutMs,
    toolPlatform,
  });
  let fixerBaseline: BoundaryBuildFixerBaseline | undefined;
  let buildResult = yield* runReportBuildWithFixerEffect({
    enabled: options.boundaryBuildFixerEnabled ?? true,
    runReport,
    runFixer: (failure) => Effect.gen(function* () {
      fixerBaseline = yield* prepareBoundaryBuildFixerEffect(options.worktreeDir);
      const runFixer = options.runBoundaryBuildFixer ?? runCodexBoundaryBuildFixer;
      return yield* fromPromise(() => runFixer({
        worktreeDir: options.worktreeDir,
        failure: buildFixerFailureOutput(failure),
        timeoutMs: BUILD_FIXER_TIMEOUT_MS,
      }));
    }),
    onFixerEvent: (status, fixer) => Effect.gen(function* () {
      const outputLogPath = fixer ? resolve(artifactDir, "boundary-build-fixer.output.log") : undefined;
      if (fixer && outputLogPath) {
        yield* Effect.gen(function* () {
          yield* fromPromise(() => mkdir(artifactDir, { recursive: true }));
          yield* fromPromise(() => writeFile(outputLogPath, fixer.output));
        }).pipe(Effect.catchCause((cause) =>
          Effect.logError(`[epoch] failed to persist boundary build-fixer output at ${outputLogPath}: ${errorText(reason(cause))}`)));
      }
      progress({
        label,
        phase: "report_build_fixer",
        status,
        message: status === "started"
          ? "starting one bounded codex attempt for a mechanical report build break"
          : fixer?.timedOut
            ? "bounded codex build-fixer timed out; retrying report build once"
            : `bounded codex build-fixer exited ${fixer?.exitCode ?? "unknown"}; retrying report build once`,
        outcome: fixer ? (fixer.timedOut ? "timeout" : fixer.exitCode === 0 ? "completed" : "failed") : undefined,
        exit_code: fixer?.exitCode,
        timed_out: fixer?.timedOut,
        output: fixer?.output.slice(-4_000),
        log_paths: outputLogPath ? [outputLogPath] : undefined,
        worktree_dir: options.worktreeDir,
      });
    }),
    onFixerRetrySucceeded: () => Effect.gen(function* () {
      progress({
        label,
        phase: "report_build_fixer",
        status: "started",
        message: "propagating the successful boundary build-fixer diff",
        worktree_dir: options.worktreeDir,
      });
      const propagated = yield* propagateBoundaryBuildFixerEffect({
        store, runId, repoRoot, worktreeDir: options.worktreeDir, artifactDir, label, revalidateLease, progress,
        baseline: fixerBaseline,
      });
      snapshot = { ...snapshot, commitSha: propagated.commitSha, committed: true };
    }),
    onFixerRetryFailed: () => fixerBaseline ? Effect.asVoid(discardBoundaryBuildFixerEffect(options.worktreeDir, revalidateLease, fixerBaseline)) : Effect.void,
  });
  progress({
    label,
    phase: "report_build",
    status: "finished",
    message: buildResult.reusedReport
      ? `report reused; report changes finished with ${buildResult.steps.length} step(s)`
      : `report build finished with ${buildResult.steps.length} step(s)`,
    step_count: buildResult.steps.length,
    artifact_dir: artifactDir,
    build_steps: compactSteps(buildResult).map((step) => ({
      name: step.name,
      exit_code: step.exitCode,
      duration_ms: step.durationMs,
      stdout_path: step.stdoutPath,
      stderr_path: step.stderrPath,
    })),
    failed_step_count: buildResult.steps.filter((step) => step.exitCode !== 0).length,
    report_reused: buildResult.reusedReport === true,
  });

  const worktreeReportPath = resolve(options.worktreeDir, reportRelPath);
  const worktreeChangesPath = resolve(options.worktreeDir, reportChangesRelPath);
  progress({
    label,
    phase: "report_read",
    status: "started",
    message: "reading epoch report and regression summary",
    report_path: worktreeReportPath,
    report_changes_path: worktreeChangesPath,
  });
  // Steering-gated games: a target whose verification was open is judged
  // against its certified baseline, never its uncertified score (an accepted
  // certified repair is no regression; a drop below it still is). Every
  // consumer below (confirmation, readmission, progress view) reads this.
  const judgeRegressions = (report: RegressionReport, changesPath: string) => Effect.gen(function* () {
    const gameId = options.gameId;
    if (!gameId || !steeringGateActive(options.steeringGate ?? "off")) return report;
    // The raw changes carry the sizes that attribute a unit, section or global drop to a repair (unreadable: nothing is attributed).
    const raw = yield* Effect.gen(function* () {
      const text = yield* fromPromise(() => readFile(changesPath, "utf8"));
      return yield* fromSync((): unknown => JSON.parse(text));
    }).pipe(Effect.catchCause(() => Effect.succeed<unknown>(null)));
    return yield* fromPromise(() => judgeRegressionReport(report, {
      store,
      gameId,
      scope: "epoch",
      sinceRev: baselineDecision.startHead,
      // The commit the report measured (after a confirmation revert, the reverted head).
      measuredRev: snapshot.commitSha,
      isAncestor: gitRevAncestry(repoRoot),
    }, raw));
  });
  const readJudgedReport = (title: string) =>
    Effect.flatMap(readRegressionReportEffect(worktreeChangesPath, title, 50), (report) => judgeRegressions(report, worktreeChangesPath));
  let regressionReport = yield* readJudgedReport(`Epoch checkpoint for run ${runId}`);
  let measures = reportMeasures(worktreeReportPath);
  let matchedCodeValue = Number(measures.matched_code_percent);
  let matchedCodePercent = Number.isFinite(matchedCodeValue) ? matchedCodeValue : null;
  progress({
    label,
    phase: "report_read",
    status: "finished",
    message: `report read finished at raw report matched_code ${matchedCodePercent ?? "?"}%`,
    matched_code_percent: matchedCodePercent,
    regressed_functions: regressionReport.brokenMatches.length + regressionReport.fuzzyRegressions.length,
  });
  if (options.linkCompleteUnitsEnabled === true) {
    const freshText = yield* fromPromise(() => Bun.file(worktreeReportPath).text());
    const freshReport = yield* fromSync((): unknown => JSON.parse(freshText));
    const newlyCompleteUnits = completeUnitNames(freshReport).filter((unit) => !previousCompleteUnits.has(unit));
    if (newlyCompleteUnits.length > 0) {
      yield* Effect.logWarning(`[epoch] ${newlyCompleteUnits.length} unit(s) became complete after snapshot and will link at the next boundary: ${newlyCompleteUnits.join(", ")}`);
      progress({
        label, phase: "link_complete_units", status: "warning",
        message: `${newlyCompleteUnits.length} newly complete unit(s) will link at the next boundary`,
        flipped_units: [], newly_complete_units: newlyCompleteUnits,
      });
    }
  }

  let confirmation: ConfirmationPassResult | undefined;
  if (confirmationEnabled && !buildResult.resetBaseline) {
    progress({
      label,
      phase: "confirmation_pass",
      status: "started",
      message: "confirming tentative worker integrations against the epoch global comparison",
      report_changes_path: worktreeChangesPath,
    });
    // The probe and revert deps stay Promise callbacks: runConfirmationPass awaits them.
    // Each runs its Effect with its own runner, outside this Effect.
    const runPass = () =>
      fromPromise(() => runConfirmationPass({
        enabled: true,
        store,
        runId,
        global: {
          clean: isCleanGlobalRegression(regressionReport),
          buildId: snapshot.commitSha ?? `epoch:${label ?? runId}`,
          reportPath: worktreeChangesPath,
          regressionPaths: regressionSourcePaths(regressionReport, worktreeReportPath),
        },
        deps: {
          probeWithout: (candidates) =>
            runPromise(probeWithoutCandidates({
              candidates,
              reportPath: worktreeReportPath,
              reportChangesPath: worktreeChangesPath,
              runId,
              toolPlatform,
              worktreeDir: options.worktreeDir,
              revalidateLease,
              judge: judgeRegressions,
            })),
          revertLive: (candidate) => runPromise(revertConfirmationCandidate(repoRoot, candidate, revalidateLease)),
        },
      }));

    confirmation = yield* runPass();
    if (confirmation.requiresBoundaryRecheck) {
      const blamed = confirmation;
      const revertedHead = yield* gitEffect(repoRoot, ["rev-parse", "HEAD"]);
      if (!revertedHead.ok || !revertedHead.text) return yield* settlementError(`confirmation recheck could not resolve live HEAD: ${revertedHead.text}`);
      snapshot = { ...snapshot, commitSha: revertedHead.text, committed: true };
      yield* ensureEpochWorktree({
        repoRoot,
        worktreeDir: options.worktreeDir,
        commitSha: revertedHead.text,
        linkPaths: options.linkPaths ?? ["orig"],
        revalidateLease,
      });
      yield* lease;
      yield* fromPromise(() => rm(worktreeReportPath, { force: true }));
      yield* lease;
      const recheckBuild = yield* forceReportRunEffect(options.worktreeDir, {
        ...reportPaths,
        logDir: artifactDir,
        resetBaseline: false,
        timeoutMs: yield* reportBuildTimeoutMs,
        toolPlatform,
      });
      buildResult = { ...recheckBuild, steps: [...buildResult.steps, ...recheckBuild.steps] };
      regressionReport = yield* readJudgedReport(`Epoch confirmation recheck for run ${runId}`);
      measures = reportMeasures(worktreeReportPath);
      matchedCodeValue = Number(measures.matched_code_percent);
      matchedCodePercent = Number.isFinite(matchedCodeValue) ? matchedCodeValue : null;
      const rechecked = yield* runPass();
      confirmation = {
        ...rechecked,
        status: rechecked.status === "confirmed" || rechecked.status === "no_tentatives" ? "regressed" : rechecked.status,
        confirmedIds: [...new Set([...blamed.confirmedIds, ...rechecked.confirmedIds])],
        regressedId: blamed.regressedId,
        probes: blamed.probes,
        requiresBoundaryRecheck: false,
        reasons: [...blamed.reasons, ...rechecked.reasons],
      };
    } else if (confirmation.probes.length > 0) {
      // Probes restore source files, but their generated report reflects the
      // last removal. Rebuild the original snapshot before publishing it.
      yield* lease;
      yield* fromPromise(() => rm(worktreeReportPath, { force: true }));
      yield* lease;
      const restoredBuild = yield* forceReportRunEffect(options.worktreeDir, {
        ...reportPaths,
        logDir: artifactDir,
        resetBaseline: false,
        timeoutMs: yield* reportBuildTimeoutMs,
        toolPlatform,
      });
      buildResult = { ...restoredBuild, steps: [...buildResult.steps, ...restoredBuild.steps] };
      regressionReport = yield* readJudgedReport(`Epoch checkpoint restored after confirmation probes for run ${runId}`);
      measures = reportMeasures(worktreeReportPath);
      matchedCodeValue = Number(measures.matched_code_percent);
      matchedCodePercent = Number.isFinite(matchedCodeValue) ? matchedCodeValue : null;
    }
    progress({
      label,
      phase: "confirmation_pass",
      status: confirmation.status === "unattributed" ? "warning" : "finished",
      message: `confirmation pass ${confirmation.status}`,
      confirmation,
    });
  } else if (confirmationEnabled) {
    progress({
      label,
      phase: "confirmation_pass",
      status: "skipped",
      message: "confirmation pass waits for a pre-existing rolling baseline",
    });
  }

  // Raw report measures and changes stay evidence (reportMeasures, the archived
  // report.json and report_changes.json); progress withholds unverified and rollback-held functions.
  const reportMeasuresRaw = measures;
  const progressed = yield* progressView(store, worktreeReportPath, measures, regressionReport, options);
  ({ measures, matchedCodePercent } = progressed);
  const progressReport = progressed.regressionReport;
  yield* fromPromise(() => mkdir(artifactDir, { recursive: true }));
  yield* fromPromise(() => copyFile(worktreeReportPath, resolve(artifactDir, "report.json")));
  yield* fromPromise(() => copyFile(worktreeChangesPath, resolve(artifactDir, "report_changes.json")));
  yield* fromPromise(() => writeFile(resolve(artifactDir, "pr_report.md"), progressReport.markdown));

  // QA scan of this epoch's diff, recorded for observability. Any failure here
  // (including a broken scanner) must never abort the epoch cycle: the L2 ship
  // gate in regression-check is the hard stop, this is the dashboard's view.
  let qaGate: EpochQaGateSummary | null = null;
  const qaScan = options.qaScan;
  if (qaScan) {
    const scan = Effect.gen(function* () {
      progress({
        label,
        phase: "qa_scan",
        status: "started",
        message: "running epoch diff QA scan",
        worktree_dir: options.worktreeDir,
      });
      const game = qaScan.game ?? (options.gameId ? { gameId: options.gameId } : undefined);
      const qaInvocation = yield* runQaScanDiffEffect({
        repoRoot: options.worktreeDir,
        orchestratorRoot: qaScan.orchestratorRoot,
        ...(game ? { game } : {}),
        stateDir,
        worktreeId: "epoch",
        baseRef: options.baseRef ?? "origin/master",
        ...(qaScan.addressNamedStaticDataAllowlist ? { addressNamedStaticDataAllowlist: qaScan.addressNamedStaticDataAllowlist } : {}),
        ...orderingQaScanFiles(game),
      });
      const gate = yield* epochQaGateSummaryEffect({
        store,
        runId,
        worktreeDir: options.worktreeDir,
        settledHead: snapshot.commitSha,
        invocation: qaInvocation,
      });
      yield* fromPromise(() => writeFile(
        resolve(artifactDir, "qa_scan.json"),
        qaInvocation.stdout || `${JSON.stringify({ tool_error: qaInvocation.toolError }, null, 2)}\n`,
      ));
      if (qaInvocation.stderr) yield* fromPromise(() => writeFile(resolve(artifactDir, "qa_scan.txt"), qaInvocation.stderr));
      if (qaInvocation.toolError !== null) yield* Effect.logError(`[epoch] qa scan tool error: ${qaInvocation.toolError}`);
      progress({
        label,
        phase: "qa_scan",
        status: "finished",
        message: `QA scan ${gate.status} (${gate.errors} errors, ${gate.warnings} warnings)`,
        qa_status: gate.status,
        qa_errors: gate.errors,
        qa_warnings: gate.warnings,
        ...(gate.adjudicated ? { qa_adjudicated: gate.adjudicated.length } : {}),
      });
      return gate;
    });
    qaGate = yield* scan.pipe(Effect.catchCause((cause) => Effect.gen(function* () {
      const message = errorText(reason(cause));
      yield* Effect.logError(`[epoch] qa scan failed: ${message}`);
      progress({
        label,
        phase: "qa_scan",
        status: "warning",
        message: `QA scan failed: ${message}`,
      });
      const failed: EpochQaGateSummary = { exitCode: -1, status: "tool_error", errors: 0, warnings: 0, findings: [] };
      return failed;
    })));
  } else {
    progress({
      label,
      phase: "qa_scan",
      status: "skipped",
      message: "epoch diff QA scan is not configured",
    });
  }

  // Publish the fresh report so board scoring, refill, and the dashboard all
  // read this epoch's reality instead of whatever stale report preceded it.
  let reportCopiedToRepo = false;
  const repoReportPath = resolve(repoRoot, reportRelPath);
  const repoChangesPath = resolve(repoRoot, reportChangesRelPath);
  const publish = Effect.gen(function* () {
    progress({
      label,
      phase: "report_publish",
      status: "started",
      message: "publishing epoch report back to the live repo",
      report_path: repoReportPath,
    });
    yield* lease;
    yield* fromPromise(() => copyFile(worktreeReportPath, repoReportPath));
    yield* lease;
    yield* fromPromise(() => copyFile(worktreeChangesPath, repoChangesPath));
    reportCopiedToRepo = true;
    progress({
      label,
      phase: "report_publish",
      status: "finished",
      message: "epoch report published to live repo",
      report_path: repoReportPath,
    });
  });
  yield* publish.pipe(Effect.catchCause((cause) => Effect.gen(function* () {
    const message = errorText(reason(cause));
    yield* Effect.logError(`[epoch] failed to publish report to repo: ${message}`);
    progress({
      label,
      phase: "report_publish",
      status: "warning",
      message: `failed to publish report to repo: ${message}`,
      report_path: repoReportPath,
    });
  })));

  // Advance the baseline so the next epoch diffs epoch-over-epoch. A regression
  // is flagged (and readmitted) exactly once, then tracked through epoch targets.
  yield* lease;
  yield* fromPromise(() => copyFile(worktreeReportPath, worktreeBaselinePath));
  const baselineCommit = snapshot.commitSha;
  if (baselineCommit) yield* fromPromise(() => writeBaselineSource(worktreeBaselinePath, baselineCommit, worktreeReportPath));
  else yield* fromPromise(() => rm(baselineSourcePath(worktreeBaselinePath), { force: true }));

  progress({
    label,
    phase: "regression_repair",
    status: "started",
    message: "planning epoch regression repairs",
  });
  const plan = planRegressionRepair(regressionReport, {
    pauseThreshold: options.regressionPauseThreshold ?? 12,
    requeueLimit: options.regressionRequeueLimit ?? 32,
    sourcePaths: sourcePathByUnit(worktreeReportPath),
  });
  const deferredFindings = boundaryDeferredFindings(plan, qaGate);
  const deferBoundaryFindings = options.deferBoundaryFindings;
  if (deferredFindings.length > 0 && deferBoundaryFindings) yield* fromPromise(() => deferBoundaryFindings(deferredFindings));
  const requeued = 0;
  const repair: EpochRepairResult = {
    paused: plan.paused,
    planned: plan.repairCandidates.length,
    reasons: plan.reasons,
    requeued,
  };
  progress({
    label,
    phase: "regression_repair",
    status: "finished",
    message: baselineDecision.status === "unverified"
      ? `regression repair skipped: ${baselineDecision.reason}`
      : plan.paused
      ? `repair planning paused on ${plan.summary.regressedFunctions} regressed function(s)`
      : `boundary findings deferred: ${plan.repairCandidates.length} regression target(s), no boundary repair admission`,
    paused: plan.paused,
    planned: plan.repairCandidates.length,
    requeued,
    regressions: plan.summary,
  });

  const integrationCommit = snapshot.commitSha;
  if (!integrationCommit) return yield* settlementError("epoch integration commit is missing before save-point evidence");
  const matchedDataValue = Number(measures.matched_data_percent);
  const matchedDataPercent = Number.isFinite(matchedDataValue) ? matchedDataValue : null;
  const sectionMeasures = yield* fromSync(() => sectionMeasuresFromReport(worktreeReportPath));
  const settledMeasures = measures;
  const settledMatchedCode = matchedCodePercent;
  const recordSavePoint = Effect.gen(function* () {
    progress({
      label,
      phase: "save_point",
      status: "started",
      message: "recording epoch save point and dashboard artifacts",
      artifact_dir: artifactDir,
    });
    const branch = yield* gitEffect(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const campaign = yield* fromSync(() => ensureCampaign(store, {
      gameId: options.gameId ?? null,
      branch: branch.ok ? branch.text : null,
      baseRef: options.baseRef ?? "origin/master",
    }));
    const savePoint: SavePointRecord = yield* fromSync(() => addSavePoint(store, {
      ...(options.epochId ? { id: `epoch-save-point-${options.epochId}` } : {}),
      campaignId: campaign.id,
      runId,
      triggerKind: "epoch_finish",
      label,
      commitSha: integrationCommit,
      branch: branch.ok ? branch.text : null,
      baseRef: options.baseRef ?? null,
      committed: snapshot.committed,
      worktreeDirty: lockedPaths.length > 0,
      matchedCodePercent: settledMatchedCode,
      reportPath: resolve(artifactDir, "report.json"),
      reportChangesPath: resolve(artifactDir, "report_changes.json"),
      artifactDir,
      payload: {
        commit_reason: snapshot.committed ? null : snapshot.warning ? "commit_failed" : "nothing_to_commit",
        epoch: true,
        matched_data_percent: matchedDataPercent,
        measures: settledMeasures,
        report_measures: reportMeasuresRaw,
        section_measures: sectionMeasures,
        qa_gate: qaGate,
        regressions: plan.summary,
        repair,
        locked_paths_excluded: lockedPaths,
        summary_delta: progressReport.summary,
      },
    }));
    const readiness = yield* fromSync(() => readinessBoardFields(store, runId));
    yield* recordDashboardArtifactEffect(store, {
      runId,
      gameId: options.gameId ?? null,
      artifactType: "board_snapshot",
      artifactKey: "current",
      sourcePath: resolve(artifactDir, "report.json"),
      sourceLabel: "epoch_report",
      payload: {
        generatedAt: savePoint.createdAt,
        measures: settledMeasures,
        candidates: [],
        reportPath: resolve(artifactDir, "report.json"),
        source: "epoch",
        savePointId: savePoint.id,
        savePointSha: savePoint.commitSha,
        // Ordering-active games: the readiness admission used (blocked/deferred, or shadow would-*).
        ...readiness,
      },
      createdAt: savePoint.createdAt,
    });
    const trustedReport = yield* fromSync(() => trustedReportFromRegressionReport(
      progressReport,
      resolve(artifactDir, "report_changes.json"),
      "build/GALE01/report_changes.json",
      savePoint.createdAt,
      0,
    ));
    yield* recordDashboardArtifactEffect(store, {
      runId,
      gameId: options.gameId ?? null,
      artifactType: "trusted_report",
      artifactKey: "current",
      sourcePath: resolve(artifactDir, "report_changes.json"),
      sourceLabel: "build/GALE01/report_changes.json",
      payload: trustedReport as unknown as Record<string, unknown>,
      createdAt: savePoint.createdAt,
    });
    const recordedEvidence: DeferredSavePointEvidence = {
      status: "recorded",
      savePointId: savePoint.id,
      commitSha: integrationCommit,
      triggerKind: "epoch_finish",
      headlineScore: settledMatchedCode,
      artifactPaths: [
        resolve(artifactDir, "report.json"),
        resolve(artifactDir, "report_changes.json"),
      ],
      payload: {
        committed: snapshot.committed,
        commit_reason: snapshot.committed ? null : snapshot.warning ? "commit_failed" : "nothing_to_commit",
        epoch_id: options.epochId ?? null,
        matched_data_percent: matchedDataPercent,
        run_id: runId,
      },
    };
    const recordedResult: BoundarySavePointResult = { ok: true, savePointId: savePoint.id, blockerRaised: false };
    progress({
      label,
      phase: "save_point",
      status: "finished",
      message: `epoch save point recorded${savePoint.id ? `: ${savePoint.id}` : ""}`,
      save_point_id: savePoint.id,
      artifact_dir: artifactDir,
    });
    return { savePointEvidence: recordedEvidence, savePointResult: recordedResult };
  });
  const { savePointEvidence, savePointResult } = yield* recordSavePoint.pipe(Effect.catchCause((cause) => Effect.gen(function* () {
    const message = errorText(reason(cause));
    yield* Effect.logError(`[epoch] failed to record save point: ${message}`);
    const failedEvidence: DeferredSavePointEvidence = {
      status: "failed",
      triggerKind: "epoch_finish",
      sourceKind: "epoch",
      sourceId: options.epochId ?? label ?? runId,
      message,
    };
    // Persistence occurs after the head-advancing epoch transition. The
    // scheduler/manual caller records this failure to SQLite or the spool.
    const failedResult: BoundarySavePointResult = { ok: false, savePointId: null, blockerRaised: true };
    progress({
      label,
      phase: "save_point",
      status: "warning",
      message: `failed to record save point: ${message}`,
      artifact_dir: artifactDir,
    });
    return { savePointEvidence: failedEvidence, savePointResult: failedResult };
  })));

  const result: EpochSettlementResult = {
    artifactDir,
    buildSteps: compactSteps(buildResult),
    commitSha: snapshot.commitSha,
    committed: snapshot.committed,
    ...(confirmation ? { confirmation } : {}),
    durationMs: Date.now() - startedAt,
    label,
    lockedPathsExcluded: lockedPaths,
    matchedCodePercent,
    matchedDataPercent,
    measures,
    reportMeasures: reportMeasuresRaw,
    sectionMeasures,
    qaGate,
    regressions: plan.summary,
    repair,
    reportCopiedToRepo,
    savePoint: savePointResult,
    savePointEvidence,
    savePointId: savePointResult.savePointId,
    scoreDelta: progressReport.summary.matchedCodePercentDelta,
    worktreeDir: options.worktreeDir,
  };
  yield* fromPromise(() => writeFile(resolve(artifactDir, "summary.json"), `${JSON.stringify(result, null, 2)}\n`));
  return result;
  });
