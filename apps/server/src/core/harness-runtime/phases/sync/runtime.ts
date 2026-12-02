import { gameConfigurationRevision } from "@server/core/game-registry/config-revision.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { immediateTransactionEffect, openState, type StateStore } from "@server/core/orchestrator-state";
import {
  getDispatchState,
  getDispatchStateEffect,
  initializeDispatchStateEffect,
  requestDispatchEffect,
  type Blocker,
} from "@server/core/harness-state";
import type { JsonObject } from "@server/core/harness-state/events.js";
import { getRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { fetchUpstreamAndFindMergedPrsEffect } from "@server/core/harness-runtime/phases/sync/upstream.js";
import { getHarnessStateEffect, initializeHarnessStateEffect, transitionHarnessStateEffect } from "@server/core/harness-state/state.js";
import { runGameSourcePipeline } from "@server/core/knowledge-v2/ingest/game-sources.js";
import { extractEntities } from "@server/core/knowledge-v2/ingest/entities.js";
import { openKnowledgeStore } from "@server/core/knowledge-v2/storage/store.js";
import {
  runKnowledgeIntake,
} from "@server/core/knowledge-v2/ingest/harness-intake.js";
import { forceReportRun, reportRunOptionsForGame } from "@server/core/validation/report/index.js";
import type { ResolvedGame } from "@server/core/game-registry";
import type { SyncMergePolicy } from "@server/core/game-registry/runtime-options.js";
import type { CliResult } from "@server/infrastructure/shell/ui-command-runner";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import { fromPromise, fromSync, reason, runPromise, runSync } from "@server/core/shared/run";
import { Data, Effect, Exit, Schema } from "effect";
import { activateAcquiredSyncEffect } from "./activation.js";
import { createSyncTraceEmitter, type SubmitSyncWorkflowEvent } from "./trace.js";
import { refreshDiscordMirror } from "./discord.js";
import {
  cancelSyncEffect,
  getSyncBlockedOriginStatus,
  getNonTerminalSyncForGame,
  getSyncState,
  markSyncRecoveryRequiredEffect,
  publishSyncEffect,
  reconcileInterruptedSyncPublicationEffect,
  reconcileSyncEffect,
  recoverSyncEffect,
  resolveSyncConflictEffect,
  refreshSyncUpstreamObservationEffect,
  validateKnowledgeOnlySyncEffect,
  validateSyncEffect,
  continueSyncPublicationEffect,
  type SyncEngineContext,
  type SyncPublicationContext,
  type SyncStagingProgress,
  type SyncState,
  type SyncValidationResult,
} from "./index.js";
import {
  getNonTerminalSyncForGameEffect,
  getSyncStateEffect,
  recordSyncRequestedEffect,
  syncActionSpanIdEffect,
} from "./state.js";

export const SyncActionId = Schema.Literals(["sync.start", "sync.resolve_conflict", "sync.publish", "sync.cancel", "sync.recover"])
export type SyncActionId = typeof SyncActionId.Type

// SyncActionProjection stays a TypeScript type: it uses the imported type Blocker.
export interface SyncActionProjection {
  action_id: SyncActionId;
  subject_kind: "sync";
  subject_id: string;
  enabled: boolean;
  blocked_by: Blocker[];
  expected_transition: string;
  confirmation_required: boolean;
}

// SyncRuntimeGameContext stays a TypeScript type: it uses the imported type ResolvedGame.
export interface SyncRuntimeGameContext {
  graphDbPath: string;
  game: ResolvedGame | null;
  repoRoot: string;
  stateDir: string;
}

export interface SyncRuntimeDeps {
  hasActiveProcess?: (stateDir: string) => { active: boolean };
  now?: () => Date | number | string;
  packageRoot: string;
  mergePolicy?: SyncMergePolicy;
  resolveDashboardGame: (
    input: Record<string, unknown>,
    options: { useDefaultGame?: boolean },
  ) => SyncRuntimeGameContext;
  runGit: (
    repoRoot: string,
    args: string[],
    options?: { check?: boolean; failureHint?: string },
  ) => Promise<CliResult>;
  stopManaged: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /**
   * Optional kernel workflow-trace writer. Absent in tests and CLI contexts,
   * where sync behaves exactly as it did before the trace existed.
   */
  submitWorkflowEvent?: SubmitSyncWorkflowEvent<SyncRuntimeGameContext>;
  sourceRoot: (sourceId: string) => string;
  refreshDiscordMirror?: typeof refreshDiscordMirror;
  forceReportRun?: typeof forceReportRun;
  runKnowledgeIntake?: typeof runKnowledgeIntake;
  runGameSourcePipeline?: typeof runGameSourcePipeline;
  extractEntities?: typeof extractEntities;
  withOperation?: <T>(name: string, label: string, stepNames: string[], fn: () => Promise<T>) => Promise<T>;
  validate?: (
    worktreePath: string,
    context: SyncEngineContext,
    staging: SyncStagingProgress,
  ) => Promise<SyncValidationResult>;
}

/** A sync runtime request was refused: bad input, missing game or harness, or a lease it does not own. */
export class SyncRuntimeError extends Data.TaggedError("SyncRuntimeError")<{ readonly message: string; readonly cause?: unknown }> {}

const runtimeError = (message: string, options?: { cause: unknown }) =>
  new SyncRuntimeError(options ? { message, cause: options.cause } : { message });

const syncMergePolicy = (
  body: Record<string, unknown>,
  deps: SyncRuntimeDeps,
  sync?: SyncState | null,
) => {
  const value = body.mergePolicy ?? sync?.staging?.merge_policy ?? deps.mergePolicy ?? "score";
  return value === "score" || value === "theirs"
    ? Effect.succeed<SyncMergePolicy>(value)
    : Effect.fail(runtimeError("mergePolicy must be one of: score, theirs"));
};

// SyncStartDecision stays a TypeScript type: it uses the imported type SyncState.
export interface SyncStartDecision {
  queued: boolean;
  run_stopping: boolean;
  lease_id: string | null;
  sync: SyncState;
}

/** The sync action's projection is disabled; `action.blocked_by` says why. */
export class SyncActionBlockedError extends Data.TaggedError("SyncActionBlockedError")<{
  readonly action: SyncActionProjection;
  readonly message: string;
}> {}

const syncActionBlocked = (action: SyncActionProjection) =>
  new SyncActionBlockedError({
    action,
    message: `${action.action_id} is blocked: ${action.blocked_by.map((blocker) => blocker.message).join("; ")}`,
  });

/** A sync phase failed and the sync now rests in `sync.status` (normally blocked for recovery). */
export class SyncWorkflowBlockedError extends Data.TaggedError("SyncWorkflowBlockedError")<{
  readonly sync: SyncState;
  readonly message: string;
  readonly cause: unknown;
}> {}

const syncWorkflowBlocked = (sync: SyncState, cause: unknown) =>
  new SyncWorkflowBlockedError({
    sync,
    cause,
    message: `Sync ${sync.sync_id} stopped in ${sync.status}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.map((item) => text(item)).filter(Boolean))]
    : [];
}

function blocker(code: string, message: string, sourceKind: string, sourceId: string, recoverable = true): Blocker {
  return { code, message, source_kind: sourceKind, source_id: sourceId, recoverable };
}

function dedupeBlockers(blockers: Blocker[]): Blocker[] {
  const seen = new Set<string>();
  return blockers.filter((entry) => {
    const key = `${entry.code}\0${entry.source_kind}\0${entry.source_id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function actionResult(
  actionId: SyncActionId,
  subjectId: string,
  blockedBy: Blocker[],
  expectedTransition: string,
  confirmationRequired: boolean,
): SyncActionProjection {
  const blockers = dedupeBlockers(blockedBy);
  return {
    action_id: actionId,
    subject_kind: "sync",
    subject_id: subjectId,
    enabled: blockers.length === 0,
    blocked_by: blockers,
    expected_transition: expectedTransition,
    confirmation_required: confirmationRequired,
  };
}

function currentSync(store: StateStore, gameId: string, explicitSyncId?: string): SyncState | null {
  if (explicitSyncId) return getSyncState(store, explicitSyncId);
  return getNonTerminalSyncForGame(store, gameId);
}

function ownsSyncLease(store: StateStore, gameId: string, sync: SyncState | null): boolean {
  const lease = getDispatchState(store, gameId)?.active_workflow;
  return Boolean(sync && lease?.kind === "sync" && lease.workflow_id === sync.sync_id);
}

function hasValidationEvidence(store: StateStore, sync: SyncState): boolean {
  void store;
  return sync.validation_evidence !== null;
}

export function gameSyncAction(
  store: StateStore,
  gameId: string,
  actionId: SyncActionId,
  explicitSyncId?: string,
  options: {
    hasActiveProcess?: ((stateDir: string) => { active: boolean }) | undefined;
    now?: Date | number | string | undefined;
    stateDir?: string | undefined;
  } = {},
): SyncActionProjection {
  const sync = currentSync(store, gameId, explicitSyncId);
  const subjectId = sync?.sync_id ?? explicitSyncId ?? `sync:new:${gameId}`;
  const state = getDispatchState(store, gameId);
  const lease = state?.active_workflow ?? null;
  const missingSync = sync
    ? []
    : [blocker("sync_not_found", "No non-terminal sync exists.", "game", gameId)];
  const ownLease = ownsSyncLease(store, gameId, sync);
  const leaseRequired = ownLease
    ? []
    : [blocker("sync_does_not_own_dispatch_lease", "The sync does not own the dispatch lease.", "sync", subjectId)];
  const observedUpstream = sync?.staging?.observed_upstream;
  const validatedUpstream = sync?.staging?.validated_upstream;
  const staleValidatedCandidate = Boolean(
    sync?.status === "validated" &&
    observedUpstream &&
    validatedUpstream &&
    observedUpstream !== validatedUpstream,
  );

  if (actionId === "sync.start") {
    const blockers: Blocker[] = [];
    if (sync && sync.status !== "requested") {
      blockers.push(...sync.blockers);
      blockers.push(blocker(
        sync.status === "blocked" ? "sync_staging_awaits_decision" : "sync_already_started",
        sync.status === "blocked"
          ? `Sync ${sync.sync_id} has staging awaiting an operator decision.`
          : `Sync ${sync.sync_id} is already ${sync.status}.`,
        "sync",
        sync.sync_id,
      ));
    }
    if (lease) {
      const sameSync = sync && lease.kind === "sync" && lease.workflow_id === sync.sync_id && lease.status === "active";
      const activeRun = lease.kind === "run" && lease.status === "active" &&
        (!lease.requested_handoff || (
          sync && lease.requested_handoff.target_kind === "sync" &&
          lease.requested_handoff.target_workflow_id === sync.sync_id
        ));
      if (!sameSync && !activeRun) {
        blockers.push(blocker(
          "dispatch_lease_held",
          `${lease.kind} workflow ${lease.workflow_id} holds the dispatch lease and cannot hand off to this sync.`,
          lease.kind,
          lease.workflow_id,
        ));
      }
    }
    const afterStop = lease?.kind === "run";
    return actionResult(
      actionId,
      subjectId,
      blockers,
      afterStop ? "requested → ingesting after run stops" : "requested → ingesting",
      false,
    );
  }

  if (actionId === "sync.resolve_conflict") {
    const blockers = [...missingSync, ...leaseRequired];
    if (sync && (sync.status !== "blocked" || !sync.blockers.some((entry) => entry.code === "conflict_needs_operator"))) {
      blockers.push(...sync.blockers);
      blockers.push(blocker(
        "sync_not_waiting_on_conflict",
        `Sync ${sync.sync_id} is not blocked on an operator conflict.`,
        "sync",
        sync.sync_id,
      ));
    }
    return actionResult(actionId, subjectId, blockers, "blocked → reconciling", false);
  }

  if (actionId === "sync.publish") {
    const blockers = [...missingSync, ...leaseRequired];
    if (sync && observedUpstream && validatedUpstream && observedUpstream !== validatedUpstream) {
      blockers.push(blocker(
        "upstream_moved_after_validation",
        `Validated ${validatedUpstream}, but upstream is now ${observedUpstream}.`,
        "sync",
        sync.sync_id,
      ));
    }
    if (sync && sync.status !== "validated") {
      blockers.push(...sync.blockers);
      blockers.push(blocker("sync_not_validated", `Sync ${sync.sync_id} is ${sync.status}; publish requires validated.`, "sync", sync.sync_id));
    } else if (sync && !hasValidationEvidence(store, sync)) {
      blockers.push(blocker("missing_validation_evidence", "Validated sync evidence is missing.", "sync", sync.sync_id));
    }
    return actionResult(actionId, subjectId, blockers, "validated → publishing → published", true);
  }

  if (actionId === "sync.cancel") {
    const blockers = [...missingSync];
    if (sync) {
      const origin = sync.status === "blocked" ? getSyncBlockedOriginStatus(store.db, sync) : null;
      if (sync.status === "publishing" || origin === "publishing" || sync.status === "published" || sync.status === "cancelled") {
        blockers.push(blocker("sync_publish_committing", "Sync cannot be cancelled after publication has started.", "sync", sync.sync_id, false));
      } else if (sync.status !== "requested" && !ownLease) {
        blockers.push(...leaseRequired);
      }
    }
    return actionResult(actionId, subjectId, blockers, `${sync?.status ?? "requested"} → cancelled`, true);
  }

  const blockers = [...missingSync, ...leaseRequired];
  // A stale validated candidate with durable staging can be revalidated in
  // place through sync.recover (merge the new tip into staging, re-run the
  // incremental validation); only a stale candidate without staging still
  // forces a cancel.
  const staleBlockedRevalidatable = Boolean(
    sync?.status === "blocked" &&
    sync.blockers.some((entry) => entry.code === "upstream_moved_after_validation") &&
    sync.staging?.workspace_path,
  );
  const staleRecoveryRequiresNewSync = !staleBlockedRevalidatable && Boolean(
    sync && (
      staleValidatedCandidate ||
      sync.blockers.some((entry) => entry.code === "upstream_moved_after_validation")
    ),
  );
  if (sync && staleRecoveryRequiresNewSync) {
    blockers.push(...sync.blockers);
    blockers.push(blocker(
      "sync_cancel_required",
      "The validated candidate is stale. Cancel it and start a new sync so knowledge and source intake use the same upstream.",
      "sync",
      sync.sync_id,
    ));
    return actionResult(
      actionId,
      subjectId,
      blockers,
      "stale candidate → cancel → new sync",
      true,
    );
  }
  if (sync && (
    (sync.status !== "blocked" && sync.status !== "publishing") ||
    sync.blockers.some((entry) => entry.code === "conflict_needs_operator")
  )) {
    blockers.push(...sync.blockers);
    blockers.push(blocker(
      sync.blockers.some((entry) => entry.code === "conflict_needs_operator")
        ? "sync_conflict_requires_resolution"
        : "sync_recovery_not_required",
      sync.blockers.some((entry) => entry.code === "conflict_needs_operator")
        ? "Use sync.resolve_conflict for staged reconciliation conflicts."
        : `Sync ${sync.sync_id} is not awaiting crash recovery.`,
      "sync",
      sync.sync_id,
    ));
  }
  return actionResult(
    actionId,
    subjectId,
    blockers,
    sync?.status === "publishing"
      ? "publishing → blocked recovery point or published"
      : "blocked → last durable stage or cancelled",
    true,
  );
}

const requiredGameId = (paths: SyncRuntimeGameContext, body: Record<string, unknown>) => {
  const gameId = paths.game?.gameId ?? text(body.gameId, text(body.game_id));
  return gameId ? Effect.succeed(gameId) : Effect.fail(runtimeError("Sync action requires a game id"));
};

const durableHarnessWorktreePath = (_paths: SyncRuntimeGameContext, store: StateStore, sync: SyncState) => Effect.gen(function* () {
  const harness = yield* getHarnessStateEffect(store.db, sync.game_id);
  if (!harness) return yield* runtimeError(`Harness ${sync.game_id} is not initialized`);
  return harness.source.worktree;
});

/** Open the state store for one step and close it after, as each try/finally did. */
const withStore = <A, E>(stateDir: string, use: (store: StateStore) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(fromSync(() => openState(stateDir)), use, (store) => Effect.sync(() => store.db.close()));

const log = (stream: "stdout" | "stderr", message: string) => Effect.sync(() => uiLog(stream, message));

function syncEngineGame(game: ResolvedGame | null): NonNullable<SyncEngineContext["game"]> | null {
  return game ? {
    baseRef: game.baseRef,
    steeringGate: game.matching?.steeringGate,
    syncMergePolicy: game.matching?.syncMergePolicy,
    reportPath: game.validation?.reportPath,
    reportChangesPath: game.validation?.reportChangesPath,
    qaTarget: game.validation?.qaTarget,
    formatting: game.validation?.formatting ?? null,
    symbolCheck: game.validation?.symbolCheck ?? null,
  } : null;
}

type KnowledgeIntakeInput = Parameters<NonNullable<SyncPublicationContext["runKnowledgeIntake"]>>[0];

/** The V2 knowledge intake of a publication: report, intake lanes, mechanical entities, then the game source pipeline. */
const publicationKnowledgeIntake = (
  paths: SyncRuntimeGameContext,
  store: StateStore,
  sync: SyncState,
  deps: SyncRuntimeDeps,
  { checkoutRoot, expectedHead, prNumbers }: KnowledgeIntakeInput,
) => Effect.gen(function* () {
  const configuredReportPath = paths.game?.validation?.reportPath ?? "build/GALE01/report.json";
  const reportPath = isAbsolute(configuredReportPath)
    ? configuredReportPath
    : resolve(checkoutRoot, configuredReportPath);
  const baselinePath = resolve(dirname(reportPath), "baseline.json");
  yield* fromPromise(() => (deps.forceReportRun ?? forceReportRun)(checkoutRoot, {
    ...reportRunOptionsForGame(paths.game),
    resetBaseline: !existsSync(baselinePath),
    generateChanges: false,
  }));
  if (!existsSync(reportPath)) {
    return yield* runtimeError(`V2 knowledge intake report was not produced at ${reportPath} for ${expectedHead}`);
  }
  const result = yield* fromPromise(() => (deps.runKnowledgeIntake ?? runKnowledgeIntake)({
    knowledgeRoot: resolve(paths.game?.gameDir ?? resolve(deps.packageRoot, "games", sync.game_id), "knowledge"),
    checkoutRoot,
    reportPath,
    expectedHead,
    prNumbers,
    orchestratorDbPath: resolve(paths.stateDir, "orchestrator.sqlite"),
    sourceRoot: paths.game ? resolve(paths.game.gameDir, "knowledge/sources/code_context/past_prs") : deps.sourceRoot("past_prs"),
    fetch: { enabled: false },
    lanes: ["reconcile", "attempts"],
    dryRun: false,
    log: (message) => uiLog("stdout", `[sync ${sync.sync_id}] ${message}`),
  }));
  const gameRoot = paths.game?.gameDir ?? resolve(deps.packageRoot, "games", sync.game_id);
  const knowledgeRoot = resolve(gameRoot, "knowledge");
  yield* Effect.acquireUseRelease(
    fromSync(() => openKnowledgeStore({ knowledgeRoot })),
    (knowledge) => fromSync(() => (deps.extractEntities ?? extractEntities)(knowledge, { checkoutRoot, reportPath, dryRun: false })),
    (knowledge) => Effect.sync(() => knowledge.close()),
  );
  const harness = yield* getHarnessStateEffect(store.db, sync.game_id);
  if (!harness) return yield* runtimeError(`Harness ${sync.game_id} is not initialized`);
  const sources = yield* fromPromise(() => (deps.runGameSourcePipeline ?? runGameSourcePipeline)({
    gameId: sync.game_id, gameRoot, knowledgeRoot, stateRoot: paths.stateDir,
    operationId: sync.sync_id, mode: harness.source.upstream_revision ? "sync" : "bootstrap",
  }));
  if (!sources.ready) return yield* runtimeError(`Required source intake is blocked: ${JSON.stringify(sources.sources)}`);
  const verifiedHead = (yield* fromPromise(() => deps.runGit(checkoutRoot, ["rev-parse", "HEAD"], { check: true }))).stdout.trim();
  if (!verifiedHead.startsWith(expectedHead)) return yield* runtimeError("Checkout moved during source intake");
  return { ...result, source_pipeline: sources, mechanical_entities: "complete", report_verified: verifiedHead } as unknown as JsonObject;
});

/**
 * The publication context's callbacks (configuration check, knowledge intake)
 * keep the sync and Promise shapes the publication steps call; each runs its
 * Effect once.
 */
function leaseContext(
  paths: SyncRuntimeGameContext,
  store: StateStore,
  sync: SyncState,
  deps: SyncRuntimeDeps,
  leaseId: string,
  harnessWorktreePath: string,
  expectedConfiguration: string | undefined,
  mergePolicy?: SyncMergePolicy,
): SyncPublicationContext {
  const configurationUnchanged = Effect.suspend(() =>
    !paths.game || !expectedConfiguration || gameConfigurationRevision(paths.game) !== expectedConfiguration
      ? Effect.fail(runtimeError("Game configuration changed during Sync; restore the validated configuration to resume, or cancel before publication and start a new Sync. Publication already started must be recovered under its original configuration."))
      : Effect.void);
  return {
    store,
    stateDir: paths.stateDir,
    repoRoot: paths.repoRoot,
    harnessWorktreePath,
    verifyConfiguration: () => runSync(configurationUnchanged),
    game: syncEngineGame(paths.game),
    leaseId,
    runGit: deps.runGit,
    mergePolicy: mergePolicy ?? sync.staging?.merge_policy ?? deps.mergePolicy ?? "score",
    runKnowledgeIntake: (input) => runPromise(publicationKnowledgeIntake(paths, store, sync, deps, input)),
  };
}

const syncLeaseContext = (
  paths: SyncRuntimeGameContext,
  store: StateStore,
  sync: SyncState,
  deps: SyncRuntimeDeps,
  mergePolicy?: SyncMergePolicy,
) => Effect.gen(function* () {
  const lease = (yield* getDispatchStateEffect(store, sync.game_id))?.active_workflow;
  if (!lease || lease.kind !== "sync" || lease.workflow_id !== sync.sync_id) {
    return yield* runtimeError(`Sync ${sync.sync_id} does not own the dispatch lease`);
  }
  const harnessWorktreePath = yield* durableHarnessWorktreePath(paths, store, sync);
  const expectedConfiguration = (yield* getHarnessStateEffect(store.db, sync.game_id))?.source.configuration_revision;
  return leaseContext(paths, store, sync, deps, lease.lease_id, harnessWorktreePath, expectedConfiguration, mergePolicy);
});

const requestedSyncContext = (
  paths: SyncRuntimeGameContext,
  store: StateStore,
  sync: SyncState,
  deps: SyncRuntimeDeps,
) => Effect.gen(function* () {
  if (sync.status !== "requested") return yield* syncLeaseContext(paths, store, sync, deps);
  const context: SyncEngineContext = {
    store,
    stateDir: paths.stateDir,
    repoRoot: paths.repoRoot,
    harnessWorktreePath: yield* durableHarnessWorktreePath(paths, store, sync),
    game: syncEngineGame(paths.game),
    leaseId: "requested-sync-has-no-lease",
    runGit: deps.runGit,
    mergePolicy: deps.mergePolicy ?? "score",
  };
  return context;
});

function syncActionOptions(paths: SyncRuntimeGameContext, deps: SyncRuntimeDeps) {
  return {
    hasActiveProcess: deps.hasActiveProcess,
    now: deps.now?.(),
    stateDir: paths.stateDir,
  };
}

const commandIdFrom = (body: Record<string, unknown>, prefix: string) =>
  text(body.commandId, text(body.command_id)) || `${prefix}-${randomUUID()}`;

const explicitSyncId = (body: Record<string, unknown>) => text(body.syncId, text(body.sync_id)) || undefined;

export function createSyncRuntime(deps: SyncRuntimeDeps) {
  const emitSyncMilestone = createSyncTraceEmitter<SyncRuntimeGameContext>({
    submitWorkflowEvent: deps.submitWorkflowEvent,
  });
  // Trace emission never fails (it logs its own failures), so it is reached as a plain Promise.
  const emit = (...args: Parameters<typeof emitSyncMilestone>) => fromPromise(() => emitSyncMilestone(...args));
  const resolvePaths = (body: Record<string, unknown>) => fromSync(() => deps.resolveDashboardGame(body, { useDefaultGame: true }));
  const actionFor = (store: StateStore, gameId: string, actionId: SyncActionId, syncId: string | undefined, paths: SyncRuntimeGameContext) =>
    fromSync(() => gameSyncAction(store, gameId, actionId, syncId, syncActionOptions(paths, deps)));
  const requireEnabled = (action: SyncActionProjection) => action.enabled ? Effect.void : Effect.fail(syncActionBlocked(action));
  const currentSyncEffect = (store: StateStore, gameId: string, syncId?: string) =>
    fromSync(() => currentSync(store, gameId, syncId));

  /** Files whichever terminal-ish milestone the sync actually landed on. */
  const emitSettledMilestone = (
    paths: SyncRuntimeGameContext,
    sync: SyncState,
    detail?: string,
  ) => Effect.gen(function* () {
    if (sync.status === "published") {
      yield* withStore(paths.stateDir, (store) => Effect.gen(function* () {
        const harness = yield* getHarnessStateEffect(store.db, sync.game_id);
        const eventId = `harness-sync-complete:${sync.sync_id}`;
        const recorded = yield* fromSync(() => store.db.query("SELECT 1 FROM harness_timeline_entries WHERE event_id = ?").get(eventId));
        if (harness && !recorded && harness.source.head === sync.publication?.new_head && harness.execution.workflow !== "run") {
          if (!paths.game || gameConfigurationRevision(paths.game) !== harness.source.configuration_revision) {
            return yield* runtimeError("Game configuration changed before Sync evidence acceptance; restore its validated configuration before recovery");
          }
          const evidence = sync.publication?.knowledge_intake;
          const verified = evidence?.report_verified === sync.publication?.new_head && evidence?.mechanical_entities === "complete";
          const sourcesReady = (evidence?.source_pipeline as JsonObject | undefined)?.ready === true;
          const readiness = { ...harness.readiness, build: verified ? "ready" as const : "blocked" as const, evidence: verified ? "ready" as const : "blocked" as const, sources: sourcesReady ? "ready" as const : "blocked" as const };
          const blockers = Object.entries(readiness).filter(([,status]) => status !== "ready").map(([gate,status]) => blocker(`harness_${gate}_${status}`, `Harness ${gate} readiness is ${status}`, "game", sync.game_id));
          yield* transitionHarnessStateEffect(store.db, { gameId: sync.game_id, expectedRevision: harness.identity.revision,
            commandId: eventId, patch: { readiness, history: { sync_id: sync.sync_id }, execution: { workflow: "none", status: blockers.length ? "blocked" : harness.execution.desired === "paused" ? "paused" : "idle", blockers } },
            boundary: { eventId, kind: "sync_completed", outcome: blockers.length ? "published_awaiting_readiness" : "published", syncId: sync.sync_id, evidence: evidence ?? {} },
          });
        }
      }));
    }
    if (sync.status === "blocked") {
      yield* emit(paths, sync, "blocked", {
        detail: detail ?? (sync.blockers.map((entry) => entry.message).join("; ") || null),
        metadata: { blockerCodes: sync.blockers.map((entry) => entry.code) },
      });
    }
  });

  const ensureHarness = (paths: SyncRuntimeGameContext, store: StateStore, gameId: string) => Effect.gen(function* () {
    const existing = yield* getHarnessStateEffect(store.db, gameId);
    if (existing?.source.head) {
      if (!paths.game) return yield* runtimeError("Sync requires resolved game configuration");
      const revision = gameConfigurationRevision(paths.game);
      if (existing.source.configuration_revision === revision) return existing;
      const lease = (yield* getDispatchStateEffect(store, gameId))?.active_workflow;
      if (lease) return yield* runtimeError("Settle active work before accepting changed game configuration");
      return yield* transitionHarnessStateEffect(store.db, { gameId, expectedRevision: existing.identity.revision,
        commandId: `harness-config:${existing.identity.revision}:${revision}`,
        patch: { source: { configuration_revision: revision }, execution: { workflow: "none", status: "initializing" } } });
    }
    if (!paths.game) return yield* runtimeError(`Game ${gameId} needs a resolved descriptor before initial Sync`);
    const game = paths.game;
    const worktree = existing?.source.worktree ?? game.repoRoot ?? paths.repoRoot;
    const result = yield* fromPromise(() => deps.runGit(worktree, ["rev-parse", "HEAD"], { check: true }));
    const head = result.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(head)) return yield* runtimeError(`Harness checkout has no verified Git HEAD: ${worktree}`);
    const configurationRevision = gameConfigurationRevision(game);
    const harness = existing ?? (yield* initializeHarnessStateEffect(store.db, {
      gameId, worktree, configurationRevision, commandId: `harness-initialize:${gameId}`,
    }));
    yield* initializeDispatchStateEffect(store, { gameId, traceId: `trace-game-${gameId}` });
    return yield* transitionHarnessStateEffect(store.db, {
      gameId, expectedRevision: harness.identity.revision, commandId: `harness-initial-head:${head}`,
      patch: { source: { head }, execution: { workflow: "sync", status: "initializing" } },
    });
  });

  const observeEffect = (body: Record<string, unknown>) => Effect.gen(function* () {
    const paths = yield* resolvePaths(body);
    const gameId = yield* requiredGameId(paths, body);
    return yield* withStore(paths.stateDir, (store) => Effect.gen(function* () {
      const existing = yield* getNonTerminalSyncForGameEffect(store, gameId);
      const commandId = commandIdFrom(body, "command-sync-observe");
      const actionSpanId = yield* syncActionSpanIdEffect(commandId);
      if (existing?.status === "validated") {
        return (yield* refreshSyncUpstreamObservationEffect({
          context: yield* syncLeaseContext(paths, store, existing, deps),
          syncId: existing.sync_id,
          expectedRevision: existing.revision,
          commandId,
        })).sync;
      }
      if (existing && existing.status !== "requested") return existing;
      const harness = yield* ensureHarness(paths, store, gameId);
      const anchor = yield* fromSync(() => store.db
        .query("SELECT upstream_revision FROM game_upstream_anchors WHERE game_id = ?")
        .get(gameId) as { upstream_revision: string } | null);
      const upstreamFrom = anchor?.upstream_revision ?? harness.source.upstream_revision ?? harness.source.head;
      if (!upstreamFrom) return yield* runtimeError(`Harness ${gameId} has no upstream anchor`);
      const discovery = yield* fetchUpstreamAndFindMergedPrsEffect(
        { runGit: deps.runGit },
        { game: paths.game, repoRoot: paths.repoRoot },
        undefined,
        { upstreamFrom },
      );
      const syncId = text(body.syncId, text(body.sync_id)) || existing?.sync_id || `sync-${randomUUID()}`;
      const observationSourceIdentity = discovery.baseRef;
      if (!observationSourceIdentity?.trim()) return yield* runtimeError("Upstream discovery returned no baseRef identity");
      const actor = body.actor === "external_observer" ? "external_observer" : "operator";
      const bodyCorpusBatchIds = strings(body.corpusBatchIds ?? body.corpus_batch_ids);
      yield* recordSyncRequestedEffect(store, {
        gameId,
        syncId,
        actor,
        commandId,
        correlationId: syncId,
        spanId: actionSpanId,
        observationSourceIdentity,
        intake: {
          upstream_from: upstreamFrom,
          upstream_to: discovery.afterRef,
          merged_pr_ids: discovery.mergedPrs.map(String),
          corpus_batch_ids: bodyCorpusBatchIds,
          knowledge_only: upstreamFrom === discovery.afterRef,
        },
      });
      // Harness sources are acquired/imported through the per-game
      // pipeline at publication. Historical Sync retains its old source identity.
      const corpusBatchIds = [...new Set(bodyCorpusBatchIds)]
        .sort((left, right) => left.localeCompare(right));
      return yield* recordSyncRequestedEffect(store, {
        gameId,
        syncId,
        actor,
        commandId,
        correlationId: syncId,
        spanId: actionSpanId,
        observationSourceIdentity,
        intake: {
          upstream_from: upstreamFrom,
          upstream_to: discovery.afterRef,
          merged_pr_ids: discovery.mergedPrs.map(String),
          corpus_batch_ids: corpusBatchIds,
          knowledge_only: upstreamFrom === discovery.afterRef,
        },
      });
    }));
  });

  async function observe(body: Record<string, unknown>): Promise<SyncState> {
    return runPromise(observeEffect(body));
  }

  /** Production observation-path hook used by the dashboard refresh loop. */
  const refreshObservationEffect = (body: Record<string, unknown>) => Effect.gen(function* () {
    const paths = yield* resolvePaths(body);
    const gameId = yield* requiredGameId(paths, body);
    return yield* withStore(paths.stateDir, (store) => Effect.gen(function* () {
      const sync = yield* getNonTerminalSyncForGameEffect(store, gameId);
      if (!sync || sync.status !== "validated") return sync;
      const observedUpstream = text(body.observedUpstream, text(body.observed_upstream));
      if (
        observedUpstream &&
        observedUpstream === (sync.staging?.validated_upstream ?? sync.intake.upstream_to)
      ) {
        return sync;
      }
      return (yield* refreshSyncUpstreamObservationEffect({
        context: yield* syncLeaseContext(paths, store, sync, deps),
        syncId: sync.sync_id,
        expectedRevision: sync.revision,
        commandId: commandIdFrom(body, "command-sync-refresh-observation"),
      })).sync;
    }));
  });

  /** Production observation-path hook used by the dashboard refresh loop. */
  async function refreshObservation(body: Record<string, unknown>): Promise<SyncState | null> {
    return runPromise(refreshObservationEffect(body));
  }

  const advanceEffect = (
    paths: SyncRuntimeGameContext,
    body: Record<string, unknown>,
    syncId: string,
  ) => withStore(paths.stateDir, (store) => Effect.gen(function* () {
    const commandId = commandIdFrom(body, "command-sync-advance");
    const found = yield* getSyncStateEffect(store, syncId);
    if (!found) return yield* runtimeError(`Sync not found: ${syncId}`);
    let sync: SyncState = found;
    if (sync.status !== "ingesting") return sync;
    yield* emit(paths, sync, "ingest", {
      detail: `staging ${String(sync.intake.merged_pr_ids.length)} merged PR(s) and ${String(sync.intake.corpus_batch_ids.length)} corpus batch(es)`,
      metadata: {
        mergedPrIds: sync.intake.merged_pr_ids,
        corpusBatchIds: sync.intake.corpus_batch_ids,
        knowledgeOnly: sync.intake.knowledge_only,
      },
    });
    const context = yield* syncLeaseContext(paths, store, sync, deps, yield* syncMergePolicy(body, deps, sync));
    context.actor = body.actor === "operator" ? "operator" : "runner";
    const phases = Effect.gen(function* () {
      if (sync.intake.knowledge_only) {
        sync = yield* validateKnowledgeOnlySyncEffect({
          context,
          syncId: sync.sync_id,
          expectedRevision: sync.revision,
          commandId,
        });
        yield* emit(paths, sync, "validated");
        yield* emitSettledMilestone(paths, sync);
        return sync;
      }
      sync = yield* reconcileSyncEffect({
        context,
        syncId: sync.sync_id,
        expectedRevision: sync.revision,
        commandId,
      });
      yield* emit(paths, sync, "reconciling");
      if (sync.status !== "validating") {
        yield* emitSettledMilestone(paths, sync);
        return sync;
      }
      const validated = yield* validateSyncEffect(context, {
        syncId: sync.sync_id,
        expectedRevision: sync.revision,
        commandId,
        validate: deps.validate,
      });
      if (validated.status === "validated") yield* emit(paths, validated, "validated");
      yield* emitSettledMilestone(paths, validated);
      return validated;
    });
    // A failed phase records a recovery blocker, files the settled milestone,
    // then fails with SyncWorkflowBlockedError, as the catch clause did.
    return yield* phases.pipe(Effect.catchCause((cause) => Effect.gen(function* () {
      const error = reason(cause);
      let current = (yield* getSyncStateEffect(store, sync.sync_id)) ?? sync;
      if (["ingesting", "reconciling", "validating", "validated"].includes(current.status)) {
        const blocked = current;
        const marked = yield* Effect.exit(Effect.gen(function* () {
          const recoveryContext = yield* syncLeaseContext(paths, store, blocked, deps);
          recoveryContext.actor = context.actor;
          return yield* markSyncRecoveryRequiredEffect({
            context: recoveryContext,
            syncId: blocked.sync_id,
            expectedRevision: blocked.revision,
            commandId,
            reason: error instanceof Error ? error.message : String(error),
          });
        }));
        if (Exit.isFailure(marked)) {
          const markError = reason(marked.cause);
          return yield* runtimeError(
            `Sync phase failed and recovery blocker could not be recorded: ${markError instanceof Error ? markError.message : String(markError)}`,
            { cause: error },
          );
        }
        current = marked.value;
      }
      yield* emitSettledMilestone(
        paths,
        current,
        error instanceof Error ? error.message : String(error),
      );
      return yield* syncWorkflowBlocked(current, error);
    })));
  }));

  async function advance(
    paths: SyncRuntimeGameContext,
    body: Record<string, unknown>,
    syncId: string,
  ): Promise<SyncState> {
    return runPromise(advanceEffect(paths, body, syncId));
  }

  const startEffect = (body: Record<string, unknown>) => Effect.gen(function* () {
    const paths = yield* resolvePaths(body);
    const gameId = yield* requiredGameId(paths, body);
    const commandId = commandIdFrom(body, "command-sync-start");
    const actionSpanId = yield* syncActionSpanIdEffect(commandId);
    const actionBody = {
      ...body,
      actor: "operator",
      commandId,
      mergePolicy: yield* syncMergePolicy(body, deps),
    };
    const first = yield* withStore(paths.stateDir, (store) => Effect.gen(function* () {
      if (!(yield* currentSyncEffect(store, gameId))) yield* ensureHarness(paths, store, gameId);
      const found = yield* currentSyncEffect(store, gameId, explicitSyncId(body));
      const action = yield* actionFor(store, gameId, "sync.start", found?.sync_id, paths);
      return { found, action };
    }));
    yield* requireEnabled(first.action);
    // The observation runs through its own facade: deps.withOperation takes a Promise callback.
    const withOperation = deps.withOperation;
    const sync = first.found ?? (withOperation
      ? yield* fromPromise(() => withOperation("sync-pull", "Pulling things down", ["Discovering intake"], () => observe(actionBody)))
      : yield* observeEffect(actionBody));

    const { decision, stopRunId } = yield* withStore(paths.stateDir, (store) => Effect.gen(function* () {
      const action = yield* actionFor(store, gameId, "sync.start", sync.sync_id, paths);
      yield* requireEnabled(action);
      // One BEGIN IMMEDIATE transaction, as before: dispatch request or handoff and the activation commit together.
      return yield* immediateTransactionEffect(store.db, Effect.gen(function* () {
        yield* initializeDispatchStateEffect(store, { gameId, traceId: `trace-game-${gameId}` });
        const dispatchState = yield* getDispatchStateEffect(store, gameId);
        const existingLease = dispatchState?.active_workflow;
        if (existingLease?.kind === "sync" && existingLease.workflow_id === sync.sync_id) {
          const activated = yield* activateAcquiredSyncEffect({
            actor: "operator",
            store,
            gameId,
            syncId: sync.sync_id,
            leaseId: existingLease.lease_id,
            commandId,
            correlationId: sync.sync_id,
            causationId: dispatchState?.caused_by_event_id ?? commandId,
            spanId: actionSpanId,
          });
          const acquired: SyncStartDecision = { queued: false, run_stopping: false, lease_id: existingLease.lease_id, sync: activated };
          return { decision: acquired, stopRunId: null };
        }
        const dispatch = yield* requestDispatchEffect(store, {
          actor: "operator",
          commandId,
          correlationId: sync.sync_id,
          kind: "sync",
          gameId,
          reason: text(body.reason, "operator started sync"),
          workflowId: sync.sync_id,
          spanId: actionSpanId,
          handoffOnQueue: true,
        });
        if (!dispatch.queued) {
          const activated = yield* activateAcquiredSyncEffect({
            actor: "operator",
            store,
            gameId,
            syncId: sync.sync_id,
            leaseId: dispatch.leaseId,
            commandId,
            correlationId: sync.sync_id,
            causationId: dispatch.acquiredEventId,
            spanId: actionSpanId,
          });
          const acquired: SyncStartDecision = { queued: false, run_stopping: false, lease_id: dispatch.leaseId, sync: activated };
          return { decision: acquired, stopRunId: null };
        }
        const holder = dispatch.blockedBy;
        if (holder.kind !== "run") {
          return yield* runtimeError(`Only an active run can hand off dispatch authority to sync; found ${holder.kind}:${holder.workflow_id}`);
        }
        if (holder.status !== "active") {
          return yield* runtimeError(`Run ${holder.workflow_id} cannot hand off to sync while ${holder.status}`);
        }
        if (!(yield* getRunEffect(store, holder.workflow_id))) return yield* runtimeError(`Run not found: ${holder.workflow_id}`);
        const queuedSync = yield* getSyncStateEffect(store, sync.sync_id);
        if (!queuedSync) return yield* runtimeError(`Sync not found: ${sync.sync_id}`);
        const queued: SyncStartDecision = { queued: true, run_stopping: true, lease_id: null, sync: queuedSync };
        return { decision: queued, stopRunId: holder.workflow_id };
      }));
    }));
    if (!decision.queued) {
      yield* emit(paths, decision.sync, "activation", {
        detail: `operator started sync ${decision.sync.sync_id}`,
        metadata: { leaseId: decision.lease_id },
      });
    }
    if (stopRunId) {
      yield* fromPromise(() => deps.stopManaged({
        ...body,
        commandId,
        reason: text(body.reason, "operator started sync"),
        recoverClaims: false,
        runId: stopRunId,
      }));
    }
    if (!decision.queued) decision.sync = yield* advanceEffect(paths, actionBody, decision.sync.sync_id);
    return decision;
  });

  async function start(body: Record<string, unknown>): Promise<SyncStartDecision> {
    return runPromise(startEffect(body));
  }

  const resolveConflictEffect = (body: Record<string, unknown>) => Effect.gen(function* () {
    const paths = yield* resolvePaths(body);
    const gameId = yield* requiredGameId(paths, body);
    return yield* withStore(paths.stateDir, (store) => Effect.gen(function* () {
      const sync = yield* currentSyncEffect(store, gameId, explicitSyncId(body));
      const action = yield* actionFor(store, gameId, "sync.resolve_conflict", sync?.sync_id, paths);
      yield* requireEnabled(action);
      if (!sync) return yield* syncActionBlocked(action);
      const commandId = commandIdFrom(body, "command-sync-resolve");
      const context = yield* syncLeaseContext(paths, store, sync, deps);
      context.actor = "operator";
      let next = yield* resolveSyncConflictEffect({
        context,
        syncId: sync.sync_id,
        expectedRevision: sync.revision,
        commandId,
      });
      yield* emit(paths, next, "reconciling", { detail: "operator resolved staged conflicts" });
      if (next.status === "validating") {
        context.actor = "operator";
        next = yield* validateSyncEffect(context, {
          syncId: next.sync_id,
          expectedRevision: next.revision,
          commandId,
          validate: deps.validate,
        });
        if (next.status === "validated") yield* emit(paths, next, "validated");
      }
      yield* emitSettledMilestone(paths, next);
      return next;
    }));
  });

  async function resolveConflict(body: Record<string, unknown>): Promise<SyncState> {
    return runPromise(resolveConflictEffect(body));
  }

  const publishEffect = (body: Record<string, unknown>) => Effect.gen(function* () {
    const paths = yield* resolvePaths(body);
    const gameId = yield* requiredGameId(paths, body);
    return yield* withStore(paths.stateDir, (store) => Effect.gen(function* () {
      const sync = yield* currentSyncEffect(store, gameId, explicitSyncId(body));
      const action = yield* actionFor(store, gameId, "sync.publish", sync?.sync_id, paths);
      yield* requireEnabled(action);
      if (!sync) return yield* syncActionBlocked(action);
      const context = yield* syncLeaseContext(paths, store, sync, deps);
      const published = yield* publishSyncEffect({
        context,
        syncId: sync.sync_id,
        expectedRevision: sync.revision,
        commandId: commandIdFrom(body, "command-sync-publish"),
        confirmed: body.confirmed === true,
      });
      // publishSync crosses validated -> publishing -> published inside one
      // call, so both milestones are read back from the durable events it
      // appended rather than from an intermediate return value. A sync still
      // resting at validated never entered publishing, and must not borrow an
      // earlier attempt's event.
      if (published.status !== "validated") {
        yield* emit(paths, published, "publishing", {
          detail: "operator confirmed publication",
        });
      }
      if (published.status === "published") {
        yield* emit(paths, published, "published", {
          detail: published.publication?.new_head ?? null,
          metadata: {
            priorHead: published.publication?.prior_head ?? null,
            newHead: published.publication?.new_head ?? null,
            knowledgeIntake: published.publication?.knowledge_intake ?? null,
          },
        });
      }
      yield* emitSettledMilestone(paths, published);
      const remoteApplicationId = published.status === "published" ? published.publication?.remote_application_id : undefined;
      const savePoint: unknown = remoteApplicationId
        ? (yield* fromSync(() => store.db.query(
            `SELECT id, commit_sha, payload_json FROM save_points
             WHERE trigger_kind = 'sync'
               AND json_extract(payload_json, '$.remote_application_id') = ?
             ORDER BY created_at DESC LIMIT 1`,
          ).get(remoteApplicationId))) ?? null
        : null;
      return { sync: published, save_point: savePoint };
    }));
  });

  async function publish(body: Record<string, unknown>): Promise<{ sync: SyncState; save_point: unknown | null }> {
    return runPromise(publishEffect(body));
  }

  const cancelEffect = (body: Record<string, unknown>) => Effect.gen(function* () {
    if (body.confirmed !== true) return yield* runtimeError("sync.cancel requires explicit confirmation");
    const paths = yield* resolvePaths(body);
    const gameId = yield* requiredGameId(paths, body);
    return yield* withStore(paths.stateDir, (store) => Effect.gen(function* () {
      const sync = yield* currentSyncEffect(store, gameId, explicitSyncId(body));
      const action = yield* actionFor(store, gameId, "sync.cancel", sync?.sync_id, paths);
      yield* requireEnabled(action);
      if (!sync) return yield* syncActionBlocked(action);
      const context = yield* requestedSyncContext(paths, store, sync, deps);
      const cancelled = yield* cancelSyncEffect({
        context,
        syncId: sync.sync_id,
        expectedRevision: sync.revision,
        commandId: commandIdFrom(body, "command-sync-cancel"),
      });
      yield* emit(paths, cancelled, "cancelled", {
        detail: text(body.reason, "operator cancelled sync"),
      });
      return cancelled;
    }));
  });

  async function cancel(body: Record<string, unknown>): Promise<SyncState> {
    return runPromise(cancelEffect(body));
  }

  /** One resumed phase of a recovered sync, with its own store, as each resumed try/finally did. */
  const resumed = <A, E>(paths: SyncRuntimeGameContext, recovered: SyncState, phase: (context: SyncPublicationContext) => Effect.Effect<A, E>) =>
    withStore(paths.stateDir, (store) => Effect.gen(function* () {
      return yield* phase(yield* syncLeaseContext(paths, store, recovered, deps));
    }));

  const recoverEffect = (body: Record<string, unknown>) => Effect.gen(function* () {
    if (body.confirmed !== true) return yield* runtimeError("sync.recover requires explicit confirmation");
    const paths = yield* resolvePaths(body);
    const gameId = yield* requiredGameId(paths, body);
    const commandId = commandIdFrom(body, "command-sync-recover");
    const first = yield* withStore(paths.stateDir, (store) => Effect.gen(function* () {
      let sync = yield* currentSyncEffect(store, gameId, explicitSyncId(body));
      let action = yield* actionFor(store, gameId, "sync.recover", sync?.sync_id, paths);
      yield* requireEnabled(action);
      const choice = body.choice === "discard"
        ? "discard"
        : body.choice === "resume"
          ? "resume"
          : null;
      if (!choice) return yield* runtimeError("sync.recover requires choice 'resume' or 'discard'");
      if (sync?.status === "publishing") {
        if (choice !== "resume") return yield* runtimeError("Publishing recovery requires choice 'resume'");
        const publishing: SyncState = sync;
        sync = yield* reconcileInterruptedSyncPublicationEffect({
          context: yield* syncLeaseContext(paths, store, publishing, deps),
          syncId: publishing.sync_id,
          commandId,
          actor: "operator",
        });
        if (sync.status === "published") {
          yield* emit(paths, sync, "published", {
            detail: "interrupted publication reconciled forward",
          });
          yield* emitSettledMilestone(paths, sync);
          return { done: true as const, sync };
        }
        action = yield* actionFor(store, gameId, "sync.recover", sync.sync_id, paths);
        yield* requireEnabled(action);
      }
      if (!sync) return yield* syncActionBlocked(action);
      const recoveryReason = text(body.recoveryReason, text(body.recovery_reason, "operator recovered sync"));
      const recovered = yield* recoverSyncEffect({
        context: yield* syncLeaseContext(paths, store, sync, deps),
        syncId: sync.sync_id,
        expectedRevision: sync.revision,
        commandId,
        choice,
        recoveryReason,
      });
      yield* emit(paths, recovered, "recovered", {
        detail: recoveryReason,
        metadata: { choice, resumeStatus: recovered.status },
      });
      if (recovered.status === "cancelled") {
        yield* emit(paths, recovered, "cancelled", { detail: recoveryReason });
        return { done: true as const, sync: recovered };
      }
      return { done: false as const, sync: recovered };
    }));
    if (first.done) return first.sync;
    let recovered = first.sync;
    if (recovered.status === "ingesting") return yield* advanceEffect(paths, { ...body, actor: "operator", commandId }, recovered.sync_id);
    if (recovered.status === "reconciling") {
      const resuming = recovered;
      recovered = yield* resumed(paths, resuming, (context) => {
        context.actor = "operator";
        return reconcileSyncEffect({
          context,
          syncId: resuming.sync_id,
          expectedRevision: resuming.revision,
          commandId,
        });
      });
      yield* emit(paths, recovered, "reconciling", { detail: "resumed after recovery" });
    }
    if (recovered.status === "validating") {
      const resuming = recovered;
      recovered = yield* resumed(paths, resuming, (context) => {
        context.actor = "operator";
        return validateSyncEffect(context, {
          syncId: resuming.sync_id,
          expectedRevision: resuming.revision,
          commandId,
          validate: deps.validate,
        });
      });
      if (recovered.status === "validated") yield* emit(paths, recovered, "validated");
    }
    if (recovered.status === "publishing") {
      const resuming = recovered;
      recovered = yield* resumed(paths, resuming, (context) => continueSyncPublicationEffect({
        context,
        syncId: resuming.sync_id,
        expectedRevision: resuming.revision,
        commandId,
        actor: "operator",
      }));
      yield* emit(paths, recovered, "publishing", { detail: "resumed after recovery" });
      if (recovered.status === "published") {
        yield* emit(paths, recovered, "published", {
          detail: recovered.publication?.new_head ?? null,
        });
      }
    }
    yield* emitSettledMilestone(paths, recovered);
    return recovered;
  });

  async function recover(body: Record<string, unknown>): Promise<SyncState> {
    return runPromise(recoverEffect(body));
  }

  const actionEffect = (body: Record<string, unknown>, actionId: SyncActionId) => Effect.gen(function* () {
    const paths = yield* resolvePaths(body);
    const gameId = yield* requiredGameId(paths, body);
    return yield* withStore(paths.stateDir, (store) => actionFor(store, gameId, actionId, explicitSyncId(body), paths));
  });

  function action(body: Record<string, unknown>, actionId: SyncActionId): SyncActionProjection {
    return runSync(actionEffect(body, actionId));
  }

  const reconcileStartupEffect = (body: Record<string, unknown> = {}) => Effect.gen(function* () {
    const paths = yield* resolvePaths(body);
    const gameId = paths.game?.gameId ?? text(body.gameId, text(body.game_id));
    if (!gameId) return null;
    return yield* withStore(paths.stateDir, (store) => Effect.gen(function* () {
      const sync = yield* getNonTerminalSyncForGameEffect(store, gameId);
      if (!sync) {
        const latest = yield* fromSync(() => store.db.query("SELECT sync_id FROM sync_state WHERE game_id = ? AND status = 'published' ORDER BY updated_at DESC LIMIT 1").get(gameId) as { sync_id: string } | null);
        if (latest) {
          const published = yield* getSyncStateEffect(store, latest.sync_id);
          if (!published) return yield* runtimeError(`Sync not found: ${latest.sync_id}`);
          yield* emitSettledMilestone(paths, published);
          return published;
        }
        return null;
      }
      if (sync.status !== "publishing") return sync;
      const reconciled = yield* reconcileInterruptedSyncPublicationEffect({
        context: yield* syncLeaseContext(paths, store, sync, deps),
        syncId: sync.sync_id,
        commandId: `command-sync-startup-reconcile-${randomUUID()}`,
      });
      if (reconciled.status === "published") {
        yield* emit(paths, reconciled, "published", {
          detail: "interrupted publication reconciled at startup",
        });
      }
      yield* emitSettledMilestone(paths, reconciled);
      return reconciled;
    }));
  });

  async function reconcileStartup(body: Record<string, unknown> = {}): Promise<SyncState | null> {
    return runPromise(reconcileStartupEffect(body));
  }

  return {
    action,
    actionEffect,
    advance,
    advanceEffect,
    cancel,
    cancelEffect,
    observe,
    observeEffect,
    publish,
    publishEffect,
    reconcileStartup,
    reconcileStartupEffect,
    recover,
    recoverEffect,
    refreshObservation,
    refreshObservationEffect,
    resolveConflict,
    resolveConflictEffect,
    start,
    startEffect,
  };
}
