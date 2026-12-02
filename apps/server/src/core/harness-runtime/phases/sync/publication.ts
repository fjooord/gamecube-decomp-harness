import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { casRunEnvelope, immediateTransactionEffect, now as currentTime } from "@server/core/orchestrator-state";
import { appendGameEventEffect, eventSpan, type EventActor, type JsonObject } from "@server/core/harness-state/events.js";
import { getHarnessStateEffect, transitionHarnessStateEffect } from "@server/core/harness-state/state.js";
import { releaseDispatchDetailedEffect, requireLeaseEffect } from "@server/core/harness-state/lease.js";
import { fetchUpstreamAndFindMergedPrsEffect } from "@server/core/harness-runtime/phases/sync/upstream.js";
import { ensureCampaignEffect } from "@server/core/harness-runtime/phases/pr/state/save-points.js";
import { steeringCompletionIndexEffect } from "@server/core/harness-runtime/phases/pr/checkpoint/completion-index.js";
import { withholdUnverifiedMeasures } from "@server/core/harness-runtime/phases/running/board/snapshot.js";
import {
  assertRecursiveWorktreeCleanEffect,
  captureRecursiveWorktreeStateEffect,
  defaultSyncGitRunner,
  inspectSyncWorktreeEffect,
  recursiveWorktreeStatesEqual,
  type RecursiveWorktreeState,
  type SyncGitRunner,
} from "./git.js";
import {
  getSyncStateEffect,
  syncActionSpanIdEffect,
  transitionSyncEffect,
} from "./state.js";
import type {
  SyncPrReconciliation,
  SyncPublication,
  SyncState,
} from "./types.js";
import type { SyncEngineContext } from "./engine.js";
import { fromPromise, fromSync, reason, type Rejected, runPromise, runSync } from "@server/core/shared/run";
import { Data, Effect, Exit, Schema } from "effect"

/** A sync publication step was refused or failed: lease, heads, pushes, knowledge intake or the boundary. */
export class SyncPublicationError extends Data.TaggedError("SyncPublicationError")<{ readonly message: string; readonly cause?: unknown }> {}

const publicationError = (message: string, options?: { cause: unknown }) =>
  new SyncPublicationError(options ? { message, cause: options.cause } : { message });

const PushRecordRow = Schema.Struct({
  push_id: Schema.mutableKey(Schema.String),
  sync_id: Schema.mutableKey(Schema.String),
  series_id: Schema.mutableKey(Schema.String),
  branch: Schema.mutableKey(Schema.String),
  remote_name: Schema.mutableKey(Schema.String),
  expected_remote_head: Schema.mutableKey(Schema.NullOr(Schema.String)),
  new_head: Schema.mutableKey(Schema.String),
  revision: Schema.mutableKey(Schema.Number),
  status: Schema.mutableKey(Schema.Literals(["pending", "pushing", "pushed", "failed"])),
  attempt_count: Schema.mutableKey(Schema.Number),
  last_error: Schema.mutableKey(Schema.NullOr(Schema.String)),
  caused_by_event_id: Schema.mutableKey(Schema.String)
})
type PushRecordRow = typeof PushRecordRow.Type

const PlannedPush = Schema.Struct({
  pushId: Schema.mutableKey(Schema.String),
  seriesId: Schema.mutableKey(Schema.String),
  branch: Schema.mutableKey(Schema.String),
  remoteName: Schema.mutableKey(Schema.String),
  expectedRemoteHead: Schema.mutableKey(Schema.NullOr(Schema.String)),
  newHead: Schema.mutableKey(Schema.String)
})
type PlannedPush = typeof PlannedPush.Type

// BoundaryPlan stays a TypeScript type: it uses the imported type JsonObject.
export interface BoundaryPlan {
  newHead: string;
  priorHead: string;
  pushes: PlannedPush[];
  remoteApplicationId?: string;
  resolvedConflicts: string[];
  validationEvidence: JsonObject;
}

// PublicationWorktreeStates stays a TypeScript type: it uses the imported type RecursiveWorktreeState.
interface PublicationWorktreeStates {
  schema_version: 1;
  prior: RecursiveWorktreeState;
  target: RecursiveWorktreeState;
}

export interface SyncPublicationContext extends SyncEngineContext {
  /** Re-read pinned game inputs before accepting publication evidence. */
  verifyConfiguration?: () => void;
  /** Open PR branches live on fork by default; tests/local mirrors may override it. */
  prRemoteName?: string;
  runKnowledgeIntake?: (input: {
    checkoutRoot: string;
    expectedHead: string;
    prNumbers: number[];
  }) => Promise<JsonObject>;
}

// PublishSyncInput stays a TypeScript type: it uses SyncPublicationContext, which stays a TypeScript type.
export interface PublishSyncInput {
  context: SyncPublicationContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
  confirmed: boolean;
  scoreDelta?: number | null;
  actor?: EventActor;
}

// ContinueSyncPublicationInput stays a TypeScript type: it uses SyncPublicationContext, which stays a TypeScript type.
export interface ContinueSyncPublicationInput {
  context: SyncPublicationContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
  scoreDelta?: number | null;
  actor?: EventActor;
}

// PrepareSyncPublicationInput stays a TypeScript type: it uses PublishSyncInput, which stays a TypeScript type.
export interface PrepareSyncPublicationInput extends PublishSyncInput {}

