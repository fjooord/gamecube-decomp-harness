import { executeBuildTaskEffect, remoteBuildsEnabledEffect } from "@server/core/validation/build/execution.js";
import {
  clangFormatVersionMismatch,
  formatViolationReasons,
  formattableSourcePaths,
  type ClangFormatCheckResult,
  type GameFormattingConfig,
} from "@server/core/validation/format/clang-format.js";
import { getHarnessStateEffect } from "@server/core/harness-state/state.js";
import {
  symbolCheckSourcePaths,
  symbolValidationReasons,
  type GameSymbolCheckConfig,
  type SymbolCheckResult,
} from "@server/core/validation/symbols/symbol-check.js";
import { gameBuildLayout } from "@server/core/game-registry/build-layout.js";
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { immediateTransactionEffect, type StateStore } from "@server/core/orchestrator-state";
import {
  cancelDispatchRequestEffect,
  getDispatchStateEffect,
  releaseDispatchDetailedEffect,
  requireLeaseEffect,
} from "@server/core/harness-state/lease.js";
import type { JsonObject } from "@server/core/harness-state/events.js";
import type { EventActor } from "@server/core/harness-state/events.js";
import type { Blocker } from "@server/core/harness-state/types.js";
import { readPrRecordsArtifact } from "@server/core/harness-runtime/phases/pr/pr-records.js";
import { fetchUpstreamAndFindMergedPrsEffect, parseBaseRef } from "@server/core/harness-runtime/phases/sync/upstream.js";
import { linkGameAssets } from "@server/core/harness-runtime/phases/sync/assets.js";
import { readRegressionReportEffect } from "@server/core/validation/objdiff/report.js";
import { forceReportRun, reportRunOptionsForGame } from "@server/core/validation/report/index.js";
import { fetchUpstreamMasterReport } from "@server/core/harness-runtime/phases/running/epochs/breakage-gate.js";
import type { SyncMergePolicy } from "@server/core/game-registry/runtime-options.js";
import type { PolicyMergeReports } from "@server/core/harness-runtime/phases/running/epochs/policy-merge.js";
import { syncCertificationReader } from "@server/core/harness-runtime/phases/running/epochs/sync-certification.js";
import type { GameSyncMergePolicy } from "@server/core/game-registry/resolver.js";
import { steeringGateActive } from "@server/core/tools/steering-gate.js";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import {
  continueSyncMergeAfterOperatorEffect,
  captureRecursiveWorktreeStateEffect,
  createDetachedSyncWorktreeEffect,
  defaultSyncGitRunner,
  discardSyncStagingEffect,
  abortAndRemoveSyncWorktreeEffect,
  inspectSyncWorktreeEffect,
  initializeSyncWorktreeSubmodulesEffect,
  mergeSyncWorktreeEffect,
  recursiveSubmodulePointers,
  recursiveWorktreeStatesEqual,
  syncPrStagingWorktreePathEffect,
  syncStagingPathsEffect,
  type SyncGitRunner,
  type SyncGitResult,
  type RecursiveWorktreeState,
  type SyncMergeResult,
  type SyncWorktreeInspection,
} from "./git.js";
import {
  getSyncBlockedOriginStatusEffect,
  getSyncStateEffect,
  staleSyncRevision,
  transitionSyncEffect,
} from "./state.js";
import type {
  SyncPrReconciliation,
  SyncStagingProgress,
  SyncState,
  SyncStatus,
} from "./types.js";
import { fromPromise, fromSync, reason, runPromise, runSync } from "@server/core/shared/run";
import { Cause, Data, Effect, Exit, Result, Schema } from "effect"

/** A sync engine step was refused (wrong status, lease, staging state) or failed (git, validation). */
export class SyncEngineError extends Data.TaggedError("SyncEngineError")<{ readonly message: string; readonly cause?: unknown }> {}

const syncEngineError = (message: string, options?: { cause: unknown }) =>
  new SyncEngineError(options ? { message, cause: options.cause } : { message });

const log = (stream: "stdout" | "stderr", message: string) => Effect.sync(() => uiLog(stream, message));

// SyncGameContext stays a TypeScript type: it uses the imported type GameSyncMergePolicy.
interface SyncGameContext {
  baseRef?: string | undefined;
  steeringGate?: string | null | undefined;
  /** `matching.syncMergePolicy`: `certified` resolves conflicting functions by gate certification while the gate is active. */
  syncMergePolicy?: GameSyncMergePolicy | undefined;
  reportPath?: string | undefined;
  reportChangesPath?: string | undefined;
  qaTarget?: string | undefined;
  /** Upstream clang-format policy; unset skips the staged format check. */
  formatting?: GameFormattingConfig | null | undefined;
  /** Upstream map-symbol validator; unset skips the staged symbol check. */
  symbolCheck?: GameSymbolCheckConfig | null | undefined;
}

const LooseJsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type LooseJsonObject = typeof LooseJsonObject.Type

export interface SyncEngineContext {
  store: StateStore;
  stateDir: string;
  repoRoot: string;
  harnessWorktreePath: string;
  game?: SyncGameContext | null;
  leaseId: string;
  runGit?: SyncGitRunner | undefined;
  mergePolicy?: SyncMergePolicy;
  policyInputs?: PolicyMergeReports;
  forceReportRun?: typeof forceReportRun;
  /** Dry-run clang-format over staged files in a game sandbox; defaults to the Daytona format-check task. */
  runFormatCheck?: (worktreePath: string, files: string[]) => Promise<ClangFormatCheckResult>;
  /** Map-symbol validation of staged files against the merged upstream in a game sandbox; defaults to the Daytona symbol-check task. */
  runSymbolCheck?: (worktreePath: string, files: string[], baselineRevision: string) => Promise<SymbolCheckResult>;
  now?: () => string;
  /** One actor owns every event emitted by the current action. */
  actor?: EventActor | undefined;
}

const mergeStagedWorktree = (input: {
  context: SyncEngineContext;
  sync: SyncState;
  worktreePath: string;
  newBase: string;
}) => Effect.gen(function* () {
  const mergePolicy = input.sync.staging?.merge_policy ?? input.context.mergePolicy ?? "score";
  const steeringGate = input.context.game?.steeringGate ?? null;
  const conflictRule = mergePolicy === "score" && input.context.game?.syncMergePolicy === "certified"
    && steeringGateActive(steeringGate as Parameters<typeof steeringGateActive>[0]) ? "certified" as const : "score" as const;
  const result = yield* mergeSyncWorktreeEffect({
    worktreePath: input.worktreePath,
    newBase: input.newBase,
    mergePolicy,
    policyInputs: mergePolicy === "score"
      ? yield* loadSyncPolicyInputs(input.context, input.newBase)
      : undefined,
    conflictRule,
    // Read before the merge, while the staging worktree's HEAD is ours.
    certification: conflictRule === "certified"
      ? yield* fromPromise(() => syncCertificationReader(input.context.store, { gameId: input.sync.game_id, steeringGate }, input.worktreePath))
      : undefined,
    runGit: runner(input.context),
    revalidateLease: leaseGuard(input.context, input.sync),
  });
  for (const entry of result.policyMergeFiles) {
    yield* log("stdout", `sync ${input.sync.sync_id} policy merge ${entry.message}`);
  }
  return result;
});

// SyncValidationResult stays a TypeScript type: it uses the imported type JsonObject.
export interface SyncValidationResult {
  result: "passed" | "failed";
  whatRan: JsonObject[];
  details?: JsonObject;
  /** Operator-facing reasons for a failed result; the blocker message quotes them. */
  reasons?: string[];
}

export interface ValidateSyncInput {
  syncId: string;
  expectedRevision: number;
  commandId: string;
  validate?: ((
    worktreePath: string,
    context: SyncEngineContext,
    staging: SyncStagingProgress,
  ) => Promise<SyncValidationResult>) | undefined;
}

