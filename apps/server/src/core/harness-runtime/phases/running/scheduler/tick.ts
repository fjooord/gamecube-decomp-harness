import { getHarnessStateEffect, transitionHarnessStateEffect } from "@server/core/harness-state/state.js";
import { getDispatchStateEffect } from "@server/core/harness-state/lease.js";
import { immediateTransactionEffect, openStateEffect } from "@server/core/orchestrator-state";
import { admitEpochTargetsEffect, schedulerEpochProgressEffect } from "@server/core/harness-runtime/run-state/epochs.js";
import { getLatestRunEffect, getRunEffect, setRunSchedulerConditionEffect } from "@server/core/harness-runtime/run-state/runs.js";
import type { GameValidationDefaults } from "@server/core/game-registry/resolver.js";
import { fromSync, runPromise, runSync } from "@server/core/shared/run";
import { Console, Data, Effect } from "effect";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  loadKnowledgeBoardSnapshot,
  resourceGraphDbPath,
} from "@server/core/knowledge";
import { openKnowledgeGraph, readReportProvenance } from "@server/core/knowledge/graph";
import { loadExactTargetKeys, loadStackOnlyTargetKeys } from "@server/core/harness-runtime/phases/running/board/snapshot.js";
import { stackOnlyIndexForGame } from "@server/core/harness-runtime/run-state/stack-only-functions.js";
import { singleChangeUnverifiedKeys } from "@server/core/harness-runtime/run-state/steering-explain.js";
import { steeringCompletionHolds } from "@server/core/harness-runtime/phases/pr/checkpoint/completion-index.js";
import type { UnverifiedIndex } from "@server/core/harness-runtime/phases/running/board/candidates.js";
import {
  activeWorkerCount,
  activeSchedulerEpoch,
  refreshEpochTargetAvailability,
  reconcileEpochTargetJobs,
  schedulerEpochProgress,
  startSchedulerEpoch,
  markEventHandled,
  nextUnhandledEvent,
  targetPressureSnapshot,
  type EpochAdmissionResult,
  type EpochProgressSummary,
  type EpochAvailabilityRefreshResult,
  type SchedulerEpochConfig,
  type SchedulerEpochRecord,
  type StateStore,
} from "@server/core/harness-runtime/run-state";
import { booleanArg, stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { assertSchedulableRunEffect } from "@server/core/harness-runtime/phases/running/jobs/shared.js";
import { selectEpochAdmissionCandidates } from "@server/core/harness-runtime/run-state/epochs.js";
import type { BlockedCandidate, BoardReadinessSummary } from "@server/core/shared/types/index.js";
import { gameOrdering, orderingActive } from "@server/core/tools/ordering.js";
import {
  boardReadinessOptions,
  prepareEpochReadinessEffect,
  readinessRevision,
  recordReadinessArtifact,
  recordReadinessParked,
  type EpochReadiness,
  type ReadinessRunner,
} from "./readiness.js";

// SchedulerTickResult stays a TypeScript type: it uses the imported type EpochProgressSummary.
export interface SchedulerTickResult {
  runId: string;
  status?: "no_unhandled_events" | "readiness_blocked_only";
  /** Blocked-only parking: every remaining candidate is blocked by class readiness; no epoch was created. */
  readinessBlocked?: number;
  handledEvent?: unknown;
  eventType?: string;
  eventProducer?: string;
  eventCreatedAt?: string;
  schedulerTargetUpdates?: number;
  schedulerEpoch?: EpochProgressSummary | undefined;
  epochAdmission?: EpochAdmissionResult | undefined;
  epochAvailabilityRefresh?: EpochAvailabilityRefreshResult | undefined;
  targetPressure?: {
    activeWorkers: number;
    admittedTargets: number;
    schedulableTargets: number;
    unhandledEvents: number;
  };
  dryRun?: boolean;
}

// SchedulerEpochEnsureResult stays a TypeScript type: it uses the imported type SchedulerEpochRecord.
export interface SchedulerEpochEnsureResult {
  epoch: SchedulerEpochRecord;
  admission?: EpochAdmissionResult | undefined;
  availabilityRefresh: EpochAvailabilityRefreshResult;
  progress: EpochProgressSummary;
}

// ReadinessBlockedOnlyResult stays a TypeScript type: it uses the imported type BlockedCandidate.
/**
 * Admission found only readiness-blocked candidates. Returned BEFORE
 * `startSchedulerEpoch`: no epoch exists, so no settlement may run. Callers
 * park and retry admission when readiness can change (integration, resume).
 */
export interface ReadinessBlockedOnlyResult {
  kind: "readiness_blocked_only";
  blocked: BlockedCandidate[];
  readiness: BoardReadinessSummary | null;
}

// SchedulerEpochEnsureOutcome stays a TypeScript type: it uses SchedulerEpochEnsureResult, which stays a TypeScript type.
export type SchedulerEpochEnsureOutcome = SchedulerEpochEnsureResult | ReadinessBlockedOnlyResult;

export function isReadinessBlockedOnly(result: SchedulerEpochEnsureOutcome | null | undefined): result is ReadinessBlockedOnlyResult {
  return Boolean(result) && (result as ReadinessBlockedOnlyResult).kind === "readiness_blocked_only";
}

/** Whether the next ensure call can admit (no active epoch, or one with nothing admitted) and so needs readiness. */
export function schedulerAdmissionPending(store: StateStore, runId: string): boolean {
  const epoch = activeSchedulerEpoch(store, runId);
  return !epoch || schedulerEpochProgress(store, epoch.id).admitted === 0;
}

/** Scheduler admission was refused: no run, a stale board report, or a harness that is not ready. */
export class SchedulerAdmissionError extends Data.TaggedError("SchedulerAdmissionError")<{ readonly message: string }> {}

const admissionError = (message: string) => new SchedulerAdmissionError({ message });

/** The game's validation defaults with every unset (undefined) field left out, as the board options take them. */
function definedValidation(validation: GameValidationDefaults | undefined): { [K in keyof GameValidationDefaults]?: Exclude<GameValidationDefaults[K], undefined> } {
  return Object.fromEntries(Object.entries(validation ?? {}).filter((entry) => entry[1] !== undefined));
}

interface ReadinessForAdmissionParams {
  globals: GlobalArgs;
  store: StateStore;
  runId: string;
  rev?: string | null | undefined;
  currentRev?: (() => string | null | undefined) | undefined;
  runner?: ReadinessRunner | undefined;
}

/**
 * Loads readiness for the next admission when it can happen (async, before
 * the admission transaction). Undefined for games without active ordering
 * or when an epoch already has admitted targets.
 */
export async function readinessForAdmission(params: ReadinessForAdmissionParams): Promise<EpochReadiness | undefined> {
  return runPromise(readinessForAdmissionEffect(params));
}

export const readinessForAdmissionEffect = (params: ReadinessForAdmissionParams) => Effect.gen(function* () {
  if (!orderingActive(gameOrdering(params.globals.game)?.mode)) return undefined;
  if (!(yield* fromSync(() => schedulerAdmissionPending(params.store, params.runId)))) return undefined;
  return yield* prepareEpochReadinessEffect({
    globals: params.globals,
    rev: params.rev === undefined ? readinessRevision(params.globals.repoRoot) : params.rev,
    currentRev: params.currentRev,
    runner: params.runner,
  });
});
/**
 * Writes the run's revision-bound readiness artifact without admitting (a
 * paused boundary after Sync), so the dashboard and settlement read readiness
 * at the accepted head rather than the previous admission's.
 */
export function refreshReadinessArtifact(params: {
  globals: GlobalArgs;
  graphDbPath: string;
  runId: string;
  store: StateStore;
  readiness: EpochReadiness;
}): boolean {
  const gameId = params.globals.game?.gameId ?? params.globals.gameId;
  const stackOnly = stackOnlyIndexForGame(params.store, { gameId: gameId ?? null, stackFramePolicy: params.globals.game?.matching?.stackFramePolicy ?? null });
  const unverified = completionHoldsAtHead(params.store, params.globals, gameId);
  const readiness = boardReadinessOptions(params.readiness);
  const board = loadKnowledgeBoardSnapshot(params.globals.repoRoot, {
    graphDbPath: params.graphDbPath,
    ...(params.globals.game ? { validation: params.globals.game.validation } : {}),
    ...(stackOnly ? { stackOnly } : {}),
    ...(unverified ? { unverified } : {}),
    ...(unverified && gameId ? { unverifiedSingleChange: singleChangeUnverifiedKeys(params.store, gameId) } : {}),
    ...(readiness ? { readiness } : {}),
  });
  return recordReadinessArtifact(params.store, { runId: params.runId, gameId, board });
}

/**
 * Steering-gated games (SMS): targets with no completion credit at the
 * checkout's HEAD, the same holds settlement and sync withhold: active
 * `unverified_match` rows and latest rollbacks no certifying rev of which is
 * an ancestor of HEAD. Undefined without an active gate (Melee: nothing read).
 */
function completionHoldsAtHead(store: StateStore, globals: GlobalArgs, gameId: string | null | undefined): UnverifiedIndex | undefined {
  const holds = steeringCompletionHolds(store, { gameId: gameId ?? null, steeringGate: globals.game?.matching?.steeringGate ?? null }, globals.repoRoot);
  return holds?.at(readinessRevision(globals.repoRoot));
}

export function reconcileOrphanedEpochTargets(
  store: StateStore,
  epoch: Pick<SchedulerEpochRecord, "id">,
  progress: Pick<EpochProgressSummary, "ordinal">,
): { added: number; removed: number } {
  return runSync(reconcileOrphanedEpochTargetsEffect(store, epoch, progress));
}

export const reconcileOrphanedEpochTargetsEffect = (
  store: StateStore,
  epoch: Pick<SchedulerEpochRecord, "id">,
  progress: Pick<EpochProgressSummary, "ordinal">,
) => Effect.gen(function* () {
  const result = yield* fromSync(() => reconcileEpochTargetJobs(store, { epochId: epoch.id }));
  if (result.added > 0 || result.removed > 0) {
    yield* Console.error(
      `[run-loop] epoch ${progress.ordinal}: job coverage reconciled (+${result.added} / -${result.removed})`,
    );
  }
  return { added: result.added, removed: result.removed };
});

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function schedulerEpochConfigFromArgs(
  globals: GlobalArgs,
  _args: Map<string, string | true>,
  params: { workerPoolSize: number },
): SchedulerEpochConfig {
  const workerPoolSize = Math.max(1, nonNegativeInt(params.workerPoolSize));
  const validation = globals.game?.validation;
  const configuredCap = _args.has("--epoch-target-cap")
    ? Number(_args.get("--epoch-target-cap"))
    : undefined;
  return {
    workerPoolSize,
    freshReportGate: validation?.epochAdmissionFreshReportGate ?? true,
    // epochTargetCap limits admission to the first N board candidates; unset admits all.
    epochTargetCap: configuredCap !== undefined && Number.isFinite(configuredCap)
      ? Math.max(0, Math.floor(configuredCap))
      : null,
  };
}

const assertFreshBoardReport = (params: Pick<EnsureSchedulerEpochParams, "globals" | "graphDbPath">) => Effect.gen(function* () {
  const configuredPath = params.globals.game?.validation.reportPath ?? "build/GALE01/report.json";
  const reportPath = isAbsolute(configuredPath) ? configuredPath : resolve(params.globals.repoRoot, configuredPath);
  if (!(yield* fromSync(() => existsSync(reportPath)))) {
    return yield* admissionError(`Epoch admission refused: objdiff report is missing: ${reportPath}`);
  }
  yield* Effect.acquireUseRelease(
    fromSync(() => openKnowledgeGraph(params.graphDbPath)),
    (graph) => Effect.gen(function* () {
      const provenance = yield* fromSync(() => readReportProvenance(graph));
      if (!provenance) {
        return yield* admissionError(`Epoch admission refused: knowledge board has no objdiff report provenance; rebuild the knowledge graph from ${reportPath}`);
      }
      const provenancePathDiffers = resolve(provenance.path) !== resolve(reportPath);
      const reportSha256 = yield* fromSync(() => createHash("sha256").update(readFileSync(reportPath)).digest("hex"));
      if (reportSha256 !== provenance.sha256) {
        const reportMtimeMs = yield* fromSync(() => statSync(reportPath).mtimeMs);
        return yield* admissionError(
          `Epoch admission refused: objdiff report does not match knowledge board provenance ` +
            (provenancePathDiffers ? `(knowledge board was built from ${provenance.path}, expected ${reportPath}; ` : "(") +
            `report sha256 ${reportSha256}, board sha256 ${provenance.sha256}, ` +
            `report mtime ${reportMtimeMs}, board source mtime ${provenance.mtimeMs}); rebuild the knowledge graph`,
        );
      }
      if (provenancePathDiffers) {
        yield* Console.info(`knowledge board provenance path differs (built from ${provenance.path}); content sha matches`);
      }
    }),
    (graph) => Effect.sync(() => graph.db.close()),
  );
});

// EnsureSchedulerEpochParams stays a TypeScript type: it uses the imported type SchedulerEpochConfig.
export interface EnsureSchedulerEpochParams {
  /** Prepare membership without changing paused intent or acquiring worker authority. */
  prepareOnly?: boolean;
  config: SchedulerEpochConfig;
  globals: GlobalArgs;
  graphDbPath: string;
  runId: string;
  store: StateStore;
  /** The epoch's class readiness, loaded beforehand (`readinessForAdmission`); absent leaves admission unchanged. */
  readiness?: EpochReadiness;
}

/** Without readiness nothing can be readiness-blocked, so admission always yields an epoch. */
export function ensureSchedulerEpochFromBoard(params: EnsureSchedulerEpochParams & { readiness?: undefined }): SchedulerEpochEnsureResult;
export function ensureSchedulerEpochFromBoard(params: EnsureSchedulerEpochParams): SchedulerEpochEnsureOutcome;
export function ensureSchedulerEpochFromBoard(params: EnsureSchedulerEpochParams): SchedulerEpochEnsureOutcome {
  return runSync(ensureSchedulerEpochFromBoardEffect(params));
}

/**
 * The admission transaction. It runs as BEGIN IMMEDIATE (it writes), or joins
 * the caller's open transaction, where `db.transaction` opened a deferred one.
 */
export const ensureSchedulerEpochFromBoardEffect = (params: EnsureSchedulerEpochParams) =>
  immediateTransactionEffect(params.store.db, Effect.gen(function* () {
    const gameId = params.globals.game?.gameId ?? params.globals.gameId;
    const harness = gameId ? yield* getHarnessStateEffect(params.store.db, gameId) : null;
    if (params.prepareOnly) {
      const lease = gameId ? (yield* getDispatchStateEffect(params.store, gameId))?.active_workflow : null;
      if (!harness || !gameId || harness.execution.desired !== "paused" || harness.execution.workflow !== "none" || lease || (yield* fromSync(() => activeWorkerCount(params.store, params.runId))) > 0) {
        return yield* admissionError("Epoch preparation requires a paused harness with no active workflow, lease, or workers");
      }
    }
    if (harness && ((!params.prepareOnly && harness.execution.desired !== "run") || harness.execution.workflow === "sync" || harness.execution.status === "blocked" || harness.execution.blockers.length > 0 || Object.values(harness.readiness).some(value => value !== "ready"))) {
      return yield* admissionError("Epoch admission refused: harness is paused, synchronizing, or has unresolved readiness blockers");
    }
    let epoch = yield* fromSync(() => activeSchedulerEpoch(params.store, params.runId));
    let progress = epoch ? yield* schedulerEpochProgressEffect(params.store, epoch.id) : null;
    let admission: EpochAdmissionResult | undefined;
    if ((!progress || progress.admitted === 0) && (params.config.freshReportGate ?? true)) {
      yield* assertFreshBoardReport(params);
    }
    // stop_at_frame games (SMS): a function whose only difference is the stack frame is done.
    const stackOnly = yield* fromSync(() => stackOnlyIndexForGame(params.store, {
      gameId: gameId ?? null,
      stackFramePolicy: params.globals.game?.matching?.stackFramePolicy ?? null,
    }));
    // Steering-gated games (SMS): held functions (unverified, uncertified rollback) are claimable at 100% and never retired as done.
    const unverified = yield* fromSync(() => completionHoldsAtHead(params.store, params.globals, gameId));
    const readiness = boardReadinessOptions(params.readiness);
    const board = yield* fromSync(() => loadKnowledgeBoardSnapshot(params.globals.repoRoot, {
      graphDbPath: params.graphDbPath,
      ...(params.globals.game ? { validation: params.globals.game.validation } : {}),
      ...(stackOnly ? { stackOnly } : {}),
      ...(unverified && unverified.size > 0 ? { unverified } : {}),
      ...(unverified && unverified.size > 0 && gameId ? { unverifiedSingleChange: singleChangeUnverifiedKeys(params.store, gameId) } : {}),
      ...(readiness ? { readiness } : {}),
    }));
    if (!progress || progress.admitted === 0) {
      const candidates = params.config.epochTargetCap == null
        ? board.candidates
        : board.candidates.slice(0, params.config.epochTargetCap);
      // Blocked-only: park before any epoch exists (an empty epoch would go straight to settlement).
      if (!epoch && (board.blocked?.length ?? 0) > 0 && selectEpochAdmissionCandidates({ candidates }).selected.length === 0) {
        yield* fromSync(() => recordReadinessParked(params.store, { runId: params.runId, gameId, board, producer: "scheduler" }));
        const parked: ReadinessBlockedOnlyResult = { kind: "readiness_blocked_only", blocked: board.blocked ?? [], readiness: board.readiness ?? null };
        return parked;
      }
      const admittingEpoch = epoch ?? (yield* fromSync(() => startSchedulerEpoch(params.store, params.runId, params.config)));
      epoch = admittingEpoch;
      admission = yield* admitEpochTargetsEffect(params.store, {
        epochId: admittingEpoch.id,
        runId: params.runId,
        candidates,
        workerPoolSize: params.config.workerPoolSize,
      });
      progress = yield* schedulerEpochProgressEffect(params.store, admittingEpoch.id);
      yield* fromSync(() => recordReadinessArtifact(params.store, { runId: params.runId, gameId, board, epochId: admittingEpoch.id }));
    }
    if (!epoch || !progress) return yield* admissionError("Scheduler epoch admission did not produce an epoch");
    const admittedEpoch = epoch;
    const admittedProgress = progress;

    const validation = definedValidation(params.globals.game?.validation);
    const availabilityRefresh = yield* fromSync(() => refreshEpochTargetAvailability(params.store, admittedEpoch.id, {
      exactTargetKeys: stackOnly
        ? new Set([
            ...loadExactTargetKeys(params.globals.repoRoot, { ...validation, ...(unverified ? { unverified } : {}) }),
            ...loadStackOnlyTargetKeys(params.globals.repoRoot, { ...validation, stackOnly, ...(unverified ? { unverified } : {}) }),
          ])
        : loadExactTargetKeys(params.globals.repoRoot, { ...validation, ...(unverified ? { unverified } : {}) }),
    }));
    if (harness && gameId && (admission || !params.prepareOnly)) {
      const current = yield* getHarnessStateEffect(params.store.db, gameId);
      if (!current) return yield* admissionError("Epoch admission refused: harness is paused, synchronizing, or has unresolved readiness blockers");
      const eventId = `${params.prepareOnly ? "epoch-prepared" : "epoch-admitted"}:${admittedEpoch.id}`;
      if (!(yield* fromSync(() => params.store.db.query("SELECT event_id FROM harness_timeline_entries WHERE game_id = ? AND event_id = ?").get(gameId, eventId)))) {
        yield* transitionHarnessStateEffect(params.store.db, { gameId, expectedRevision: current.identity.revision, commandId: eventId,
          patch: { execution: params.prepareOnly ? { workflow: "none", status: "paused" } : { workflow: "run", status: "active" }, history: { run_id: params.runId, epoch_id: admittedEpoch.id } },
          boundary: { eventId, kind: params.prepareOnly ? "epoch_prepared" : "epoch_admitted", outcome: params.prepareOnly ? "prepared_paused" : "admitted", runId: params.runId, epochId: admittedEpoch.id,
            evidence: { accepted_head: current.source.head, admitted: admittedProgress.admitted } },
        });
      }
    }
    const finalEpoch = (yield* fromSync(() => activeSchedulerEpoch(params.store, params.runId))) ?? admittedEpoch;
    const finalProgress = yield* schedulerEpochProgressEffect(params.store, finalEpoch.id);
    const ensured: SchedulerEpochEnsureResult = {
      epoch: finalEpoch,
      admission,
      availabilityRefresh,
      progress: finalProgress,
    };
    return ensured;
  }));

interface RunSchedulerTickOptions {
  ownsSchedulerCondition?: boolean | undefined;
  /** Epoch-start revision for readiness (default: the checkout's HEAD). */
  readinessRev?: string | null | undefined;
  readinessRunner?: ReadinessRunner | undefined;
}

export async function runSchedulerTick(
  globals: GlobalArgs,
  args: Map<string, string | true>,
  options: RunSchedulerTickOptions = {},
): Promise<SchedulerTickResult> {
  return runPromise(runSchedulerTickEffect(globals, args, options));
}

export const runSchedulerTickEffect = (
  globals: GlobalArgs,
  args: Map<string, string | true>,
  options: RunSchedulerTickOptions = {},
) => Effect.acquireUseRelease(
  Effect.map(openStateEffect(globals.stateDir), (store) => ({ store, observedRunId: "" })),
  (held) => Effect.gen(function* () {
    const { store } = held;
    const ownsSchedulerCondition = options.ownsSchedulerCondition ?? true;
    const runId = stringArg(args, "--run-id", (yield* getLatestRunEffect(store))?.id ?? "");
    if (!runId) return yield* admissionError("No run found. Run init-run first.");
    const run = yield* getRunEffect(store, runId);
    if (!run) return yield* admissionError(`Run not found: ${runId}`);
    yield* assertSchedulableRunEffect(run, "tick");
    held.observedRunId = runId;
    if (ownsSchedulerCondition) yield* setRunSchedulerConditionEffect(store, runId, "planning");

    const event = yield* fromSync(() => nextUnhandledEvent(store, runId));
    if (!event) {
      const epoch = yield* fromSync(() => activeSchedulerEpoch(store, runId));
      if (epoch) yield* reconcileOrphanedEpochTargetsEffect(store, epoch, yield* schedulerEpochProgressEffect(store, epoch.id));
      const idle: SchedulerTickResult = { runId, status: "no_unhandled_events" };
      return idle;
    }
    const eventType = String(event.eventType ?? event.event_type ?? "");
    const workerPoolSize = Math.max(1, nonNegativeInt(run.desiredWorkers));
    const graphDbPath = stringArg(args, "--graph-db", globals.graphDbPath ?? resourceGraphDbPath());
    let epochResult: SchedulerEpochEnsureResult | null = null;
    if (!booleanArg(args, "--no-start-epoch") || (yield* fromSync(() => activeSchedulerEpoch(store, runId)))) {
      const readiness = yield* readinessForAdmissionEffect({ globals, store, runId, rev: options.readinessRev, runner: options.readinessRunner });
      const outcome = yield* ensureSchedulerEpochFromBoardEffect({
        config: schedulerEpochConfigFromArgs(globals, args, { workerPoolSize }),
        globals,
        graphDbPath,
        runId,
        store,
        ...(readiness ? { readiness } : {}),
      });
      if (isReadinessBlockedOnly(outcome)) {
        yield* fromSync(() => markEventHandled(store, String(event.id)));
        const parked: SchedulerTickResult = {
          runId,
          status: "readiness_blocked_only",
          readinessBlocked: outcome.blocked.length,
          handledEvent: event.id,
          eventType,
          eventProducer: String(event.producer ?? ""),
          eventCreatedAt: String(event.createdAt ?? event.created_at ?? ""),
          schedulerTargetUpdates: 0,
          dryRun: globals.dryRunAgents,
        };
        return parked;
      }
      epochResult = outcome;
      yield* reconcileOrphanedEpochTargetsEffect(store, outcome.epoch, outcome.progress);
    }
    yield* fromSync(() => markEventHandled(store, String(event.id)));
    const targetPressure = yield* fromSync(() => targetPressureSnapshot(store, runId));
    const activeWorkers = yield* fromSync(() => activeWorkerCount(store, runId));

    const result: SchedulerTickResult = {
      runId,
      handledEvent: event.id,
      eventType,
      eventProducer: String(event.producer ?? ""),
      eventCreatedAt: String(event.createdAt ?? event.created_at ?? ""),
      schedulerTargetUpdates: epochResult?.admission?.admitted ?? 0,
      schedulerEpoch: epochResult?.progress,
      epochAdmission: epochResult?.admission,
      epochAvailabilityRefresh: epochResult?.availabilityRefresh,
      targetPressure: {
        activeWorkers,
        admittedTargets: targetPressure.admittedTargets,
        schedulableTargets: targetPressure.schedulableTargets,
        unhandledEvents: targetPressure.unhandledEvents,
      },
      dryRun: globals.dryRunAgents,
    };
    return result;
  }),
  // finally: settle the scheduler condition the tick took, then close the store.
  (held) => Effect.gen(function* () {
    const ownsSchedulerCondition = options.ownsSchedulerCondition ?? true;
    if (held.observedRunId && ownsSchedulerCondition) yield* setRunSchedulerConditionEffect(held.store, held.observedRunId, "idle");
  }).pipe(Effect.ensuring(Effect.sync(() => held.store.db.close())), Effect.orDie),
);

export async function tick(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(tickEffect(globals, args));
}

export const tickEffect = (globals: GlobalArgs, args: Map<string, string | true>) => Effect.gen(function* () {
  yield* Console.log(JSON.stringify(yield* runSchedulerTickEffect(globals, args), null, 2));
});