const requiredText = (value: string, label: string) => Effect.gen(function* () {
  const normalized = value.trim();
  if (!normalized) return yield* publicationError(`${label} is required`);
  return normalized;
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableId(prefix: string, ...parts: string[]): string {
  return `${prefix}-${sha256(parts.join("\0")).slice(0, 24)}`;
}

function runner(context: SyncPublicationContext): SyncGitRunner {
  return context.runGit ?? defaultSyncGitRunner;
}

const runGitIn = (context: SyncPublicationContext, cwd: string, args: string[], options?: { check?: boolean; failureHint?: string }) =>
  fromPromise(() => runner(context)(cwd, args, options));

function operationTime(context: SyncPublicationContext): string {
  return context.now?.() ?? currentTime();
}

/**
 * The sync save point's report figures. `held` (the steering completion
 * index) is set only for a game with an active gate: then the raw report is
 * archived under the save point and its measures withhold the held targets.
 * Without it (Melee) the save point references the live report and records
 * only its raw matched-code figure, exactly as before the gate.
 */
function publicationReport(context: SyncPublicationContext, savePointId: string, held?: ReadonlySet<string>): {
  matchedCodePercent: number | null;
  reportPath: string;
  measures?: JsonObject;
} | null {
  const configuredPath = context.game?.reportPath;
  if (!configuredPath) return null;
  const liveReportPath = isAbsolute(configuredPath)
    ? configuredPath
    : resolve(context.harnessWorktreePath, configuredPath);
  if (!held) return legacyPublicationReport(liveReportPath);
  // A retry keeps the first archived raw evidence, even if a later build has
  // replaced the live report. History must never follow that mutable path.
  const artifactDir = resolve(context.stateDir, "save-points", savePointId);
  const reportPath = resolve(artifactDir, "report.json");
  const sourcePath = existsSync(reportPath) ? reportPath : liveReportPath;
  if (!existsSync(sourcePath)) return null;
  let raw: string;
  let report: Record<string, unknown>;
  try {
    raw = readFileSync(sourcePath, "utf8");
    report = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (sourcePath !== reportPath) {
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(reportPath, raw, { flag: "wx" });
  }
  const measures = withholdUnverifiedMeasures(report, held);
  const score = measures.matched_code_percent;
  const matchedCodePercent = typeof score === "number" && Number.isFinite(score) ? score : null;
  return { matchedCodePercent, reportPath, measures: { ...measures } as JsonObject };
}

function legacyPublicationReport(reportPath: string): { matchedCodePercent: number; reportPath: string } | null {
  if (!existsSync(reportPath)) return null;
  try {
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      measures?: { matched_code_percent?: unknown };
    };
    const matchedCodePercent = report.measures?.matched_code_percent;
    if (typeof matchedCodePercent !== "number" || !Number.isFinite(matchedCodePercent)) return null;
    return { matchedCodePercent, reportPath };
  } catch {
    return null;
  }
}

const requireCurrentSync = (context: SyncPublicationContext, syncId: string, expectedRevision?: number) => Effect.gen(function* () {
  const sync = yield* getSyncStateEffect(context.store, syncId);
  if (!sync) return yield* publicationError(`Sync not found: ${syncId}`);
  const harness = yield* getHarnessStateEffect(context.store.db, sync.game_id);
  if (!harness || resolve(harness.source.worktree) !== resolve(context.harnessWorktreePath)) {
    return yield* publicationError(`Sync ${syncId} does not target the canonical harness worktree`);
  }
  if (expectedRevision !== undefined && sync.revision !== expectedRevision) {
    return yield* publicationError(`Stale sync revision ${expectedRevision} for ${syncId}; current revision is ${sync.revision}`);
  }
  return sync;
});

const revalidatePublicationLease = (context: SyncPublicationContext, sync: SyncState) => Effect.gen(function* () {
  const lease = yield* requireLeaseEffect(context.store, context.leaseId, sync.game_id);
  if (lease.kind !== "sync" || lease.workflow_id !== sync.sync_id) {
    return yield* publicationError(`Dispatch lease ${lease.lease_id} does not belong to sync ${sync.sync_id}`);
  }
  if (lease.status === "acquiring" || lease.status === "releasing") {
    return yield* publicationError(`Sync lease ${lease.lease_id} cannot publish while ${lease.status}`);
  }
  return lease;
});

const checkedGit = (
  context: SyncPublicationContext,
  cwd: string,
  args: string[],
  failureHint: string,
) => Effect.gen(function* () {
  const result = yield* runGitIn(context, cwd, args, { check: false });
  if (result.exitCode !== 0) {
    return yield* publicationError(`${failureHint}: ${(result.stderr || result.stdout || "no output").trim()}`);
  }
  return result.stdout.trim();
});

function publicationBlocker(sync: SyncState, code: string, message: string) {
  return {
    code,
    message,
    source_kind: "sync",
    source_id: sync.sync_id,
    recoverable: true,
  } as const;
}

const blockSync = (
  context: SyncPublicationContext,
  sync: SyncState,
  commandId: string,
  code: string,
  message: string,
  actor: EventActor = "runner",
) => Effect.gen(function* () {
  return yield* transitionSyncEffect(context.store, sync.sync_id, {
    actor,
    commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "blocked", blockers: [publicationBlocker(sync, code, message)] },
  });
});

const validationEvidence = (db: Database, sync: SyncState) => Effect.gen(function* () {
  void db;
  if (!sync.validation_evidence) return yield* publicationError(`Sync ${sync.sync_id} has no durable validation evidence`);
  return sync.validation_evidence;
});

const remoteBranchHead = (
  context: SyncPublicationContext,
  remoteName: string,
  branch: string,
) => Effect.gen(function* () {
  const ref = `refs/heads/${branch}`;
  const output = yield* checkedGit(
    context,
    context.harnessWorktreePath,
    ["ls-remote", "--heads", remoteName, ref],
    `Unable to inspect ${remoteName}/${branch}`,
  );
  if (!output) return null;
  const line = output.split(/\r?\n/).find((candidate) => candidate.trim().endsWith(`\t${ref}`));
  return line?.trim().split(/\s+/)[0] ?? null;
});

const plannedPushes = (context: SyncPublicationContext, sync: SyncState) => Effect.gen(function* () {
  if (sync.intake.knowledge_only) return [];
  const remoteName = context.prRemoteName ?? "fork";
  const workspaces = new Map((sync.staging?.pr_workspaces ?? []).map((workspace) => [workspace.series_id, workspace]));
  const pushes: PlannedPush[] = [];
  for (const series of sync.pr_reconciliation) {
    const workspace = workspaces.get(series.series_id);
    if (!workspace?.staging_head) return yield* publicationError(`PR series ${series.series_id} has no reconciled staging head`);
    const expectedRemoteHead = yield* remoteBranchHead(context, remoteName, series.branch);
    if (expectedRemoteHead !== null && expectedRemoteHead !== workspace.source_head) {
      return yield* publicationError(
        `PR series ${series.series_id} moved after reconciliation (${workspace.source_head} -> ${expectedRemoteHead})`,
      );
    }
    pushes.push({
      pushId: stableId("sync-push", sync.sync_id, series.series_id),
      seriesId: series.series_id,
      branch: series.branch,
      remoteName,
      expectedRemoteHead,
      newHead: workspace.staging_head,
    });
  }
  return pushes;
});

const publicationHeads = (context: SyncPublicationContext, sync: SyncState) => Effect.gen(function* () {
  const priorHead = yield* requiredText((yield* getHarnessStateEffect(context.store.db, sync.game_id))?.source.head ?? "", `harness source head for ${sync.game_id}`);
  const newHead = sync.intake.knowledge_only
    ? priorHead
    : yield* requiredText(sync.staging?.staging_head_sha ?? "", `staging head for ${sync.sync_id}`);
  const heads: Pick<BoundaryPlan, "newHead" | "priorHead"> = { newHead, priorHead };
  return heads;
});

const buildBoundaryPlan = (context: SyncPublicationContext, sync: SyncState) => Effect.gen(function* () {
  yield* revalidatePublicationLease(context, sync);
  const { newHead, priorHead } = yield* publicationHeads(context, sync);
  if (!sync.intake.knowledge_only) {
    const staging = yield* inspectSyncWorktreeEffect({ worktreePath: sync.staging!.workspace_path!, runGit: runner(context) });
    if (!staging.exists || staging.head !== newHead || staging.mergeInProgress || staging.status.trim()) {
      return yield* publicationError(`Sync ${sync.sync_id} staging workspace is not the validated clean head ${newHead}`);
    }
  }
  const plan: BoundaryPlan = {
    newHead,
    priorHead,
    pushes: yield* plannedPushes(context, sync),
    ...(sync.intake.knowledge_only ? {} : { remoteApplicationId: stableId("remote-application", sync.sync_id) }),
    resolvedConflicts: [...sync.resolved_conflict_paths].sort(),
    validationEvidence: yield* validationEvidence(context.store.db, sync),
  };
  return plan;
});

const assertSameRecursiveLayout = (prior: RecursiveWorktreeState, target: RecursiveWorktreeState) => Effect.gen(function* () {
  const priorPaths = prior.repositories.map((repository) => repository.path);
  const targetPaths = target.repositories.map((repository) => repository.path);
  if (JSON.stringify(priorPaths) !== JSON.stringify(targetPaths)) {
    return yield* publicationError("Sync publication cannot add or remove initialized submodules at the atomic repoint boundary");
  }
});

const ensureRecursiveTargetObjects = (
  context: SyncPublicationContext,
  prior: RecursiveWorktreeState,
  target: RecursiveWorktreeState,
) => Effect.gen(function* () {
  const priorByPath = new Map(prior.repositories.map((repository) => [repository.path, repository]));
  for (const repository of target.repositories) {
    if (!repository.path || priorByPath.get(repository.path)?.head === repository.head) continue;
    const repositoryPath = resolve(context.harnessWorktreePath, repository.path);
    const available = yield* runGitIn(context, repositoryPath, ["cat-file", "-e", `${repository.head}^{commit}`], { check: false });
    if (available.exitCode === 0) continue;
    yield* checkedGit(
      context,
      repositoryPath,
      ["fetch", "origin", repository.head],
      `Unable to fetch target commit for submodule ${repository.path}`,
    );
    yield* checkedGit(
      context,
      repositoryPath,
      ["cat-file", "-e", `${repository.head}^{commit}`],
      `Target commit is unavailable for submodule ${repository.path}`,
    );
  }
});

const buildPublicationWorktreeStates = (
  context: SyncPublicationContext,
  sync: SyncState,
  plan: BoundaryPlan,
) => Effect.gen(function* () {
  const prior = yield* captureRecursiveWorktreeStateEffect({
    worktreePath: context.harnessWorktreePath,
    runGit: runner(context),
  });
  yield* assertRecursiveWorktreeCleanEffect(prior, "Harness worktree before publication");
  if (prior.root_head !== plan.priorHead) {
    return yield* publicationError(`Harness worktree is at ${prior.root_head}, not durable prior head ${plan.priorHead}`);
  }
  const target = sync.intake.knowledge_only
    ? prior
    : yield* captureRecursiveWorktreeStateEffect({
        worktreePath: sync.staging!.workspace_path!,
        runGit: runner(context),
      });
  yield* assertRecursiveWorktreeCleanEffect(target, "Validated staging worktree");
  if (target.root_head !== plan.newHead) {
    return yield* publicationError(`Validated staging worktree is at ${target.root_head}, not target head ${plan.newHead}`);
  }
  yield* assertSameRecursiveLayout(prior, target);
  yield* ensureRecursiveTargetObjects(context, prior, target);
  const states: PublicationWorktreeStates = { schema_version: 1, prior, target };
  return states;
});

const publicationTargetState = (
  context: SyncPublicationContext,
  sync: SyncState,
  plan: BoundaryPlan,
) => Effect.gen(function* () {
  const target = sync.intake.knowledge_only
    ? yield* captureRecursiveWorktreeStateEffect({ worktreePath: context.harnessWorktreePath, runGit: runner(context) })
    : yield* captureRecursiveWorktreeStateEffect({ worktreePath: sync.staging!.workspace_path!, runGit: runner(context) });
  yield* assertRecursiveWorktreeCleanEffect(target, "Validated staging worktree");
  if (target.root_head !== plan.newHead) {
    return yield* publicationError(`Validated staging worktree is at ${target.root_head}, not target head ${plan.newHead}`);
  }
  return target;
});


const observedUpstream = (context: SyncPublicationContext, sync: SyncState) => Effect.gen(function* () {
  yield* revalidatePublicationLease(context, sync);
  const discovery = yield* fetchUpstreamAndFindMergedPrsEffect(
    { runGit: runner(context) },
    { game: context.game ?? null, repoRoot: context.repoRoot },
    // The discovery step takes a sync lease callback: it runs the Effect check and throws its failure.
    () => runSync(revalidatePublicationLease(context, sync)),
    { upstreamFrom: sync.intake.upstream_from },
  );
  return discovery.afterRef;
});

const insertBoundaryRecords = (
  db: Database,
  sync: SyncState,
  plan: BoundaryPlan,
  boundaryEventId: string,
  occurredAt: string,
) => fromSync(() => {
  if (!sync.intake.knowledge_only) {
    db.query(
      `INSERT INTO game_upstream_anchors (
         game_id, upstream_revision, sync_id, caused_by_event_id, updated_at
       ) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(game_id) DO UPDATE SET
         upstream_revision = excluded.upstream_revision,
         sync_id = excluded.sync_id,
         caused_by_event_id = excluded.caused_by_event_id,
         updated_at = excluded.updated_at`,
    ).run(sync.game_id, sync.intake.upstream_to, sync.sync_id, boundaryEventId, occurredAt);
  }
  const insertPush = db.query(
    `INSERT INTO sync_push_records (
       push_id, sync_id, series_id, branch, remote_name, expected_remote_head,
       new_head, revision, status, attempt_count, caused_by_event_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'pending', 0, ?, ?, ?)`,
  );
  for (const push of plan.pushes) {
    insertPush.run(
      push.pushId,
      sync.sync_id,
      push.seriesId,
      push.branch,
      push.remoteName,
      push.expectedRemoteHead,
      push.newHead,
      boundaryEventId,
      occurredAt,
      occurredAt,
    );
  }
});

export const repointSyncPublicationEffect = (
  context: SyncPublicationContext,
  syncId: string,
) => Effect.gen(function* () {
  const sync = yield* requireCurrentSync(context, syncId);
  const plan = yield* buildBoundaryPlan(context, sync);
  if (sync.intake.knowledge_only) return;
  yield* revalidatePublicationLease(context, sync);
  const worktree = context.harnessWorktreePath;
  yield* fromSync(() => context.verifyConfiguration?.());
  const before = yield* captureRecursiveWorktreeStateEffect({ worktreePath: worktree, runGit: runner(context) });
  const target = yield* publicationTargetState(context, sync, plan);
  if (recursiveWorktreeStatesEqual(before, target)) return;
  yield* assertRecursiveWorktreeCleanEffect(before, "Harness worktree before publication");
  if (before.root_head !== plan.priorHead) {
    return yield* publicationError(`Harness worktree moved outside the sync publication heads: ${worktree}`);
  }
  yield* assertSameRecursiveLayout(before, target);
  yield* ensureRecursiveTargetObjects(context, before, target);
  yield* fromSync(() => context.verifyConfiguration?.());
  yield* checkedGit(
    context,
    worktree,
    ["reset", "--hard", "--recurse-submodules", plan.newHead],
    `Unable to point the harness worktree at ${plan.newHead}`,
  );
  const after = yield* captureRecursiveWorktreeStateEffect({ worktreePath: worktree, runGit: runner(context) });
  if (!recursiveWorktreeStatesEqual(after, target)) {
    return yield* publicationError(`Harness worktree did not settle at recursive published state ${plan.newHead}`);
  }
});

const compensateHarnessHead = (
  context: SyncPublicationContext,
  sync: SyncState,
  plan: Pick<BoundaryPlan, "newHead" | "priorHead">,
) => Effect.gen(function* () {
  if (sync.intake.knowledge_only) return;
  const worktree = context.harnessWorktreePath;
  const before = yield* captureRecursiveWorktreeStateEffect({ worktreePath: worktree, runGit: runner(context) });
  if (before.root_head !== plan.priorHead && before.root_head !== plan.newHead) {
    return yield* publicationError(`Refusing to compensate harness worktree at unexpected head ${before.root_head}`);
  }
  for (const repository of before.repositories) {
    if (repository.local_status) {
      return yield* publicationError(`Refusing to compensate changed publication repository ${repository.path || "."}`);
    }
  }
  yield* revalidatePublicationLease(context, sync);
  yield* checkedGit(
    context,
    worktree,
    ["reset", "--hard", "--recurse-submodules", plan.priorHead],
    `Unable to compensate publication to ${plan.priorHead}`,
  );
  const after = yield* captureRecursiveWorktreeStateEffect({ worktreePath: worktree, runGit: runner(context) });
  yield* assertRecursiveWorktreeCleanEffect(after, "Compensated harness worktree");
  if (after.root_head !== plan.priorHead) return yield* publicationError(`Harness compensation did not restore ${plan.priorHead}`);
});

const recordHarnessPublication = (
  context: SyncPublicationContext, sync: SyncState, plan: BoundaryPlan,
  eventId: string, commandId: string, occurredAt: string,
  scoreDelta: number | null | undefined, actor: EventActor,
) => Effect.gen(function* () {
  const db = context.store.db;
  const harness = yield* getHarnessStateEffect(db, sync.game_id);
  if (!harness || harness.source.head !== plan.priorHead) {
    return yield* publicationError(`Harness prior head does not match Sync ${sync.sync_id}`);
  }
  if (resolve(harness.source.worktree) !== resolve(context.harnessWorktreePath)) {
    return yield* publicationError(`Sync ${sync.sync_id} does not target the canonical harness worktree`);
  }
  const evidence: JsonObject = {
    remote_application_id: plan.remoteApplicationId ?? null,
    prior_head: plan.priorHead, new_head: plan.newHead,
    resolved_conflicts: plan.resolvedConflicts, score_delta: scoreDelta ?? null,
    validation_evidence: plan.validationEvidence,
  };
  yield* transitionHarnessStateEffect(db, {
    gameId: sync.game_id, expectedRevision: harness.identity.revision,
    commandId: `${commandId}:source-publication`, now: occurredAt,
    patch: { source: { head: plan.newHead,
      ...(sync.intake.knowledge_only ? {} : { upstream_revision: sync.intake.upstream_to }) },
      history: { sync_id: sync.sync_id } },
    ...(plan.remoteApplicationId ? { boundary: {
      eventId, kind: "remote_application" as const, outcome: "source_published",
      runId: harness.history.run_id, syncId: sync.sync_id, evidence,
    } } : {}),
  });
  if (!plan.remoteApplicationId || !harness.history.run_id) return;
  const runId = harness.history.run_id;
  const remoteApplicationId = plan.remoteApplicationId;
  const run = yield* fromSync(() => db.query("SELECT id, game_id, revision, trace_id, remote_application_ids_json FROM runs WHERE id = ?")
    .get(runId) as { id: string; game_id: string; revision: number; trace_id: string | null; remote_application_ids_json: string } | null);
  if (!run || run.game_id !== sync.game_id) return yield* publicationError(`Harness active run does not belong to ${sync.game_id}`);
  const ids = yield* fromSync((): unknown => JSON.parse(run.remote_application_ids_json));
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string") || ids.includes(remoteApplicationId)) {
    return yield* publicationError(`Invalid remote application history for ${run.id}`);
  }
  const event = yield* appendGameEventEffect(db, {
    actor, causationId: eventId, correlationId: run.id, eventType: "run.remote_applied",
    occurredAt, payload: { remote_application_id: remoteApplicationId, prior_head: plan.priorHead,
      new_head: plan.newHead, resolved_conflicts: plan.resolvedConflicts, score_delta: scoreDelta ?? null }, gameId: sync.game_id,
    ...eventSpan(yield* syncActionSpanIdEffect(commandId)), subjectId: run.id, subjectKind: "run", traceId: run.trace_id?.trim() || sync.trace_id,
  });
  const accepted = yield* fromSync(() => casRunEnvelope(db, { eventId: event.eventId, expectedRevision: run.revision,
    headRevision: plan.newHead, remoteApplicationIdsJson: JSON.stringify([...ids, remoteApplicationId]), runId: run.id }));
  if (!accepted) {
    return yield* publicationError(`Stale run revision ${run.revision} for ${run.id}`);
  }
});