const OpenPrSeries = Schema.Struct({
  branch: Schema.mutableKey(Schema.String),
  seriesId: Schema.mutableKey(Schema.String),
  baseSha: Schema.mutableKey(Schema.String),
  prNumber: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
type OpenPrSeries = typeof OpenPrSeries.Type

const OPEN_PR_STATUSES = new Set([
  "planned",
  "planned_mock",
  "branch_pushed",
  "draft",
  "open",
  "changes_requested",
  "blocked",
]);

function asObject(value: unknown): LooseJsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as LooseJsonObject : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function runner(context: SyncEngineContext): SyncGitRunner {
  return context.runGit ?? defaultSyncGitRunner;
}

const runGitIn = (context: SyncEngineContext, cwd: string, args: string[], options?: { check?: boolean; failureHint?: string }) =>
  fromPromise((): Promise<SyncGitResult> => runner(context)(cwd, args, options));

function now(context: SyncEngineContext): string {
  return context.now?.() ?? new Date().toISOString();
}

function reportVersion(reportPath: string): string {
  const parts = reportPath.replaceAll("\\", "/").split("/").filter(Boolean);
  const reportIndex = parts.lastIndexOf("report.json");
  return reportIndex > 0 ? parts[reportIndex - 1] ?? "GALE01" : parts[1] || "GALE01";
}

const loadSyncPolicyInputs = (
  context: SyncEngineContext,
  upstreamRevision: string,
) => Effect.gen(function* () {
  if (context.policyInputs) return context.policyInputs;
  const configuredPath = context.game?.reportPath ?? "build/GALE01/report.json";
  const oursPath = isAbsolute(configuredPath)
    ? configuredPath
    : resolve(context.harnessWorktreePath, configuredPath);
  const readJson = (path: string) => fromSync((): unknown => JSON.parse(readFileSync(path, "utf8")));
  const unavailable = (cause: Cause.Cause<unknown>) => {
    const error = reason(cause);
    return error instanceof Error ? error.message : String(error);
  };
  const ours = yield* Effect.result(readJson(oursPath));
  if (Result.isFailure(ours)) {
    const fallback: PolicyMergeReports = {
      ours: {},
      upstream: {},
      scoreMode: "upstream-diff-fallback",
      upstreamReportFallbackReason: `harness report unavailable at ${oursPath}: ${unavailable(Cause.fail(ours.failure))}`,
    };
    return fallback;
  }
  const fetched = yield* fromPromise(() => fetchUpstreamMasterReport({
    repoRoot: context.repoRoot,
    stateDir: context.stateDir,
    anchorSha: upstreamRevision,
    version: reportVersion(configuredPath),
  }));
  if ("reason" in fetched) {
    const fallback: PolicyMergeReports = {
      ours: ours.success,
      upstream: {},
      scoreMode: "upstream-diff-fallback",
      upstreamReportFallbackReason: fetched.reason,
    };
    return fallback;
  }
  const upstream = yield* Effect.result(readJson(fetched.path));
  const inputs: PolicyMergeReports = Result.isSuccess(upstream)
    ? {
        ours: ours.success,
        upstream: upstream.success,
        scoreMode: "reports",
        upstreamReportFallbackReason: null,
      }
    : {
        ours: ours.success,
        upstream: {},
        scoreMode: "upstream-diff-fallback",
        upstreamReportFallbackReason: `upstream report unavailable at ${fetched.path}: ${unavailable(Cause.fail(upstream.failure))}`,
      };
  return inputs;
});

const currentSync = (context: SyncEngineContext, syncId: string, expectedRevision?: number) => Effect.gen(function* () {
  const sync = yield* getSyncStateEffect(context.store, syncId);
  if (!sync) return yield* syncEngineError(`Sync not found: ${syncId}`);
  if (expectedRevision !== undefined && sync.revision !== expectedRevision) {
    return yield* staleSyncRevision(syncId, expectedRevision, sync.revision);
  }
  return sync;
});

const revalidateSyncLease = (context: SyncEngineContext, sync: SyncState) => Effect.gen(function* () {
  const harness = yield* getHarnessStateEffect(context.store.db, sync.game_id);
  if (!harness || resolve(harness.source.worktree) !== resolve(context.harnessWorktreePath)) {
    return yield* syncEngineError(`Sync ${sync.sync_id} does not target the canonical harness worktree`);
  }
  const lease = yield* requireLeaseEffect(context.store, context.leaseId, sync.game_id);
  if (lease.kind !== "sync" || lease.workflow_id !== sync.sync_id) {
    return yield* syncEngineError(
      `Dispatch lease ${lease.lease_id} belongs to ${lease.kind}:${lease.workflow_id}, not sync:${sync.sync_id}`,
    );
  }
  if (lease.status === "acquiring" || lease.status === "releasing") {
    return yield* syncEngineError(`Sync lease ${lease.lease_id} cannot mutate staging while ${lease.status}`);
  }
  return lease;
});

/**
 * The lease check as the sync callback the git steps take (`revalidateLease: () => void`):
 * it runs the Effect check to completion and throws its failure, as the git steps expect.
 */
function leaseGuard(context: SyncEngineContext, sync: SyncState) {
  return () => runSync(revalidateSyncLease(context, sync));
}

const harnessHead = (context: SyncEngineContext, sync: SyncState) => Effect.gen(function* () {
  const head = (yield* getHarnessStateEffect(context.store.db, sync.game_id))?.source.head;
  if (!head) return yield* syncEngineError(`Harness ${sync.game_id} has no canonical head`);
  return head;
});

const gitText = (
  context: SyncEngineContext,
  cwd: string,
  args: string[],
  failureHint: string,
) => Effect.gen(function* () {
  const result = yield* runGitIn(context, cwd, args, { failureHint });
  if (result.exitCode !== 0) {
    return yield* syncEngineError(`${failureHint}: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
});

const gitSucceeds = (context: SyncEngineContext, cwd: string, args: string[]) => Effect.gen(function* () {
  return (yield* runGitIn(context, cwd, args, { check: false })).exitCode === 0;
});

const harnessSnapshot = (context: SyncEngineContext) => Effect.gen(function* () {
  return yield* captureRecursiveWorktreeStateEffect({ worktreePath: context.harnessWorktreePath, runGit: runner(context) });
});

const assertHarnessUnchanged = (before: RecursiveWorktreeState, after: RecursiveWorktreeState) => Effect.gen(function* () {
  if (!recursiveWorktreeStatesEqual(before, after)) {
    return yield* syncEngineError("Harness worktree changed while operating on sync staging");
  }
});

const settleCancelledSyncAuthority = (
  context: SyncEngineContext,
  sync: SyncState,
  commandId: string,
) => Effect.gen(function* () {
  const lease = (yield* getDispatchStateEffect(context.store, sync.game_id))?.active_workflow;
  if (lease?.kind === "sync" && lease.workflow_id === sync.sync_id) {
    yield* releaseDispatchDetailedEffect(context.store, {
      actor: "operator",
      commandId,
      correlationId: sync.sync_id,
      leaseId: lease.lease_id,
      gameId: sync.game_id,
      now: now(context),
    });
    return;
  }
  yield* cancelDispatchRequestEffect(context.store, {
    actor: "operator",
    commandId,
    correlationId: sync.sync_id,
    kind: "sync",
    gameId: sync.game_id,
    reason: "operator cancelled sync before publication",
    workflowId: sync.sync_id,
    now: now(context),
  });
});

function conflictBlocker(sync: SyncState, conflicts: string[], notes: string[] = []): Blocker {
  return {
    code: "conflict_needs_operator",
    message: `Resolve staged sync conflicts: ${conflicts.join(", ")}${notes.length > 0 ? `. Certification (certified rule): ${notes.join(" | ")}` : ""}`,
    source_kind: "sync",
    source_id: sync.sync_id,
    recoverable: true,
  };
}

function recoveryBlocker(sync: SyncState, reason: string): Blocker {
  return {
    code: "recovery_required",
    message: reason,
    source_kind: "sync",
    source_id: sync.sync_id,
    recoverable: true,
  };
}

function validationBlocker(sync: SyncState, reason: string): Blocker {
  return {
    code: "validation_failed",
    message: reason,
    source_kind: "sync",
    source_id: sync.sync_id,
    recoverable: true,
  };
}

function staleUpstreamBlocker(sync: SyncState, observed: string): Blocker {
  return {
    code: "upstream_moved_after_validation",
    message: `Validated ${sync.intake.upstream_to}, but upstream is now ${observed}`,
    source_kind: "sync",
    source_id: sync.sync_id,
    recoverable: true,
  };
}

const ensureStatus = (sync: SyncState, allowed: SyncStatus[], operation: string) => Effect.gen(function* () {
  if (!allowed.includes(sync.status)) {
    return yield* syncEngineError(`${operation} requires sync status ${allowed.join(" or ")}; ${sync.sync_id} is ${sync.status}`);
  }
});

const ensureHarnessStaging = (
  context: SyncEngineContext,
  sync: SyncState,
  commandId: string,
) => Effect.gen(function* () {
  const head = yield* harnessHead(context, sync);
  const snapshot = yield* harnessSnapshot(context);
  if (snapshot.root_head !== head) {
    return yield* syncEngineError(`Harness worktree HEAD ${snapshot.root_head} does not match canonical head ${head}`);
  }
  if (sync.staging) {
    if (sync.staging.harness_head_sha && sync.staging.harness_head_sha !== head) {
      return yield* syncEngineError(`Harness head moved after sync staging was created (${sync.staging.harness_head_sha} -> ${head})`);
    }
    const workspacePath = sync.staging.workspace_path;
    if (workspacePath && existsSync(workspacePath)) {
      const linked = yield* fromSync(() => linkGameAssets(context.repoRoot, workspacePath));
      yield* log("stdout", `sync ${sync.sync_id}: linked ${linked} game asset files into staging worktree`);
    }
    return sync;
  }
  const paths = yield* syncStagingPathsEffect(context.stateDir, sync.sync_id);
  const existing = yield* inspectSyncWorktreeEffect({ worktreePath: paths.harnessWorktree, runGit: runner(context) });
  if (existing.exists) {
    if (existing.head !== head || existing.status.trim() || existing.mergeInProgress) {
      return yield* syncEngineError(`Unrecorded sync staging workspace is not a pristine snapshot of ${head}`);
    }
    const linked = yield* fromSync(() => linkGameAssets(context.repoRoot, paths.harnessWorktree));
    yield* log("stdout", `sync ${sync.sync_id}: linked ${linked} game asset files into staging worktree`);
  } else {
    yield* createDetachedSyncWorktreeEffect({
      repoRoot: context.repoRoot,
      worktreePath: paths.harnessWorktree,
      head,
      runGit: runner(context),
      revalidateLease: leaseGuard(context, sync),
    });
    const linked = yield* fromSync(() => linkGameAssets(context.repoRoot, paths.harnessWorktree));
    yield* log("stdout", `sync ${sync.sync_id}: linked ${linked} game asset files into staging worktree`);
  }
  const staging: SyncStagingProgress = {
    workspace_id: sync.sync_id,
    workspace_path: paths.harnessWorktree,
    harness_head_sha: head,
    staging_head_sha: head,
    commits_behind: 0,
    minor_conflicts_resolved: 0,
    conflicts_awaiting_operator: 0,
    last_durable_stage: "workspace_created",
    merge_in_progress: false,
    merge_policy: context.mergePolicy ?? "score",
    conflicting_paths: [],
    pr_workspaces: [],
  };
  return yield* transitionSyncEffect(context.store, sync.sync_id, {
    actor: context.actor ?? "runner",
    commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "reconciling", staging },
    payload: { workspace_id: staging.workspace_id, harness_head_sha: head },
  });
});

const discoverUpstream = (context: SyncEngineContext, sync: SyncState) => Effect.gen(function* () {
  const guard = leaseGuard(context, sync);
  return yield* fetchUpstreamAndFindMergedPrsEffect(
    {
      runGit: runner(context),
    },
    { game: context.game ?? null, repoRoot: context.repoRoot },
    guard,
    { upstreamFrom: sync.intake.upstream_from },
  );
});

function openPrSeriesFromRecords(payload: LooseJsonObject): OpenPrSeries[] {
  const byBranch = new Map<string, OpenPrSeries>();
  for (const raw of asArray(payload.records)) {
    const record = asObject(raw);
    const branch = stringValue(record.branch);
    const status = stringValue(record.status, stringValue(asObject(record.github).status, "planned"));
    if (!branch || !OPEN_PR_STATUSES.has(status)) continue;
    byBranch.set(branch, {
      branch,
      seriesId: stringValue(record.sliceId, branch),
      baseSha: stringValue(record.baseSha),
      prNumber: numberValue(record.prNumber ?? asObject(record.github).prNumber),
    });
  }
  return [...byBranch.values()].sort((left, right) => left.branch.localeCompare(right.branch));
}

const sourceHeadForSeries = (
  context: SyncEngineContext,
  sync: SyncState,
  series: OpenPrSeries,
) => Effect.gen(function* () {
  const local = yield* runGitIn(context, context.repoRoot, ["rev-parse", "--verify", series.branch], { check: false });
  if (local.exitCode === 0 && local.stdout.trim()) return local.stdout.trim();
  if (series.prNumber === null) return yield* syncEngineError(`Open PR series branch is unavailable locally: ${series.branch}`);
  const { remote } = parseBaseRef(context.game?.baseRef ?? "origin/master");
  yield* revalidateSyncLease(context, sync);
  const fetch = yield* runGitIn(context, 
    context.repoRoot,
    ["fetch", remote, `refs/pull/${series.prNumber}/head`],
    { check: false },
  );
  if (fetch.exitCode !== 0) {
    return yield* syncEngineError(`Unable to fetch PR #${series.prNumber} for ${series.branch}: ${fetch.stderr || fetch.stdout}`);
  }
  return yield* gitText(context, context.repoRoot, ["rev-parse", "--verify", "FETCH_HEAD"], `Unable to resolve PR #${series.prNumber}`);
});

const reconcilePrSeries = (
  context: SyncEngineContext,
  sync: SyncState,
) => Effect.gen(function* () {
  const staging = sync.staging!;
  const records = openPrSeriesFromRecords(yield* fromSync(() => readPrRecordsArtifact(context.stateDir)));
  const results: SyncPrReconciliation[] = [];
  const prWorkspaces: NonNullable<SyncStagingProgress["pr_workspaces"]> = [];
  const conflicts: string[] = [];
  let minorConflictsResolved = 0;
  for (const series of records) {
    // A planned slice with no local branch and no PR has nothing durable to
    // migrate — the plan record predates any pushed work. Skip it rather than
    // failing the whole sync; the next PR phase re-derives plans anyway.
    if (series.prNumber === null) {
      const planned = yield* runGitIn(context, context.repoRoot, ["rev-parse", "--verify", series.branch], { check: false });
      if (planned.exitCode !== 0 || !planned.stdout.trim()) {
        yield* log("stderr", `sync reconcile: skipping planned PR series with no branch or PR: ${series.branch}`);
        continue;
      }
    }
    const sourceHead = yield* sourceHeadForSeries(context, sync, series);
    const worktreePath = yield* syncPrStagingWorktreePathEffect(context.stateDir, sync.sync_id, series.branch);
    const existing = yield* inspectSyncWorktreeEffect({ worktreePath, runGit: runner(context) });
    let merged: SyncMergeResult;
    if (!existing.exists) {
      yield* createDetachedSyncWorktreeEffect({
        repoRoot: context.repoRoot,
        worktreePath,
        head: sourceHead,
        runGit: runner(context),
        revalidateLease: leaseGuard(context, sync),
      });
      merged = yield* mergeStagedWorktree({
        context,
        sync,
        worktreePath,
        newBase: sync.intake.upstream_to,
      });
    } else if (existing.mergeInProgress && existing.head) {
      merged = {
        status: "needs_operator",
        head: existing.head,
        minorConflictsResolved: 0,
        autoResolvedPaths: [],
        conflictingPaths: existing.conflictingPaths,
        policyMergeFiles: [],
      };
    } else if (
      existing.head &&
      !existing.status.trim() &&
      (yield* gitSucceeds(context, worktreePath, ["merge-base", "--is-ancestor", sync.intake.upstream_to, "HEAD"]))
    ) {
      merged = {
        status: "clean",
        head: existing.head,
        minorConflictsResolved: 0,
        autoResolvedPaths: [],
        conflictingPaths: [],
        policyMergeFiles: [],
      };
    } else if (existing.head === sourceHead && !existing.status.trim()) {
      merged = yield* mergeStagedWorktree({
        context,
        sync,
        worktreePath,
        newBase: sync.intake.upstream_to,
      });
    } else {
      return yield* syncEngineError(`Existing PR staging workspace cannot be recovered safely for ${series.branch}`);
    }
    minorConflictsResolved += merged.minorConflictsResolved;
    results.push({ series_id: series.seriesId, branch: series.branch, result: merged.status, pushed: false });
    const identities = merged.conflictingPaths.map((path) => `${series.branch}:${path}`);
    conflicts.push(...identities);
    prWorkspaces.push({
      series_id: series.seriesId,
      branch: series.branch,
      workspace_path: worktreePath,
      source_head: sourceHead,
      staging_head: merged.head,
      auto_resolved_paths: merged.autoResolvedPaths,
      conflicting_paths: merged.conflictingPaths,
    });
  }
  const reconciled: { staging: SyncStagingProgress; results: SyncPrReconciliation[]; conflicts: string[] } = {
    results,
    conflicts,
    staging: {
      ...staging,
      minor_conflicts_resolved: staging.minor_conflicts_resolved + minorConflictsResolved,
      last_durable_stage: conflicts.length > 0 ? staging.last_durable_stage : "pr_series_reconciled",
      conflicts_awaiting_operator: conflicts.length,
      conflicting_paths: conflicts,
      pr_workspaces: prWorkspaces,
    },
  };
  return reconciled;
});

const blockForConflicts = (
  context: SyncEngineContext,
  sync: SyncState,
  staging: SyncStagingProgress,
  conflicts: string[],
  commandId: string,
  prReconciliation = sync.pr_reconciliation,
  notes: string[] = [],
) => Effect.gen(function* () {
  return yield* transitionSyncEffect(context.store, sync.sync_id, {
    actor: context.actor ?? "runner",
    commandId,
    correlationId: sync.sync_id,
    eventType: "sync.reconciliation_blocked",
    expectedRevision: sync.revision,
    patch: {
      status: "blocked",
      blockers: [conflictBlocker(sync, conflicts, notes)],
      staging: { ...staging, conflicts_awaiting_operator: conflicts.length, conflicting_paths: conflicts },
      prReconciliation,
    },
    payload: { conflict_identities: conflicts, conflicts_awaiting_operator: conflicts.length },
  });
});

function resolvedConflictPaths(staging: SyncStagingProgress): string[] {
  const paths = new Set(staging.auto_resolved_paths ?? []);
  for (const workspace of staging.pr_workspaces ?? []) {
    for (const path of workspace.auto_resolved_paths ?? []) paths.add(`${workspace.branch}:${path}`);
  }
  return [...paths].sort();
}

export const createSyncStagingWorkspaceEffect = (input: {
  context: SyncEngineContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
}) => Effect.gen(function* () {
  const sync = yield* currentSync(input.context, input.syncId, input.expectedRevision);
  yield* ensureStatus(sync, ["ingesting", "reconciling"], "createSyncStagingWorkspace");
  yield* revalidateSyncLease(input.context, sync);
  return yield* ensureHarnessStaging(input.context, sync, input.commandId);
});

export const inspectSyncStagingEffect = (input: {
  context: Pick<SyncEngineContext, "stateDir" | "runGit"> & Partial<Pick<SyncEngineContext, "store">>;
  syncId: string;
}) => Effect.gen(function* () {
  const paths = yield* syncStagingPathsEffect(input.context.stateDir, input.syncId);
  const git = input.context.runGit ?? defaultSyncGitRunner;
  const sync = input.context.store ? yield* getSyncStateEffect(input.context.store, input.syncId) : null;
  const harness = yield* inspectSyncWorktreeEffect({ worktreePath: sync?.staging?.workspace_path ?? paths.harnessWorktree, runGit: git });
  const prWorktrees = yield* Effect.all(
    (sync?.staging?.pr_workspaces ?? []).map((workspace) =>
      inspectSyncWorktreeEffect({ worktreePath: workspace.workspace_path, runGit: git }),
    ),
    { concurrency: "unbounded" },
  );
  return { harness, prWorktrees };
});

/** Advances a source-unchanged sync to its confirm-gated publication rest point. */
export const validateKnowledgeOnlySyncEffect = (input: {
  context: SyncEngineContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
}) => Effect.gen(function* () {
  let sync = yield* currentSync(input.context, input.syncId, input.expectedRevision);
  yield* ensureStatus(sync, ["ingesting"], "validateKnowledgeOnlySync");
  if (!sync.intake.knowledge_only) {
    return yield* syncEngineError(`Sync ${sync.sync_id} changes source and must reconcile before validation`);
  }
  yield* revalidateSyncLease(input.context, sync);
  sync = yield* transitionSyncEffect(input.context.store, sync.sync_id, {
    actor: input.context.actor ?? "runner",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "validating", staging: null },
  });
  const evidence: JsonObject = {
    result: "passed",
    knowledge_only: true,
    source_unchanged: true,
    validated_at: now(input.context),
  };
  return yield* transitionSyncEffect(input.context.store, sync.sync_id, {
    actor: input.context.actor ?? "runner",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "validated", blockers: [], staging: null },
    payload: { validation_evidence: evidence },
  });
});

export const reconcileSyncEffect = (input: {
  context: SyncEngineContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
}) => Effect.gen(function* () {
  let sync = yield* currentSync(input.context, input.syncId, input.expectedRevision);
  yield* ensureStatus(sync, ["ingesting", "reconciling"], "reconcileSync");
  yield* revalidateSyncLease(input.context, sync);
  sync = yield* ensureHarnessStaging(input.context, sync, input.commandId);
  const stagingPath = sync.staging?.workspace_path ?? (yield* syncStagingPathsEffect(input.context.stateDir, sync.sync_id)).harnessWorktree;

  const discovery = yield* discoverUpstream(input.context, sync);
  if (!(yield* gitSucceeds(input.context, input.context.repoRoot, ["cat-file", "-e", `${sync.intake.upstream_to}^{commit}`]))) {
    return yield* syncEngineError(`Sync intake upstream target is unavailable after fetch: ${sync.intake.upstream_to}`);
  }
  const commitsBehindText = yield* gitText(
    input.context,
    input.context.repoRoot,
    ["rev-list", "--count", `${sync.intake.upstream_from}..${sync.intake.upstream_to}`],
    "Unable to count upstream commits for sync",
  );
  const countedCommits = Number.parseInt(commitsBehindText, 10);
  let staging: SyncStagingProgress = {
    ...sync.staging!,
    commits_behind: Number.isFinite(countedCommits) ? countedCommits : 0,
    observed_upstream: discovery.afterRef,
  };
  sync = yield* transitionSyncEffect(input.context.store, sync.sync_id, {
    actor: input.context.actor ?? "runner",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { staging },
    payload: {
      upstream_from: sync.intake.upstream_from,
      upstream_to: sync.intake.upstream_to,
      observed_upstream: discovery.afterRef,
      merged_pr_ids: discovery.mergedPrs.map(String),
    },
  });

  if (staging.last_durable_stage === "workspace_created") {
    let harnessMerge: SyncMergeResult;
    const inspection = yield* inspectSyncWorktreeEffect({ worktreePath: stagingPath, runGit: runner(input.context) });
    const alreadyMerged = !inspection.mergeInProgress && inspection.head !== null &&
      (yield* gitSucceeds(input.context, stagingPath, ["merge-base", "--is-ancestor", sync.intake.upstream_to, "HEAD"]));
    if (alreadyMerged) {
      harnessMerge = {
        status: "clean",
        head: inspection.head!,
        minorConflictsResolved: 0,
        autoResolvedPaths: [],
        conflictingPaths: [],
        policyMergeFiles: [],
      };
    } else {
      harnessMerge = yield* mergeStagedWorktree({
        context: input.context,
        sync,
        worktreePath: stagingPath,
        newBase: sync.intake.upstream_to,
      });
    }
    staging = {
      ...staging,
      staging_head_sha: harnessMerge.head,
      minor_conflicts_resolved: staging.minor_conflicts_resolved + harnessMerge.minorConflictsResolved,
      auto_resolved_paths: [...new Set([...(staging.auto_resolved_paths ?? []), ...harnessMerge.autoResolvedPaths])],
      conflicts_awaiting_operator: harnessMerge.conflictingPaths.length,
      conflicting_paths: harnessMerge.conflictingPaths,
      merge_in_progress: harnessMerge.status === "needs_operator",
      last_durable_stage: harnessMerge.status === "needs_operator" ? "workspace_created" : "harness_merged",
    };
    if (harnessMerge.status === "needs_operator") {
      return yield* blockForConflicts(
        input.context,
        sync,
        staging,
        harnessMerge.conflictingPaths,
        input.commandId,
        undefined,
        harnessMerge.policyMergeFiles.flatMap((entry) => entry.operatorCertification ? [`${entry.path}: ${entry.operatorCertification}`] : []),
      );
    }
    sync = yield* transitionSyncEffect(input.context.store, sync.sync_id, {
      actor: input.context.actor ?? "runner",
      commandId: input.commandId,
      correlationId: sync.sync_id,
      expectedRevision: sync.revision,
      patch: { staging },
      payload: {
        staging_head_sha: harnessMerge.head,
        commits_behind: staging.commits_behind,
        minor_conflicts_resolved: staging.minor_conflicts_resolved,
      },
    });
  }

  if (staging.last_durable_stage === "harness_merged") {
    const reconciled = yield* reconcilePrSeries(input.context, sync);
    staging = reconciled.staging;
    sync = yield* transitionSyncEffect(input.context.store, sync.sync_id, {
      actor: input.context.actor ?? "runner",
      commandId: input.commandId,
      correlationId: sync.sync_id,
      expectedRevision: sync.revision,
      patch: { staging, prReconciliation: reconciled.results },
      payload: { series_count: reconciled.results.length, conflicts: reconciled.conflicts },
    });
    if (reconciled.conflicts.length > 0) {
      return yield* blockForConflicts(
        input.context,
        sync,
        staging,
        reconciled.conflicts,
        input.commandId,
        reconciled.results,
      );
    }
  }

  return yield* transitionSyncEffect(input.context.store, sync.sync_id, {
    actor: input.context.actor ?? "runner",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "validating", staging: { ...staging, conflicts_awaiting_operator: 0, conflicting_paths: [] } },
  });
});

function operatorConflictPaths(staging: SyncStagingProgress): Array<{
  identityPrefix: string;
  paths: string[];
  worktreePath: string;
}> {
  const groups: Array<{ identityPrefix: string; paths: string[]; worktreePath: string }> = [];
  if (staging.merge_in_progress && staging.workspace_path && staging.conflicting_paths?.length) {
    groups.push({
      identityPrefix: "",
      paths: staging.conflicting_paths.filter((path) => !path.includes(":")),
      worktreePath: staging.workspace_path,
    });
  }
  for (const workspace of staging.pr_workspaces ?? []) {
    if (!workspace.conflicting_paths?.length) continue;
    groups.push({
      identityPrefix: `${workspace.branch}:`,
      paths: workspace.conflicting_paths,
      worktreePath: workspace.workspace_path,
    });
  }
  return groups;
}

/** Drops staged PR workspaces whose series is no longer open.
 *
 * A sync can stay blocked on staged PR-series conflicts long enough for the
 * PRs themselves to merge (or close) upstream. Those staged merges are then
 * moot — their content already landed — so requiring the operator to
 * hand-resolve their markers is wrong. Re-read the PR records and, for every
 * staged workspace whose branch is no longer an open series, abort the
 * in-progress merge, remove the staging worktree, and drop the workspace
 * plus its conflict identities from staging. Still-open series keep their
 * workspaces and conflicts untouched. */