const durableBoundary = (
  context: SyncPublicationContext,
  sync: SyncState,
  plan: BoundaryPlan,
  knowledgeIntake: JsonObject,
  commandId: string,
  scoreDelta: number | null | undefined,
  actor: EventActor = "operator",
) =>
  // One BEGIN IMMEDIATE transaction: the boundary event, the harness publication and the push records commit together.
  immediateTransactionEffect(context.store.db, Effect.gen(function* () {
    const publication: SyncPublication = {
      ...(plan.remoteApplicationId ? { remote_application_id: plan.remoteApplicationId } : {}),
      prior_head: plan.priorHead,
      new_head: plan.newHead,
      knowledge_intake: knowledgeIntake,
    };
    const boundary = yield* transitionSyncEffect(context.store, sync.sync_id, {
      actor,
      causationId: sync.caused_by_event_id,
      commandId,
      correlationId: sync.sync_id,
      eventType: "sync.boundary_published",
      expectedRevision: sync.revision,
      patch: { publication },
      payload: {
        upstream_revision: sync.intake.upstream_to,
        knowledge_intake: knowledgeIntake,
        validation_evidence: plan.validationEvidence,
      },
    });
    const occurredAt = operationTime(context);
    yield* recordHarnessPublication(context, sync, plan, boundary.caused_by_event_id, commandId, occurredAt, scoreDelta, actor);
    yield* insertBoundaryRecords(context.store.db, sync, plan, boundary.caused_by_event_id, occurredAt);
    return boundary;
  }));