const pruneMootPrWorkspaces = (
  context: SyncEngineContext,
  sync: SyncState,
) => Effect.gen(function* () {
  const staging = sync.staging!;
  const droppedBranches = new Set<string>();
  const workspaces = staging.pr_workspaces ?? [];
  if (workspaces.length === 0) return { staging, droppedBranches };
  const records = yield* fromSync(() => readPrRecordsArtifact(context.stateDir));
  const openBranches = new Set(
    openPrSeriesFromRecords(records).map((series) => series.branch),
  );
  const keptWorkspaces: NonNullable<SyncStagingProgress["pr_workspaces"]> = [];
  for (const workspace of workspaces) {
    if (openBranches.has(workspace.branch)) {
      keptWorkspaces.push(workspace);
      continue;
    }
    droppedBranches.add(workspace.branch);
    yield* log(
      "stderr",
      `sync ${sync.sync_id}: dropping staged PR workspace ${workspace.branch}: series merged/closed upstream`,
    );
    yield* abortAndRemoveSyncWorktreeEffect({
      repoRoot: context.repoRoot,
      worktreePath: workspace.workspace_path,
      runGit: runner(context),
    });
  }
  if (droppedBranches.size === 0) return { staging, droppedBranches };
  const conflictingPaths = (staging.conflicting_paths ?? []).filter((identity) => {
    const separator = identity.indexOf(":");
    return separator < 0 || !droppedBranches.has(identity.slice(0, separator));
  });
  return {
    staging: {
      ...staging,
      pr_workspaces: keptWorkspaces,
      conflicting_paths: conflictingPaths,
      conflicts_awaiting_operator: conflictingPaths.length,
    },
    droppedBranches,
  };
});

const assertOperatorResolutionsHaveNoMarkers = (
  context: SyncEngineContext,
  staging: SyncStagingProgress,
) => Effect.gen(function* () {
  for (const group of operatorConflictPaths(staging)) {
    const inspection = yield* inspectSyncWorktreeEffect({ worktreePath: group.worktreePath, runGit: runner(context) });
    if (!inspection.mergeInProgress) return yield* syncEngineError(`Expected an in-progress merge at ${group.worktreePath}`);
    for (const path of group.paths) {
      const check = yield* runGitIn(context, group.worktreePath, ["grep", "-n", "-e", "^<<<<<<< ", "-e", "^=======$", "-e", "^>>>>>>> ", "--", path], { check: false });
      if (check.exitCode === 0) return yield* syncEngineError(`Conflict markers remain in ${group.identityPrefix}${path}`);
      if (check.exitCode !== 1 && existsSync(group.worktreePath)) {
        return yield* syncEngineError(`Unable to verify conflict markers in ${group.identityPrefix}${path}: ${check.stderr || check.stdout}`);
      }
    }
  }
});

export const resolveSyncConflictEffect = (input: {
  context: SyncEngineContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
}) => Effect.gen(function* () {
  let sync = yield* currentSync(input.context, input.syncId, input.expectedRevision);
  yield* ensureStatus(sync, ["blocked"], "resolveSyncConflict");
  if (!sync.blockers.some((blocker) => blocker.code === "conflict_needs_operator")) {
    return yield* syncEngineError(`Sync ${sync.sync_id} is not blocked on a reconciliation conflict`);
  }
  if (!sync.staging) return yield* syncEngineError(`Blocked sync ${sync.sync_id} has no staging workspace`);
  yield* revalidateSyncLease(input.context, sync);
  // Series that merged/closed upstream while the sync was blocked make their
  // staged conflicts moot; drop them before demanding marker resolution.
  const pruned = yield* pruneMootPrWorkspaces(input.context, sync);
  const conflictIdentities = [...(pruned.staging.conflicting_paths ?? [])];
  yield* assertOperatorResolutionsHaveNoMarkers(input.context, pruned.staging);
  sync = yield* transitionSyncEffect(input.context.store, sync.sync_id, {
    actor: input.context.actor ?? "operator",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "reconciling", blockers: [], staging: pruned.staging },
    payload: {
      resolution: "operator_staging_edits_verified",
      ...(pruned.droppedBranches.size > 0
        ? { dropped_pr_workspaces: [...pruned.droppedBranches].sort() }
        : {}),
    },
  });

  let staging = sync.staging!;
  const remainingIdentities: string[] = [];
  if (staging.merge_in_progress && staging.workspace_path) {
    const paths = staging.conflicting_paths?.filter((path) => !path.includes(":")) ?? [];
    const result = yield* continueSyncMergeAfterOperatorEffect({
      worktreePath: staging.workspace_path,
      expectedConflictPaths: paths,
      runGit: runner(input.context),
      revalidateLease: leaseGuard(input.context, sync),
    });
    staging = {
      ...staging,
      staging_head_sha: result.head,
      minor_conflicts_resolved: staging.minor_conflicts_resolved + result.minorConflictsResolved,
      auto_resolved_paths: [...new Set([...(staging.auto_resolved_paths ?? []), ...result.autoResolvedPaths])],
      merge_in_progress: result.status === "needs_operator",
      last_durable_stage: result.status === "needs_operator" ? "workspace_created" : "harness_merged",
      conflicting_paths: result.conflictingPaths,
    };
    remainingIdentities.push(...result.conflictingPaths);
  }

  const prResults = sync.pr_reconciliation.filter((entry) => !pruned.droppedBranches.has(entry.branch));
  const nextPrWorkspaces: NonNullable<SyncStagingProgress["pr_workspaces"]> = [];
  for (const workspace of staging.pr_workspaces ?? []) {
    if (!workspace.conflicting_paths?.length) {
      nextPrWorkspaces.push(workspace);
      continue;
    }
    const result = yield* continueSyncMergeAfterOperatorEffect({
      worktreePath: workspace.workspace_path,
      expectedConflictPaths: workspace.conflicting_paths,
      runGit: runner(input.context),
      revalidateLease: leaseGuard(input.context, sync),
    });
    const identities = result.conflictingPaths.map((path) => `${workspace.branch}:${path}`);
    remainingIdentities.push(...identities);
    nextPrWorkspaces.push({
      ...workspace,
      staging_head: result.head,
      auto_resolved_paths: [...new Set([...(workspace.auto_resolved_paths ?? []), ...result.autoResolvedPaths])],
      conflicting_paths: result.conflictingPaths,
    });
    staging = {
      ...staging,
      minor_conflicts_resolved: staging.minor_conflicts_resolved + result.minorConflictsResolved,
    };
    const index = prResults.findIndex((entry) => entry.branch === workspace.branch);
    if (index >= 0 && result.status === "needs_operator") {
      prResults[index] = { ...prResults[index]!, result: "needs_operator", pushed: false };
    }
  }
  staging = {
    ...staging,
    pr_workspaces: nextPrWorkspaces,
    conflicts_awaiting_operator: remainingIdentities.length,
    conflicting_paths: remainingIdentities,
    last_durable_stage: remainingIdentities.length > 0
      ? staging.last_durable_stage
      : nextPrWorkspaces.length > 0 ? "pr_series_reconciled" : staging.last_durable_stage,
  };
  sync = yield* transitionSyncEffect(input.context.store, sync.sync_id, {
    actor: input.context.actor ?? "runner",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: {
      staging,
      prReconciliation: prResults,
      resolvedConflictPaths: [...new Set([
        ...sync.resolved_conflict_paths,
        ...resolvedConflictPaths(staging),
        ...conflictIdentities.filter((identity) => !remainingIdentities.includes(identity)),
      ])].sort(),
    },
    payload: { remaining_conflicts: remainingIdentities },
  });
  if (remainingIdentities.length > 0) {
    return yield* blockForConflicts(
      input.context,
      sync,
      staging,
      remainingIdentities,
      input.commandId,
      prResults,
    );
  }

  if (staging.last_durable_stage === "harness_merged" && nextPrWorkspaces.length === 0) {
    const reconciled = yield* reconcilePrSeries(input.context, sync);
    staging = reconciled.staging;
    sync = yield* transitionSyncEffect(input.context.store, sync.sync_id, {
      actor: input.context.actor ?? "runner",
      commandId: input.commandId,
      correlationId: sync.sync_id,
      expectedRevision: sync.revision,
      patch: { staging, prReconciliation: reconciled.results },
      payload: { series_count: reconciled.results.length, conflicts: reconciled.conflicts },
    });
    if (reconciled.conflicts.length > 0) {
      return yield* blockForConflicts(input.context, sync, staging, reconciled.conflicts, input.commandId, reconciled.results);
    }
  }
  return yield* transitionSyncEffect(input.context.store, sync.sync_id, {
    actor: input.context.actor ?? "runner",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "validating", staging: { ...staging, conflicts_awaiting_operator: 0, conflicting_paths: [] } },
  });
});

export const syncValidationPolicyEffect = (
  staging: Pick<SyncStagingProgress, "harness_head_sha">,
  upstreamFrom: string,
  harnessWorktreePath: string,
  runGit: SyncGitRunner,
) => Effect.gen(function* () {
  if (staging.harness_head_sha === upstreamFrom) {
    return { adoptUpstream: true, resetBaseline: true, localCommits: 0 };
  }
  const result = yield* fromPromise(() => runGit(harnessWorktreePath, [
    "rev-list",
    "--count",
    "--no-merges",
    `${upstreamFrom}..${staging.harness_head_sha}`,
  ]));
  const localCommits = Number.parseInt(result.stdout.trim(), 10);
  if (!Number.isSafeInteger(localCommits) || localCommits < 0) {
    return yield* syncEngineError(`Invalid local commit count from git rev-list: ${result.stdout.trim()}`);
  }
  const adoptUpstream = localCommits === 0;
  return { adoptUpstream, resetBaseline: adoptUpstream, localCommits };
});

const defaultValidation = (
  worktreePath: string,
  context: SyncEngineContext,
  staging: SyncStagingProgress,
  upstreamFrom: string,
  upstreamTo: string,
) => Effect.gen(function* () {
  const harnessWorktree = context.harnessWorktreePath;
  const harnessBuild = resolve(harnessWorktree, "build");
  const harnessBuildNinja = resolve(harnessWorktree, "build.ninja");
  const reportOptions = reportRunOptionsForGame(context.game);
  const reportRelative = context.game?.reportPath ?? "build/GALE01/report.json";
  const harnessReport = resolve(harnessWorktree, reportRelative);
  const harnessBaseline = resolve(dirname(harnessReport), "baseline.json");
  const stagingBaseline = resolve(dirname(resolve(worktreePath, reportRelative)), "baseline.json");
  if (!(yield* remoteBuildsEnabledEffect) && !existsSync(harnessBuildNinja)) {
    return yield* syncEngineError(
      `Incremental sync validation requires the existing harness build (${harnessBuildNinja}); refusing a full rebuild`,
    );
  }
  const runReport = context.forceReportRun ?? forceReportRun;
  if (!existsSync(harnessBaseline)) {
    yield* fromPromise(() => runReport(harnessWorktree, { ...reportOptions, resetBaseline: true, generateChanges: false }));
    yield* log("stdout", `sync validation: seeded harness baseline at ${harnessBaseline}`);
  }
  const stagingBuild = resolve(worktreePath, "build");
  if (!(yield* remoteBuildsEnabledEffect) && !existsSync(stagingBaseline)) {
    yield* fromSync(() => cpSync(harnessBuild, stagingBuild, { recursive: true, mode: constants.COPYFILE_FICLONE }));
  }
  yield* fromSync(() => mkdirSync(dirname(stagingBaseline), { recursive: true }));
  if (existsSync(harnessReport)) {
    yield* fromSync(() => copyFileSync(harnessReport, stagingBaseline, constants.COPYFILE_FICLONE));
    const report = yield* fromSync(() => JSON.parse(readFileSync(harnessReport, "utf8")) as {
      measures?: { matched_code_percent?: number };
    });
    yield* log(
      "stdout",
      `sync validation: staged baseline := harness report (matched_code_percent=${String(report.measures?.matched_code_percent)})`,
    );
  }
  for (const name of (yield* remoteBuildsEnabledEffect) ? [] : ["build.ninja", ".ninja_deps", ".ninja_log"]) {
    const source = resolve(harnessWorktree, name);
    const target = resolve(worktreePath, name);
    if (existsSync(source) && !existsSync(target)) yield* fromSync(() => copyFileSync(source, target, constants.COPYFILE_FICLONE));
  }
  const { adoptUpstream, resetBaseline, localCommits } = yield* syncValidationPolicyEffect(
    staging,
    upstreamFrom,
    harnessWorktree,
    runner(context),
  );
  const report = yield* fromPromise(() => runReport(worktreePath, { ...reportOptions, resetBaseline }));
  if (adoptUpstream) {
    const adopted: SyncValidationResult = {
      result: "passed",
      whatRan: report.steps.map((step) => ({ name: step.name, command: step.command, exit_code: step.exitCode })),
      details: {
        baseline_path: report.baselinePath,
        report_changes_path: report.reportChangesPath,
        reused_report: report.reusedReport ?? false,
        incremental_cache_seeded_from: harnessWorktree,
        upstream_adopted: true,
        local_commits: localCommits,
        commits_behind: staging.commits_behind,
        ...(report.summary ? { report_summary: report.summary as unknown as JsonObject } : {}),
      },
    };
    return adopted;
  }
  const regression = yield* readRegressionReportEffect(report.reportChangesPath, "Sync staging validation", 0);
  const regressions = regression.regressions.length + regression.brokenMatches.length + regression.fuzzyRegressions.length;
  const format = yield* stagedFormatCheck(context, worktreePath, upstreamFrom);
  const symbols = yield* stagedSymbolCheck(context, worktreePath, upstreamTo);
  const reasons = [
    ...(regressions > 0 ? ["Staged baseline/gate validation reported regressions"] : []),
    ...format.reasons,
    ...symbols.reasons,
  ];
  const validation: SyncValidationResult = {
    result: reasons.length === 0 ? "passed" : "failed",
    whatRan: [
      ...report.steps.map((step) => ({ name: step.name, command: step.command, exit_code: step.exitCode })),
      ...(format.ran ? [{ name: "clang-format dry-run", command: "clang-format --dry-run --Werror --style=file --fallback-style=none", exit_code: format.reasons.length === 0 ? 0 : 1 }] : []),
      ...(symbols.ran ? [{ name: "map symbol check", command: `python3 ${context.game?.symbolCheck?.script} --baseline-dir <${upstreamTo.slice(0, 10)} build> <changed .cpp>`, exit_code: symbols.reasons.length === 0 ? 0 : 1 }] : []),
    ],
    reasons,
    details: {
      format_check: format.evidence,
      symbol_check: symbols.evidence,
      baseline_path: report.baselinePath,
      report_changes_path: report.reportChangesPath,
      regressions: regression.regressions.length,
      broken_matches: regression.brokenMatches.length,
      fuzzy_regressions: regression.fuzzyRegressions.length,
      moved_units: regression.movedUnits.map((unit) => ({ ...unit })),
      reused_report: report.reusedReport ?? false,
      incremental_cache_seeded_from: harnessWorktree,
      upstream_adopted: false,
      local_commits: localCommits,
    },
  };
  return validation;
});