const mergedPrNumbers = (sync: SyncState) => Effect.gen(function* () {
  const numbers: number[] = [];
  for (const value of sync.intake.merged_pr_ids) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return yield* publicationError(`Sync ${sync.sync_id} has invalid merged PR number: ${value}`);
    }
    numbers.push(parsed);
  }
  return numbers;
});

const runPublicationKnowledgeIntake = (
  context: SyncPublicationContext,
  sync: SyncState,
  plan: BoundaryPlan,
) => Effect.gen(function* () {
  const runKnowledgeIntake = context.runKnowledgeIntake;
  if (!runKnowledgeIntake) {
    return yield* publicationError(`Sync ${sync.sync_id} cannot publish without a V2 knowledge intake callback`);
  }
  const fullHead = yield* checkedGit(
    context,
    context.harnessWorktreePath,
    ["rev-parse", "HEAD"],
    "Unable to verify the harness worktree before V2 knowledge intake",
  );
  if (fullHead !== plan.newHead) {
    return yield* publicationError(`Harness worktree is at ${fullHead}, not publication head ${plan.newHead}`);
  }
  const expectedHead = yield* checkedGit(
    context,
    context.harnessWorktreePath,
    ["rev-parse", "--short", "HEAD"],
    "Unable to derive the V2 knowledge intake report revision",
  );
  const prNumbers = sync.intake.knowledge_only ? [] : yield* mergedPrNumbers(sync);
  return yield* fromPromise(() => runKnowledgeIntake({
    checkoutRoot: context.harnessWorktreePath,
    expectedHead,
    prNumbers,
  }));
});