/** The outcome of one staged upstream-CI check (format or map symbols): whether it ran, failure reasons, and evidence. */
interface StagedCheck { ran: boolean; reasons: string[]; evidence: JsonObject }

/**
 * Upstream CI rejects unformatted sources, so a manual Sync must not publish
 * them silently. This only reports: the staged tree is never auto-formatted.
 */
const stagedFormatCheck = (
  context: SyncEngineContext,
  worktreePath: string,
  upstreamFrom: string,
) => Effect.gen(function* () {
  const staged = (value: StagedCheck): StagedCheck => value;
  const pinned = context.game?.formatting?.clangFormatVersion?.trim();
  if (!pinned) return staged({ ran: false, reasons: [], evidence: { status: "skipped", reason: "no formatting config" } });
  const changed = yield* runGitIn(context, worktreePath, ["diff", "--name-only", "--diff-filter=ACMR", `${upstreamFrom}..HEAD`], { check: true });
  const files = formattableSourcePaths(changed.stdout.split(/\r?\n/));
  if (files.length === 0) return staged({ ran: false, reasons: [], evidence: { status: "skipped", reason: "no changed C/C++ sources", pinned_version: pinned } });
  const runFormatCheck = context.runFormatCheck;
  const check = runFormatCheck
    ? yield* fromPromise(() => runFormatCheck(worktreePath, files))
    : yield* executeBuildTaskEffect<ClangFormatCheckResult>(worktreePath, { kind: "format-check", input: { paths: files } });
  const base: JsonObject = { pinned_version: pinned, reported_version: check.version, files: files.length };
  if (check.status === "tool_unavailable") {
    const reason = `clang-format check unavailable in the sandbox: ${check.toolError ?? "unknown failure"}`;
    return staged({ ran: true, reasons: [reason], evidence: { ...base, status: "tool_unavailable", tool_error: check.toolError } });
  }
  const mismatch = clangFormatVersionMismatch(check.version, pinned);
  if (mismatch) return staged({ ran: true, reasons: [mismatch], evidence: { ...base, status: "version_mismatch" } });
  const reasons = formatViolationReasons(check.violations);
  yield* log("stdout", `sync validation: clang-format ${check.version} found ${check.violations.length} violation(s) in ${files.length} staged file(s)`);
  return staged({
    ran: true,
    reasons: reasons.length > 0 ? [`staged sources are not clang-formatted (${reasons.length} file(s)): ${reasons.join("; ")}`] : [],
    evidence: { ...base, status: reasons.length > 0 ? "violations" : "clean", violations: check.violations.length, unformatted: reasons },
  });
});

/**
 * Upstream CI rejects changed C++ units with map-symbol errors absent from the
 * merge base, so a manual Sync must not publish them. This only reports: the
 * staged tree is never edited. The baseline is the merged upstream head.
 */
const stagedSymbolCheck = (
  context: SyncEngineContext,
  worktreePath: string,
  upstreamTo: string,
) => Effect.gen(function* () {
  const staged = (value: StagedCheck): StagedCheck => value;
  const config = context.game?.symbolCheck;
  if (!config?.script?.trim() || !config.map?.trim()) return staged({ ran: false, reasons: [], evidence: { status: "skipped", reason: "no symbolCheck config" } });
  const changed = yield* runGitIn(context, worktreePath, ["diff", "--name-only", "--diff-filter=ACMR", `${upstreamTo}..HEAD`, "--", "*.cpp"], { check: true });
  const files = symbolCheckSourcePaths(changed.stdout.split(/\r?\n/));
  if (files.length === 0) return staged({ ran: false, reasons: [], evidence: { status: "skipped", reason: "no changed C++ units", baseline_revision: upstreamTo } });
  const runSymbolCheck = context.runSymbolCheck;
  const reportPath = context.game?.reportPath;
  const check = runSymbolCheck
    ? yield* fromPromise(() => runSymbolCheck(worktreePath, files, upstreamTo))
    : yield* executeBuildTaskEffect<SymbolCheckResult>(worktreePath, { kind: "symbol-check", input: { paths: files, baselineRevision: upstreamTo, script: config.script, map: config.map, version: gameBuildLayout(reportPath !== undefined ? { reportPath } : {}).version } });
  const base: JsonObject = { baseline_revision: upstreamTo, map: check.mapPath, validator: check.validator, baseline: check.baseline, files: files.length };
  if (check.status === "tool_unavailable") {
    const reason = `map symbol check unavailable in the sandbox: ${check.toolError ?? "unknown failure"}`;
    return staged({ ran: true, reasons: [reason], evidence: { ...base, status: "tool_unavailable", tool_error: check.toolError } });
  }
  const reasons = symbolValidationReasons(check);
  const units = check.units.map((unit) => ({ source: unit.source, unit: unit.unit, status: unit.status, result: unit.result, new: unit.newErrors, inherited: unit.inheritedErrors, resolved: unit.resolvedErrors, new_lines: unit.newLines }));
  const regressed = check.units.filter((unit) => unit.status === "failed").length;
  yield* log("stdout", `sync validation: map symbol check found ${regressed} regressed unit(s) in ${files.length} staged C++ file(s) against ${upstreamTo.slice(0, 10)}`);
  return staged({
    ran: true,
    reasons: reasons.length > 0 ? [`staged C++ units report new map-symbol validation errors against upstream ${upstreamTo.slice(0, 10)} (${regressed} unit(s)): ${reasons.join("; ")}`] : [],
    evidence: { ...base, status: reasons.length > 0 ? "regressions" : "clean", regressed_units: regressed, units },
  });
});

export const validateSyncEffect = (context: SyncEngineContext, input: ValidateSyncInput) => Effect.gen(function* () {
  let sync = yield* currentSync(context, input.syncId, input.expectedRevision);
  yield* ensureStatus(sync, ["validating"], "validateSync");
  const current = sync;
  const currentStaging = current.staging;
  if (!currentStaging?.workspace_path) return yield* syncEngineError(`Sync ${sync.sync_id} has no staging worktree to validate`);
  const workspacePath = currentStaging.workspace_path;
  yield* revalidateSyncLease(context, sync);
  const inspection = yield* inspectSyncWorktreeEffect({ worktreePath: workspacePath, runGit: runner(context) });
  if (!inspection.exists || !inspection.head) return yield* syncEngineError(`Sync staging worktree is missing: ${workspacePath}`);
  if (inspection.mergeInProgress || inspection.conflictingPaths.length > 0 || inspection.status.trim()) {
    return yield* syncEngineError(`Sync staging worktree is not ready for validation: ${workspacePath}`);
  }
  yield* initializeSyncWorktreeSubmodulesEffect({
    worktreePath: workspacePath,
    runGit: runner(context),
  });
  yield* revalidateSyncLease(context, sync);
  const recursiveInspection = yield* captureRecursiveWorktreeStateEffect({
    worktreePath: workspacePath,
    runGit: runner(context),
  });
  if (recursiveInspection.recursive_status || recursiveInspection.repositories.some((repository) =>
    repository.local_status || repository.head !== repository.expected_head)) {
    return yield* syncEngineError(`Sync staging worktree has dirty or mismatched recursive submodules: ${workspacePath}`);
  }
  for (const workspace of currentStaging.pr_workspaces ?? []) {
    const prInspection = yield* inspectSyncWorktreeEffect({ worktreePath: workspace.workspace_path, runGit: runner(context) });
    if (
      !prInspection.exists ||
      prInspection.mergeInProgress ||
      prInspection.conflictingPaths.length > 0 ||
      prInspection.status.trim()
    ) {
      return yield* syncEngineError(`PR series staging worktree is not ready for validation: ${workspace.branch}`);
    }
  }

  const linked = yield* fromSync(() => linkGameAssets(context.repoRoot, workspacePath));
  yield* log("stdout", `sync ${sync.sync_id}: linked ${linked} game asset files into staging worktree`);

  const validate = input.validate;
  const outcome = yield* Effect.exit(validate
    ? fromPromise(() => validate(workspacePath, context, currentStaging))
    : defaultValidation(workspacePath, context, currentStaging, current.intake.upstream_from, current.intake.upstream_to));
  if (Exit.isFailure(outcome)) {
    // A failed validation blocks the sync, then fails with the reason, as the catch clause did.
    const error = reason(outcome.cause);
    const message = error instanceof Error ? error.message : String(error);
    yield* transitionSyncEffect(context.store, sync.sync_id, {
      actor: context.actor ?? "runner",
      commandId: input.commandId,
      correlationId: sync.sync_id,
      expectedRevision: sync.revision,
      patch: { status: "blocked", blockers: [validationBlocker(sync, message)] },
      payload: { validation_error: message },
    });
    return yield* syncEngineError(`Sync validation failed: ${message}`, { cause: error });
  }
  const result = outcome.value;
  const evidence: JsonObject = {
    what_ran: result.whatRan,
    result: result.result,
    staging_head_sha: inspection.head,
    validated_at: now(context),
    ...(result.details ?? {}),
  };
  const staging: SyncStagingProgress = {
    ...currentStaging,
    staging_head_sha: inspection.head,
    validated_upstream: sync.intake.upstream_to,
    validation_evidence: evidence,
    last_durable_stage: result.result === "passed" ? "validated" : currentStaging.last_durable_stage,
  };
  if (result.result === "failed") {
    return yield* transitionSyncEffect(context.store, sync.sync_id, {
      actor: context.actor ?? "runner",
      commandId: input.commandId,
      correlationId: sync.sync_id,
      expectedRevision: sync.revision,
      patch: {
        status: "blocked",
        blockers: [validationBlocker(sync, result.reasons?.length ? result.reasons.join("; ") : "Staged baseline/gate validation reported regressions")],
        staging,
      },
      payload: { validation_evidence: evidence },
    });
  }
  sync = yield* transitionSyncEffect(context.store, sync.sync_id, {
    actor: context.actor ?? "runner",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "validated", blockers: [], staging },
    payload: { validation_evidence: evidence },
  });
  return sync;
});