export const commitSyncPublicationBoundaryEffect = (input: {
  context: SyncPublicationContext;
  syncId: string;
  expectedRevision: number;
  commandId: string;
  scoreDelta?: number | null | undefined;
  actor?: EventActor | undefined;
}) => Effect.gen(function* () {
  const sync = yield* requireCurrentSync(input.context, input.syncId, input.expectedRevision);
  if (sync.status !== "publishing" || sync.publication) {
    return yield* publicationError(`Sync ${sync.sync_id} is not a raw publishing boundary`);
  }
  const plan = yield* buildBoundaryPlan(input.context, sync);
  const observed = yield* captureRecursiveWorktreeStateEffect({
    worktreePath: input.context.harnessWorktreePath,
    runGit: runner(input.context),
  });
  const target = yield* publicationTargetState(input.context, sync, plan);
  if (!recursiveWorktreeStatesEqual(observed, target)) {
    return yield* publicationError(`Harness worktree is not at recursive publication head ${plan.newHead}`);
  }
  yield* fromSync(() => input.context.verifyConfiguration?.());
  const knowledgeIntake = yield* runPublicationKnowledgeIntake(input.context, sync, plan);
  yield* fromSync(() => input.context.verifyConfiguration?.());
  return yield* durableBoundary(
    input.context,
    sync,
    plan,
    knowledgeIntake,
    input.commandId,
    input.scoreDelta,
    input.actor,
  );
});

const selectPushRecords = (db: Database, syncId: string) => fromSync(() => db
  .query("SELECT * FROM sync_push_records WHERE sync_id = ? ORDER BY series_id")
  .all(syncId) as PushRecordRow[]);

const transitionPushRecord = (
  context: SyncPublicationContext,
  sync: SyncState,
  row: PushRecordRow,
  next: PushRecordRow["status"],
  commandId: string,
  lastError?: string | null,
  actor: EventActor = "runner",
  causationId?: string,
) =>
  // One BEGIN IMMEDIATE transaction (it joins an open one): the push event and the push row move together.
  immediateTransactionEffect(context.store.db, Effect.gen(function* () {
    const current = yield* fromSync(() => context.store.db.query("SELECT * FROM sync_push_records WHERE push_id = ?").get(row.push_id) as
      | PushRecordRow
      | null);
    if (!current) return yield* publicationError(`Sync push record disappeared: ${row.push_id}`);
    if (current.revision !== row.revision || current.status !== row.status) {
      return yield* publicationError(`Stale sync push revision ${row.revision} for ${row.push_id}`);
    }
    const allowed =
      ((current.status === "pending" || current.status === "failed") && next === "pushing") ||
      (current.status === "pushing" && (next === "pushed" || next === "failed"));
    if (!allowed) return yield* publicationError(`Invalid sync push transition ${current.status} -> ${next}`);
    const occurredAt = operationTime(context);
    const event = yield* appendGameEventEffect(context.store.db, {
      actor,
      causationId: causationId ?? current.caused_by_event_id,
      correlationId: sync.sync_id,
      eventType: next === "pushing" ? "sync.pr_push_started" : next === "pushed" ? "sync.pr_push_succeeded" : "sync.pr_push_failed",
      occurredAt,
      payload: {
        from_status: current.status,
        to_status: next,
        series_id: current.series_id,
        branch: current.branch,
        remote_name: current.remote_name,
        new_head: current.new_head,
        attempt: current.attempt_count + (next === "pushing" ? 1 : 0),
        ...(lastError ? { error: lastError } : {}),
      },
      gameId: sync.game_id,
      ...eventSpan(yield* syncActionSpanIdEffect(commandId)),
      subjectId: current.push_id,
      subjectKind: "sync_push",
      traceId: sync.trace_id,
    });
    const result = yield* fromSync(() => context.store.db
      .query(
        `UPDATE sync_push_records SET
           revision = ?, status = ?, attempt_count = ?, last_error = ?, caused_by_event_id = ?,
           updated_at = ?, pushed_at = ?
         WHERE push_id = ? AND revision = ? AND status = ?`,
      )
      .run(
        current.revision + 1,
        next,
        current.attempt_count + (next === "pushing" ? 1 : 0),
        lastError ?? null,
        event.eventId,
        occurredAt,
        next === "pushed" ? occurredAt : null,
        current.push_id,
        current.revision,
        current.status,
      ));
    if (result.changes !== 1) return yield* publicationError(`Stale sync push revision ${current.revision} for ${current.push_id}`);
    return yield* fromSync(() => context.store.db.query("SELECT * FROM sync_push_records WHERE push_id = ?").get(current.push_id) as PushRecordRow);
  }));