export const refreshSyncUpstreamObservationEffect = (input: {
  context: SyncEngineContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
}) => Effect.gen(function* () {
  let sync = yield* currentSync(input.context, input.syncId, input.expectedRevision);
  yield* ensureStatus(sync, ["validated"], "refreshSyncUpstreamObservation");
  yield* revalidateSyncLease(input.context, sync);
  const discovery = yield* discoverUpstream(input.context, sync);
  if (discovery.afterRef === sync.intake.upstream_to) {
    return { stale: false, sync, observedUpstream: discovery.afterRef };
  }
  sync = yield* transitionSyncEffect(input.context.store, sync.sync_id, {
    actor: input.context.actor ?? "runner",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: {
      status: "blocked",
      blockers: [staleUpstreamBlocker(sync, discovery.afterRef)],
      staging: sync.staging ? { ...sync.staging, observed_upstream: discovery.afterRef } : null,
    },
    payload: { expected_upstream: sync.intake.upstream_to, observed_upstream: discovery.afterRef },
  });
  return { stale: true, sync, observedUpstream: discovery.afterRef };
});

/** Reclaims only a crash-left ingest whose owner is proven dead and stale. */
export const cancelSyncEffect = (input: {
  context: SyncEngineContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
}) => Effect.gen(function* () {
  const sync = yield* currentSync(input.context, input.syncId, input.expectedRevision);
  yield* ensureStatus(sync, ["requested", "ingesting", "reconciling", "validating", "validated", "blocked"], "cancelSync");
  if (sync.status !== "requested" || sync.staging) yield* revalidateSyncLease(input.context, sync);
  const before = yield* harnessSnapshot(input.context);
  const canonicalHead = yield* harnessHead(input.context, sync);
  if (before.root_head !== canonicalHead) {
    return yield* syncEngineError(`Harness worktree HEAD ${before.root_head} does not match canonical head ${canonicalHead}`);
  }
  if (sync.staging || existsSync((yield* syncStagingPathsEffect(input.context.stateDir, sync.sync_id)).root)) {
    yield* discardSyncStagingEffect({
      repoRoot: input.context.repoRoot,
      stateDir: input.context.stateDir,
      syncId: sync.sync_id,
      runGit: runner(input.context),
      revalidateLease: leaseGuard(input.context, sync),
    });
  }
  yield* assertHarnessUnchanged(before, yield* harnessSnapshot(input.context));
  return yield* immediateTransactionEffect(input.context.store.db, Effect.gen(function* () {
    const cancelled = yield* transitionSyncEffect(input.context.store, sync.sync_id, {
      actor: "operator",
      commandId: input.commandId,
      correlationId: sync.sync_id,
      eventType: "sync.cancelled",
      expectedRevision: sync.revision,
      patch: { status: "cancelled", blockers: [], staging: null },
      payload: {
        discarded_staging_workspace_id: sync.staging?.workspace_id ?? null,
        untouched_harness_head: canonicalHead,
        untouched_submodule_heads: recursiveSubmodulePointers(before),
      },
    });
    yield* settleCancelledSyncAuthority(input.context, cancelled, input.commandId);
    return cancelled;
  }));
});

export const markSyncRecoveryRequiredEffect = (input: {
  context: SyncEngineContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
  reason: string;
}) => Effect.gen(function* () {
  const sync = yield* currentSync(input.context, input.syncId, input.expectedRevision);
  yield* ensureStatus(sync, ["ingesting", "reconciling", "validating", "validated"], "markSyncRecoveryRequired");
  yield* revalidateSyncLease(input.context, sync);
  return yield* transitionSyncEffect(input.context.store, sync.sync_id, {
    actor: input.context.actor ?? "runner",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "blocked", blockers: [recoveryBlocker(sync, input.reason)] },
    payload: { recovery_reason: input.reason, last_durable_stage: sync.staging?.last_durable_stage ?? null },
  });
});

export const recoverSyncEffect = (input: {
  context: SyncEngineContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
  choice: "resume" | "discard";
  recoveryReason: string;
}) => Effect.gen(function* () {
  const sync = yield* currentSync(input.context, input.syncId, input.expectedRevision);
  yield* ensureStatus(sync, ["blocked"], "recoverSync");
  yield* revalidateSyncLease(input.context, sync);
  if (input.choice === "discard") {
    const before = yield* harnessSnapshot(input.context);
    if (sync.staging || existsSync((yield* syncStagingPathsEffect(input.context.stateDir, sync.sync_id)).root)) {
      yield* discardSyncStagingEffect({
        repoRoot: input.context.repoRoot,
        stateDir: input.context.stateDir,
        syncId: sync.sync_id,
        runGit: runner(input.context),
        revalidateLease: leaseGuard(input.context, sync),
      });
    }
    yield* assertHarnessUnchanged(before, yield* harnessSnapshot(input.context));
    return yield* immediateTransactionEffect(input.context.store.db, Effect.gen(function* () {
      const cancelled = yield* transitionSyncEffect(input.context.store, sync.sync_id, {
        actor: "operator",
        commandId: input.commandId,
        correlationId: sync.sync_id,
        eventType: "sync.recovered",
        expectedRevision: sync.revision,
        patch: { status: "cancelled", blockers: [], staging: null },
        payload: {
          staging_preserved: false,
          staging_discarded: true,
          resume_stage: null,
          recovery_reason: input.recoveryReason,
          recovery_path: "discard",
          untouched_submodule_heads: recursiveSubmodulePointers(before),
        },
      });
      yield* settleCancelledSyncAuthority(input.context, cancelled, input.commandId);
      return cancelled;
    }));
  }

  if (sync.blockers.some((blocker) => blocker.code === "upstream_moved_after_validation")) {
    if (!sync.staging?.workspace_path) {
      return yield* syncEngineError(`Sync ${sync.sync_id} validated candidate is stale; cancel it and request a new sync`);
    }
    return yield* extendStaleValidatedCandidate(input, sync);
  }

  if (sync.blockers.some((blocker) => blocker.code === "conflict_needs_operator")) {
    return yield* syncEngineError(`Sync ${sync.sync_id} must use resolveSyncConflict for staged reconciliation conflicts`);
  }
  const origin = yield* getSyncBlockedOriginStatusEffect(input.context.store.db, sync);
  if (!origin) return yield* syncEngineError(`Sync ${sync.sync_id} has no durable blocked origin`);
  // After the boundary commits, the harness/timeline and push rows are the
  // authoritative retry inputs. The staging worktree may already be gone.
  if (origin === "publishing" && sync.publication) {
    return yield* transitionSyncEffect(input.context.store, sync.sync_id, {
      actor: "operator",
      commandId: input.commandId,
      correlationId: sync.sync_id,
      eventType: "sync.recovered",
      expectedRevision: sync.revision,
      patch: { status: "publishing", blockers: [] },
      payload: {
        staging_preserved: true,
        staging_discarded: false,
        resume_stage: "publishing",
        recovery_reason: input.recoveryReason,
        recovery_path: "resume",
      },
    });
  }
  if (sync.intake.knowledge_only) {
    if (origin === "publishing" || origin === "validated") {
      return yield* transitionSyncEffect(input.context.store, sync.sync_id, {
        actor: "operator",
        commandId: input.commandId,
        correlationId: sync.sync_id,
        eventType: "sync.recovered",
        expectedRevision: sync.revision,
        patch: { status: origin, blockers: [], staging: null },
        payload: {
          staging_preserved: true,
          staging_discarded: false,
          resume_stage: origin,
          recovery_reason: input.recoveryReason,
          recovery_path: "resume",
        },
      });
    }
    return yield* syncEngineError(`Sync ${sync.sync_id} has no retryable publication stage to resume`);
  }
  // Blocked before anything durable was staged. The live shape: the harness
  // worktree check in ensureHarnessStaging threw while entering reconciliation,
  // before the ingesting -> reconciling transition, so the origin is
  // "ingesting" with staging null even though ingest fully succeeded.
  // Reconciliation had produced nothing durable, so the stage is safe to
  // restart from scratch: an ingesting origin resumes through the ingest
  // driver (succeeded jobs are skipped), and a reconciling/validating origin
  // resumes at "reconciling" where ensureHarnessStaging re-derives staging from
  // the ingest artifacts and the harness worktree. With durable staging present
  // the staged-workspace path below handles recovery instead.
  if (
    (origin === "ingesting" || origin === "reconciling" || origin === "validating") &&
    !sync.staging?.workspace_path &&
    // The staging root also holds durable knowledge artifacts; only the git
    // workspace (root/harness) marks reconciliation as having staged anything.
    !existsSync((yield* syncStagingPathsEffect(input.context.stateDir, sync.sync_id)).harnessWorktree)
  ) {
    const bareResumeStage: SyncStatus = origin === "ingesting" ? "ingesting" : "reconciling";
    return yield* transitionSyncEffect(input.context.store, sync.sync_id, {
      actor: "operator",
      commandId: input.commandId,
      correlationId: sync.sync_id,
      eventType: "sync.recovered",
      expectedRevision: sync.revision,
      patch: { status: bareResumeStage, blockers: [] },
      payload: {
        staging_preserved: true,
        staging_discarded: false,
        resume_stage: bareResumeStage,
        recovery_reason: input.recoveryReason,
        recovery_path: "resume",
      },
    });
  }
  if (!sync.staging?.workspace_path) return yield* syncEngineError(`Sync ${sync.sync_id} has no durable staging workspace to resume`);
  const inspection = yield* inspectSyncWorktreeEffect({ worktreePath: sync.staging.workspace_path, runGit: runner(input.context) });
  if (!inspection.exists) return yield* syncEngineError(`Sync staging workspace is missing: ${sync.staging.workspace_path}`);
  const resumeStage: SyncStatus = origin === "validated" ? "validating" : origin;
  return yield* transitionSyncEffect(input.context.store, sync.sync_id, {
    actor: "operator",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    eventType: "sync.recovered",
    expectedRevision: sync.revision,
    patch: { status: resumeStage, blockers: [] },
    payload: {
      staging_preserved: true,
      staging_discarded: false,
      resume_stage: resumeStage,
      recovery_reason: input.recoveryReason,
      recovery_path: "resume",
      last_durable_stage: sync.staging.last_durable_stage ?? null,
    },
  });
});

/** Extends a stale validated candidate onto the newly observed upstream tip.
 *
 * A busy upstream can move faster than validation completes; discarding the
 * whole sync (its ingest included) each time makes the sync unpublishable
 * forever. Instead: re-observe upstream, merge into the staging workspace and
 * surviving open-PR workspaces from the previously validated upstream onto
 * the new tip, record the new tip in the durable intake, and return to
 * "validating" so the incremental validation re-runs and re-records
 * validated_upstream. Real conflicts route through the existing
 * conflict_needs_operator flow. The updated intake target lets
 * resolveSyncConflict complete merges onto the new tip. If upstream moves
 * again during revalidation the same loop applies. The publish-time
 * staleness check stays the last line of defense. */
const extendStaleValidatedCandidate = (
  input: { context: SyncEngineContext; commandId: string; recoveryReason: string },
  sync: SyncState,
) => Effect.gen(function* () {
  const context = input.context;
  const staging = sync.staging!;
  const oldBase = staging.validated_upstream ?? sync.intake.upstream_to;
  const discovery = yield* discoverUpstream(context, sync);
  const newBase = discovery.afterRef;
  const recoveredPayload = {
    staging_preserved: true,
    staging_discarded: false,
    recovery_reason: input.recoveryReason,
    recovery_path: "resume",
    revalidate_from_upstream: oldBase,
    revalidate_to_upstream: newBase,
  };
  // A preserved sync.recovered transition may not replace staging, so the
  // recovery flips only status/blockers and a follow-up staging_progressed
  // transition records the new upstream target and cleared validation state.
  const clearedValidation = {
    observed_upstream: newBase,
    validated_upstream: undefined,
    validation_evidence: undefined,
  };

  if (newBase === oldBase) {
    // Upstream returned to the validated tip; nothing to merge. Re-run
    // validation directly against the unchanged staging heads.
    sync = yield* transitionSyncEffect(context.store, sync.sync_id, {
      actor: "operator",
      commandId: input.commandId,
      correlationId: sync.sync_id,
      eventType: "sync.recovered",
      expectedRevision: sync.revision,
      patch: { status: "validating", blockers: [] },
      payload: { ...recoveredPayload, resume_stage: "validating" },
    });
    return yield* transitionSyncEffect(context.store, sync.sync_id, {
      actor: "operator",
      commandId: input.commandId,
      correlationId: sync.sync_id,
      expectedRevision: sync.revision,
      patch: {
        staging: {
          ...sync.staging!,
          ...clearedValidation,
          last_durable_stage: (sync.staging!.pr_workspaces?.length ?? 0) > 0 ? "pr_series_reconciled" : "harness_merged",
        },
      },
      payload: { revalidate_from_upstream: oldBase, revalidate_to_upstream: newBase },
    });
  }

  sync = yield* transitionSyncEffect(context.store, sync.sync_id, {
    actor: "operator",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    eventType: "sync.recovered",
    expectedRevision: sync.revision,
    patch: { status: "reconciling", blockers: [] },
    payload: { ...recoveredPayload, resume_stage: "reconciling" },
  });
  sync = yield* transitionSyncEffect(context.store, sync.sync_id, {
    actor: "operator",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: {
      intake: { ...sync.intake, upstream_to: newBase },
      staging: {
        ...sync.staging!,
        ...clearedValidation,
        last_durable_stage: "workspace_created",
      },
    },
    payload: { revalidate_from_upstream: oldBase, revalidate_to_upstream: newBase },
  });

  let extended = sync.staging!;
  const conflicts: string[] = [];
  const commitsBehindText = yield* gitText(
    context,
    context.repoRoot,
    ["rev-list", "--count", `${sync.intake.upstream_from}..${newBase}`],
    "Unable to count upstream commits for stale sync extension",
  );
  const commitsBehind = Number.parseInt(commitsBehindText, 10);
  const harnessMerge = yield* mergeStagedWorktree({
    context,
    sync,
    worktreePath: extended.workspace_path!,
    newBase,
  });
  extended = {
    ...extended,
    commits_behind: Number.isFinite(commitsBehind) ? commitsBehind : extended.commits_behind,
    staging_head_sha: harnessMerge.head,
    minor_conflicts_resolved: extended.minor_conflicts_resolved + harnessMerge.minorConflictsResolved,
    auto_resolved_paths: [...new Set([...(extended.auto_resolved_paths ?? []), ...harnessMerge.autoResolvedPaths])],
    merge_in_progress: harnessMerge.status === "needs_operator",
    last_durable_stage: harnessMerge.status === "needs_operator" ? "workspace_created" : "harness_merged",
  };
  conflicts.push(...harnessMerge.conflictingPaths);

  const prResults = [...sync.pr_reconciliation];
  const extendedPrWorkspaces: NonNullable<SyncStagingProgress["pr_workspaces"]> = [];
  for (const workspace of extended.pr_workspaces ?? []) {
    const merged = yield* mergeStagedWorktree({
      context,
      sync,
      worktreePath: workspace.workspace_path,
      newBase,
    });
    extendedPrWorkspaces.push({
      ...workspace,
      staging_head: merged.head,
      auto_resolved_paths: [...new Set([...(workspace.auto_resolved_paths ?? []), ...merged.autoResolvedPaths])],
      conflicting_paths: merged.conflictingPaths,
    });
    extended = {
      ...extended,
      minor_conflicts_resolved: extended.minor_conflicts_resolved + merged.minorConflictsResolved,
    };
    conflicts.push(...merged.conflictingPaths.map((path) => `${workspace.branch}:${path}`));
    const index = prResults.findIndex((entry) => entry.branch === workspace.branch);
    if (index >= 0 && merged.status === "needs_operator") {
      prResults[index] = { ...prResults[index]!, result: "needs_operator", pushed: false };
    }
  }
  extended = { ...extended, pr_workspaces: extendedPrWorkspaces };

  if (conflicts.length > 0) {
    return yield* blockForConflicts(context, sync, extended, conflicts, input.commandId, prResults);
  }
  extended = {
    ...extended,
    conflicts_awaiting_operator: 0,
    conflicting_paths: [],
    last_durable_stage: extendedPrWorkspaces.length > 0 ? "pr_series_reconciled" : "harness_merged",
  };
  return yield* transitionSyncEffect(context.store, sync.sync_id, {
    actor: context.actor ?? "operator",
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "validating", staging: extended, prReconciliation: prResults },
    payload: { revalidate_from_upstream: oldBase, revalidate_to_upstream: newBase },
  });
});

// The Promise and sync facades: each runs its Effect form once, for callers that are not Effects.

export async function createSyncStagingWorkspace(input: Parameters<typeof createSyncStagingWorkspaceEffect>[0]): Promise<SyncState> {
  return runPromise(createSyncStagingWorkspaceEffect(input));
}

export async function inspectSyncStaging(input: Parameters<typeof inspectSyncStagingEffect>[0]): Promise<{
  harness: SyncWorktreeInspection;
  prWorktrees: SyncWorktreeInspection[];
}> {
  return runPromise(inspectSyncStagingEffect(input));
}

/** Advances a source-unchanged sync to its confirm-gated publication rest point. */
export function validateKnowledgeOnlySync(input: Parameters<typeof validateKnowledgeOnlySyncEffect>[0]): SyncState {
  return runSync(validateKnowledgeOnlySyncEffect(input));
}

export async function reconcileSync(input: Parameters<typeof reconcileSyncEffect>[0]): Promise<SyncState> {
  return runPromise(reconcileSyncEffect(input));
}

export async function resolveSyncConflict(input: Parameters<typeof resolveSyncConflictEffect>[0]): Promise<SyncState> {
  return runPromise(resolveSyncConflictEffect(input));
}

export async function syncValidationPolicy(
  staging: Pick<SyncStagingProgress, "harness_head_sha">,
  upstreamFrom: string,
  harnessWorktreePath: string,
  runGit: SyncGitRunner,
): Promise<{
  adoptUpstream: boolean;
  resetBaseline: boolean;
  localCommits: number;
}> {
  return runPromise(syncValidationPolicyEffect(staging, upstreamFrom, harnessWorktreePath, runGit));
}

export async function validateSync(context: SyncEngineContext, input: ValidateSyncInput): Promise<SyncState> {
  return runPromise(validateSyncEffect(context, input));
}

export async function refreshSyncUpstreamObservation(
  input: Parameters<typeof refreshSyncUpstreamObservationEffect>[0],
): Promise<{ stale: boolean; sync: SyncState; observedUpstream: string }> {
  return runPromise(refreshSyncUpstreamObservationEffect(input));
}

/** Reclaims only a crash-left ingest whose owner is proven dead and stale. */
export async function cancelSync(input: Parameters<typeof cancelSyncEffect>[0]): Promise<SyncState> {
  return runPromise(cancelSyncEffect(input));
}

export function markSyncRecoveryRequired(input: Parameters<typeof markSyncRecoveryRequiredEffect>[0]): SyncState {
  return runSync(markSyncRecoveryRequiredEffect(input));
}

export async function recoverSync(input: Parameters<typeof recoverSyncEffect>[0]): Promise<SyncState> {
  return runPromise(recoverSyncEffect(input));
}