/** Durable seam used by crash recovery/tests before the network push begins. */
export const startSyncPublicationPushEffect = (input: {
  context: SyncPublicationContext;
  syncId: string;
  seriesId: string;
  commandId: string;
  actor?: EventActor;
}) => Effect.gen(function* () {
  const sync = yield* requireCurrentSync(input.context, input.syncId);
  if (sync.status !== "publishing" || !sync.publication) {
    return yield* publicationError(`Sync ${sync.sync_id} has no committed boundary for PR pushes`);
  }
  const row = (yield* selectPushRecords(input.context.store.db, sync.sync_id))
    .find((candidate) => candidate.series_id === input.seriesId);
  if (!row) return yield* publicationError(`Sync ${sync.sync_id} has no push record for ${input.seriesId}`);
  if (row.status === "pushing" || row.status === "pushed") return;
  yield* transitionPushRecord(input.context, sync, row, "pushing", input.commandId, undefined, input.actor);
});

const executePush = (
  context: SyncPublicationContext,
  sync: SyncState,
  initial: PushRecordRow,
  commandId: string,
  actor: EventActor,
  causationId?: string,
) => Effect.gen(function* () {
  if (initial.status === "pushed") return initial;
  const row = initial.status === "pushing"
    ? initial
    : yield* transitionPushRecord(context, sync, initial, "pushing", commandId, undefined, actor, causationId);
  const push = Effect.gen(function* () {
    yield* revalidatePublicationLease(context, sync);
    const currentRemoteHead = yield* remoteBranchHead(context, row.remote_name, row.branch);
    if (currentRemoteHead !== row.new_head) {
      if (currentRemoteHead !== row.expected_remote_head) {
        return yield* publicationError(
          `PR branch ${row.remote_name}/${row.branch} moved before push (${row.expected_remote_head ?? "absent"} -> ${currentRemoteHead ?? "absent"})`,
        );
      }
      const ref = `refs/heads/${row.branch}`;
      yield* checkedGit(
        context,
        context.harnessWorktreePath,
        [
          "push",
          `--force-with-lease=${ref}:${row.expected_remote_head ?? ""}`,
          row.remote_name,
          `${row.new_head}:${ref}`,
        ],
        `Unable to push reconciled PR series ${row.series_id}`,
      );
    }
    return yield* transitionPushRecord(context, sync, row, "pushed", commandId, undefined, actor);
  });
  // A failed push is recorded (push row failed, sync blocked) in one transaction, then fails, as the catch clause did.
  return yield* push.pipe(Effect.catchCause((cause) => Effect.gen(function* () {
    const error = reason(cause);
    const message = error instanceof Error ? error.message : String(error);
    yield* immediateTransactionEffect(context.store.db, Effect.gen(function* () {
      yield* transitionPushRecord(context, sync, row, "failed", commandId, message, actor);
      const currentSync = yield* requireCurrentSync(context, sync.sync_id);
      if (currentSync.status !== "publishing") {
        return yield* publicationError(`Sync ${sync.sync_id} left publishing while recording push failure`);
      }
      yield* blockSync(
        context,
        currentSync,
        commandId,
        "pr_push_failed",
        message,
        actor,
      );
    }));
    return yield* publicationError(`Sync PR push failed: ${message}`, { cause: error });
  })));
});

/**
 * The sole post-publication anchor. Its deterministic id is derived from the
 * remote application, and its commit is the durable publication head rather
 * than a subsequently observed live HEAD.
 */
const anchorPublishedRemoteApplication = (
  context: SyncPublicationContext,
  sync: SyncState,
  commandId: string,
  actor: EventActor,
  held?: ReadonlySet<string>,
) => Effect.gen(function* () {
  const publication = sync.publication;
  const remoteApplicationId = publication?.remote_application_id;
  if (!publication || !remoteApplicationId) return;
  const savePointId = stableId("save-point", remoteApplicationId);
  const existingSavePoint = yield* fromSync(() => context.store.db
    .query("SELECT commit_sha, payload_json FROM save_points WHERE id = ?")
    .get(savePointId) as { commit_sha: string | null; payload_json: string } | null);
  const existingTimeline = yield* fromSync(() => context.store.db.query("SELECT payload_json FROM harness_timeline_entries WHERE game_id = ? AND event_id = ? AND kind = 'save_point'")
    .get(sync.game_id, savePointId) as { payload_json: string } | null);
  if (existingSavePoint || existingTimeline) {
    if (!existingSavePoint || !existingTimeline || existingSavePoint.commit_sha !== publication.new_head) {
      return yield* publicationError(`Sync publication save-point ${savePointId} is only partially or incorrectly anchored`);
    }
    const payload = yield* fromSync(() => JSON.parse(existingSavePoint.payload_json) as Record<string, unknown>);
    if (payload.remote_application_id !== remoteApplicationId || payload.anchor_revision !== publication.new_head) {
      return yield* publicationError(`Sync publication save-point ${savePointId} does not match ${remoteApplicationId}`);
    }
    return;
  }
  const campaign = yield* ensureCampaignEffect(context.store, {
    gameId: sync.game_id,
    baseRef: context.game?.baseRef ?? "origin/master",
  });
  const at = operationTime(context);
  const report = yield* fromSync(() => publicationReport(context, savePointId, held));
  const payload: JsonObject = {
    remote_application_id: remoteApplicationId,
    sync_id: sync.sync_id,
    anchor_revision: publication.new_head,
    commit_reason: "sync_publication",
    ...(report ? {
      matched_code_percent: report.matchedCodePercent,
      report_path: report.reportPath,
      ...(report.measures ? { measures: report.measures } : {}),
    } : {}),
  };
  const runId = (yield* getHarnessStateEffect(context.store.db, sync.game_id))?.history.run_id ?? null;
  yield* fromSync(() => context.store.db.query(
    `INSERT INTO save_points (
       id, campaign_id, run_id, trigger_kind, label, commit_sha, base_ref,
       base_sha, worktree_dirty, committed, matched_code_percent, report_path,
       payload_json, created_at
     ) VALUES (?, ?, ?, 'sync', ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
  ).run(
    savePointId,
    campaign.id,
    runId,
    `sync ${remoteApplicationId}`,
    publication.new_head,
    context.game?.baseRef ?? "origin/master",
    sync.intake.upstream_to,
    report?.matchedCodePercent ?? null,
    report?.reportPath ?? null,
    JSON.stringify(payload),
    at,
  ));
  const harness = yield* getHarnessStateEffect(context.store.db, sync.game_id);
  if (!harness || harness.source.head !== publication.new_head) return yield* publicationError(`Harness moved before save point ${savePointId}`);
  yield* transitionHarnessStateEffect(context.store.db, {
    gameId: sync.game_id, expectedRevision: harness.identity.revision,
    commandId: `${commandId}:save-point`, now: at,
    patch: { history: { save_point_id: savePointId } },
    boundary: { eventId: savePointId, kind: "save_point", outcome: "anchored",
      runId: harness.history.run_id, syncId: sync.sync_id,
      evidence: { ...payload, save_point_id: savePointId, anchored_commit: publication.new_head, artifact_paths: [] } },
  });
});

const finalizePublication = (
  context: SyncPublicationContext,
  sync: SyncState,
  commandId: string,
  actor: EventActor,
  causationId?: string,
) => Effect.gen(function* () {
  // Read before the transaction (it runs git), as before; the transaction body stays sync.
  const held = yield* steeringCompletionIndexEffect(context.store, {
    gameId: sync.game_id, steeringGate: context.game?.steeringGate ?? null,
  }, context.harnessWorktreePath);
  return yield* immediateTransactionEffect(context.store.db, Effect.gen(function* () {
    const current = yield* requireCurrentSync(context, sync.sync_id);
    if (current.status !== "publishing" || !current.publication) {
      return yield* publicationError(`Sync ${current.sync_id} has no durable publishing boundary to finalize`);
    }
    const records = yield* selectPushRecords(context.store.db, current.sync_id);
    const incomplete = records.filter((record) => record.status !== "pushed");
    if (incomplete.length > 0) {
      return yield* publicationError(`Sync ${current.sync_id} still has incomplete PR pushes: ${incomplete.map((row) => row.series_id).join(", ")}`);
    }
    if (records.length !== current.pr_reconciliation.length) {
      return yield* publicationError(
        `Sync ${current.sync_id} has ${records.length} push records for ${current.pr_reconciliation.length} reconciled PR series`,
      );
    }
    const lease = yield* requireLeaseEffect(context.store, context.leaseId, current.game_id);
    if (lease.requested_handoff) {
      return yield* publicationError(`Sync lease ${lease.lease_id} cannot auto-handoff after publication`);
    }
    yield* anchorPublishedRemoteApplication(context, current, commandId, actor, held);
    const prReconciliation: SyncPrReconciliation[] = current.pr_reconciliation.map((entry) => ({ ...entry, pushed: true }));
    const published = yield* transitionSyncEffect(context.store, current.sync_id, {
      actor,
      causationId: causationId ?? records.at(-1)?.caused_by_event_id ?? current.caused_by_event_id,
      commandId,
      correlationId: current.sync_id,
      eventType: "sync.published",
      expectedRevision: current.revision,
      patch: { status: "published", blockers: [], prReconciliation },
    });
    yield* releaseDispatchDetailedEffect(context.store, {
      actor,
      causationId: published.caused_by_event_id,
      commandId,
      correlationId: current.sync_id,
      leaseId: context.leaseId,
      gameId: current.game_id,
      spanId: yield* syncActionSpanIdEffect(commandId),
      now: operationTime(context),
    });
    return published;
  }));
});

/** What a publication run can fail with; named because continuePublishing and crash reconciliation call each other. */
type ContinuePublishingError =
  | SyncPublicationError
  | Rejected
  | Effect.Error<ReturnType<typeof repointSyncPublicationEffect>>
  | Effect.Error<ReturnType<typeof commitSyncPublicationBoundaryEffect>>
  | Effect.Error<ReturnType<typeof executePush>>
  | Effect.Error<ReturnType<typeof finalizePublication>>;

const continuePublishing = (
  input: ContinueSyncPublicationInput,
  initial: SyncState,
): Effect.Effect<SyncState, ContinuePublishingError> => Effect.gen(function* () {
  const actor = input.actor ?? "runner";
  let sync = initial;
  if (!sync.publication) {
    const raw = sync;
    const boundary = yield* Effect.exit(Effect.gen(function* () {
      yield* fromSync(() => input.context.verifyConfiguration?.());
      yield* repointSyncPublicationEffect(input.context, raw.sync_id);
      return yield* commitSyncPublicationBoundaryEffect({
        context: input.context,
        syncId: raw.sync_id,
        expectedRevision: raw.revision,
        commandId: input.commandId,
        scoreDelta: input.scoreDelta,
        actor,
      });
    }));
    if (Exit.isFailure(boundary)) {
      // A failed boundary runs crash reconciliation; its failure is folded into the message, as the nested catch did.
      const error = reason(boundary.cause);
      const message = error instanceof Error ? error.message : String(error);
      let detail = message;
      const recovery = yield* Effect.exit(reconcileInterruptedSyncPublicationEffect({
        context: input.context,
        syncId: raw.sync_id,
        commandId: input.commandId,
        actor,
      }));
      if (Exit.isSuccess(recovery)) {
        if (recovery.value.status !== "blocked") return recovery.value;
      } else {
        const recoveryError = reason(recovery.cause);
        detail = `${message}; crash reconciliation failed: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`;
      }
      return yield* publicationError(`Sync publication boundary failed: ${detail}`, { cause: error });
    }
    sync = boundary.value;
  }
  let causationId = sync.caused_by_event_id;
  for (const push of yield* selectPushRecords(input.context.store.db, sync.sync_id)) {
    yield* fromSync(() => input.context.verifyConfiguration?.());
    const accepted = yield* executePush(input.context, sync, push, input.commandId, actor, causationId);
    causationId = accepted.caused_by_event_id;
  }
  yield* fromSync(() => input.context.verifyConfiguration?.());
  return yield* finalizePublication(input.context, sync, input.commandId, actor, causationId);
});

/** Confirms the publication preflight before validated -> publishing. */
export const prepareSyncPublicationEffect = (input: PrepareSyncPublicationInput) => Effect.gen(function* () {
  if (input.confirmed !== true) return yield* publicationError("sync.publish requires explicit confirmation");
  const sync = yield* requireCurrentSync(input.context, input.syncId, input.expectedRevision);
  const actor = input.actor ?? "operator";
  if (sync.status !== "validated") {
    return yield* publicationError(`sync.publish requires validated status; ${sync.sync_id} is ${sync.status}`);
  }
  // The preflight: a blocked sync when upstream moved, else null to go on publishing.
  const preflight = yield* Effect.exit(Effect.gen(function* () {
    yield* fromSync(() => input.context.verifyConfiguration?.());
    if (!input.context.runKnowledgeIntake) {
      return yield* publicationError(`Sync ${sync.sync_id} cannot publish without a V2 knowledge intake callback`);
    }
    const plan = yield* buildBoundaryPlan(input.context, sync);
    const observed = yield* observedUpstream(input.context, sync);
    if (observed !== sync.intake.upstream_to) {
      return yield* blockSync(
        input.context,
        sync,
        input.commandId,
        "upstream_moved_after_validation",
        `Validated ${sync.intake.upstream_to}, but upstream is now ${observed}`,
        actor,
      );
    }
    yield* buildPublicationWorktreeStates(input.context, sync, plan);
    yield* fromSync(() => input.context.verifyConfiguration?.());
    return null;
  }));
  if (Exit.isFailure(preflight)) {
    // A failed preflight blocks the sync, then fails with the reason, as the catch clause did.
    const error = reason(preflight.cause);
    const message = error instanceof Error ? error.message : String(error);
    yield* blockSync(input.context, sync, input.commandId, "publication_preflight_failed", message, actor);
    return yield* publicationError(`Sync publication preflight failed: ${message}`, { cause: error });
  }
  if (preflight.value) return preflight.value;
  return yield* immediateTransactionEffect(input.context.store.db, transitionSyncEffect(input.context.store, sync.sync_id, {
    actor,
    commandId: input.commandId,
    correlationId: sync.sync_id,
    expectedRevision: sync.revision,
    patch: { status: "publishing", blockers: [] },
  }));
});

/**
 * Fresh-process reconciliation for raw or boundary-committed publishing.
 * Raw state restores the durable prior head and blocks. Committed state moves
 * forward through pushes and finalization.
 */
export const reconcileInterruptedSyncPublicationEffect = (input: {
  context: SyncPublicationContext;
  syncId: string;
  commandId: string;
  actor?: EventActor;
}) => Effect.gen(function* () {
  const sync = yield* requireCurrentSync(input.context, input.syncId);
  if (sync.status !== "publishing") {
    return yield* publicationError(`Sync ${sync.sync_id} is ${sync.status}; publishing reconciliation is not applicable`);
  }
  if (sync.publication) {
    const boundaryEvent = yield* fromSync(() => input.context.store.db.query(
      `SELECT event_id FROM game_events
       WHERE subject_kind = 'sync_workflow' AND subject_id = ?
         AND event_type = 'sync.boundary_published'
       ORDER BY sequence DESC LIMIT 1`,
    ).get(sync.sync_id) as { event_id: string } | null);
    if (!boundaryEvent) {
      return yield* publicationError(`Sync ${sync.sync_id} has a publication without a canonical boundary event`);
    }
    return yield* continuePublishing({
      context: input.context,
      syncId: sync.sync_id,
      expectedRevision: sync.revision,
      commandId: input.commandId,
      actor: input.actor ?? "runner",
    }, sync);
  }
  yield* compensateHarnessHead(input.context, sync, yield* publicationHeads(input.context, sync));
  const current = yield* requireCurrentSync(input.context, sync.sync_id);
  return yield* blockSync(
    input.context,
    current,
    input.commandId,
    "publication_interrupted",
    "Publication stopped before the durable boundary; the exact recursive harness state was restored",
    input.actor ?? "runner",
  );
});

/** Confirm-gated operator entry point. Valid only from the validated resting state. */
export const publishSyncEffect = (input: PublishSyncInput) => Effect.gen(function* () {
  const action = { ...input, actor: input.actor ?? "operator" };
  const prepared = yield* prepareSyncPublicationEffect(action);
  if (prepared.status !== "publishing") return prepared;
  return yield* continuePublishing({ ...action, expectedRevision: prepared.revision }, prepared);
});

/** Resumes a recovered/crashed publication while the durable status is publishing. */
export const continueSyncPublicationEffect = (input: ContinueSyncPublicationInput) => Effect.gen(function* () {
  const sync = yield* requireCurrentSync(input.context, input.syncId, input.expectedRevision);
  if (sync.status !== "publishing") {
    return yield* publicationError(`continueSyncPublication requires publishing status; ${sync.sync_id} is ${sync.status}`);
  }
  return yield* continuePublishing(input, sync);
});

// The Promise and sync facades: each runs its Effect form once, for callers that are not Effects.

export async function repointSyncPublication(context: SyncPublicationContext, syncId: string): Promise<void> {
  return runPromise(repointSyncPublicationEffect(context, syncId));
}

export async function commitSyncPublicationBoundary(
  input: Parameters<typeof commitSyncPublicationBoundaryEffect>[0],
): Promise<SyncState> {
  return runPromise(commitSyncPublicationBoundaryEffect(input));
}

/** Durable seam used by crash recovery/tests before the network push begins. */
export function startSyncPublicationPush(input: Parameters<typeof startSyncPublicationPushEffect>[0]): void {
  runSync(startSyncPublicationPushEffect(input));
}

/** Confirms the publication preflight before validated -> publishing. */
export async function prepareSyncPublication(input: PrepareSyncPublicationInput): Promise<SyncState> {
  return runPromise(prepareSyncPublicationEffect(input));
}

/**
 * Fresh-process reconciliation for raw or boundary-committed publishing.
 * Raw state restores the durable prior head and blocks. Committed state moves
 * forward through pushes and finalization.
 */
export async function reconcileInterruptedSyncPublication(
  input: Parameters<typeof reconcileInterruptedSyncPublicationEffect>[0],
): Promise<SyncState> {
  return runPromise(reconcileInterruptedSyncPublicationEffect(input));
}

/** Confirm-gated operator entry point. Valid only from the validated resting state. */
export async function publishSync(input: PublishSyncInput): Promise<SyncState> {
  return runPromise(publishSyncEffect(input));
}

/** Resumes a recovered/crashed publication while the durable status is publishing. */
export async function continueSyncPublication(input: ContinueSyncPublicationInput): Promise<SyncState> {
  return runPromise(continueSyncPublicationEffect(input));
}
