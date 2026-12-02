import { assertSandboxAdmissionEffect } from "@server/core/harness-state/sandbox-admission.js";
import { assertSteeringGatePreflightEffect } from "@server/core/validation/steering/steering-preflight.js";
import { getHarnessState } from "@server/core/harness-state/state.js";
import { resolve } from "node:path";
import { resourceGraphDbPath } from "@server/core/knowledge";
import { getDispatchState, heartbeatDispatchEffect } from "@server/core/harness-state";
import { getLatestRunEffect, getRunEffect, setRunSchedulerConditionEffect } from "@server/core/harness-runtime/run-state/runs.js";
import {
  activeWorkerCount,
  activeSchedulerEpoch,
  addEvent,
  blockingWorkerOutputIntegrationCount,
  getLatestRun,
  getRun,
  isDesiredWorkerCount,
  markEventHandled,
  nextUnhandledEvent,
  openState,
  admittedTargetCount,
  readRunDesiredWorkers,
  schedulerEpochProgress,
  schedulableTargetCount,
  setRunSchedulerCondition,
  unhandledEventCount,
  borrowState,
  isStateStoreClosedError,
  stateStoreCloseInfo,
  type EpochProgressSummary,
  type StateStore,
} from "@server/core/harness-runtime/run-state";
import { withBusyRetry } from "@server/core/orchestrator-state";
import type { EpochSettlementResult } from "@server/core/harness-runtime/phases/running/epochs";
import { processWorkerOutputIntegrationQueue, processWorkerOutputIntegrationQueueEffect } from "@server/core/harness-runtime/phases/running/integration/worker-output-queue.js";
import { gameOrdering } from "@server/core/tools/ordering.js";
import { editScopePolicyFromGame } from "@server/core/validation/edit-scope/edit-scope.js";
import {
  booleanArg,
  numberArg,
  stringArg,
  syncMergePolicyArg,
  librarianConsumerFlag,
  modelNodeFlags,
  workerSummaryFlag,
  writeSetIntegrationFlags,
  type GlobalArgs,
  type ModelNodeFlags,
  type WriteSetIntegrationFlags,
} from "@server/core/game-registry/runtime-options.js";
import type { AdvisoryAdjudicationConfig } from "@server/core/agent-catalog/agents/running/worker/advisory-adjudication/config.js";
import { assertSchedulableRunEffect } from "@server/core/harness-runtime/phases/running/jobs/shared.js";
import { settleRunOnExitEffect } from "@server/core/harness-runtime/phases/running/jobs/settle-supervised-run.js";
import {
  ensureSchedulerEpochFromBoard,
  isReadinessBlockedOnly,
  readinessForAdmission,
  reconcileOrphanedEpochTargets,
  runSchedulerTick,
  schedulerEpochConfigFromArgs,
  type SchedulerTickResult,
} from "@server/core/harness-runtime/phases/running/scheduler/tick.js";
import { resolveBaseRevEffect, resolveWorkerAdvisoryMode } from "@server/core/harness-runtime/phases/running/workers/worker-cycle.js";
import {
  startSteeringExplainConsumer,
  type SteeringExplainConsumerHandle,
  type SteeringExplainConsumerParams,
} from "@server/core/validation/jobs/steering-explain.js";
import { startJobConsumer, type JobConsumerHandle } from "@server/core/job-queue/consumer.js";
import { defaultConfigureCommand } from "@server/core/job-queue/executor.js";
import { reconcileSandboxes } from "@server/core/job-queue/sandbox-lifecycle.js";
import { DaytonaSandboxProvider, type SandboxProvider } from "@server/core/job-queue/sandbox.js";
import type { JobRecord, TaskOutcome } from "@server/core/job-queue/types.js";
import {
  DEFAULT_SANDBOX_SLEEP_DEBOUNCE_MS,
  reapWorkerJobsEffect,
  requeueAdmittedWorkerJob,
  workerJobDescriptor,
  workerKernelOps,
  type WorkerJobRunContext,
} from "@server/core/harness-runtime/phases/running/workers/worker-job.js";
import { runKnowledgeMaintenance, type KnowledgeMaintenanceProgressEvent } from "@server/core/knowledge/jobs/kg.js";
import { startWorkerSummaryProcessor } from "@server/core/knowledge-v2/summarizer-job/index.js";
import { startLibrarianConsumerLane } from "@server/core/knowledge-v2/librarian/lane.js";
import { startModelNodeLanesIfEnabled, type ModelNodeLanes } from "@server/core/model-node-work/index.js";
import { recoverActiveClaims } from "@server/core/harness-runtime/phases/running/jobs/recover-claims.js";
import { workerTtlSecondsEffect } from "@server/core/harness-runtime/phases/running/worker-ttl.js";
import { runEpochBoundary, type KnowledgeProgressReporter } from "./epoch-boundary.js";
import { probeWorkerProvider, type ProviderProbeResult } from "@server/infrastructure/agent-runtime/provider-probe.js";
import { fromPromise, reason, Rejected, runPromise, runSync, tryCatch } from "@server/core/shared/run";
import { Config, Console, Data, Effect, Exit, Option, Schema } from "effect"

/** The run loop was refused: a missing lease id or run, or a bad provider circuit flag. */
export class RunLoopError extends Data.TaggedError("RunLoopError")<{ readonly message: string }> {}

const runLoopError = (message: string) => new RunLoopError({ message });

const WorkerResultSummary = Schema.Struct({
  workerStateId: Schema.mutableKey(Schema.String),
  lifecycleStatus: Schema.mutableKey(Schema.String),
  bestCheckpointId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  exact: Schema.mutableKey(Schema.Boolean),
  error: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  errorKind: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
type WorkerResultSummary = typeof WorkerResultSummary.Type

const WorkerError = Schema.Struct({
  workerId: Schema.mutableKey(Schema.String),
  error: Schema.mutableKey(Schema.String)
})
type WorkerError = typeof WorkerError.Type

export function workerJobClaimRecoveryFilters(job: JobRecord): {
  claimIdFilter: string | undefined;
  workerIdFilter: string | undefined;
} {
  return {
    claimIdFilter: typeof job.payload.target_claim_id === "string" ? job.payload.target_claim_id : undefined,
    workerIdFilter: typeof job.payload.worker_id === "string" ? job.payload.worker_id : undefined,
  };
}

const KnowledgeMaintenanceError = Schema.Struct({
  error: Schema.mutableKey(Schema.String)
})
type KnowledgeMaintenanceError = typeof KnowledgeMaintenanceError.Type

const EpochError = Schema.Struct({
  error: Schema.mutableKey(Schema.String)
})
type EpochError = typeof EpochError.Type

const TargetPressureSnapshot = Schema.Struct({
  admittedTargets: Schema.mutableKey(Schema.Number),
  activeWorkers: Schema.mutableKey(Schema.Number),
  maxWorkers: Schema.mutableKey(Schema.Number),
  openSlots: Schema.mutableKey(Schema.Number),
  runningWorkers: Schema.mutableKey(Schema.Number),
  schedulableTargets: Schema.mutableKey(Schema.Number)
})
type TargetPressureSnapshot = typeof TargetPressureSnapshot.Type

const BoundaryErrorEpoch = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  ordinal: Schema.mutableKey(Schema.Number),
  admitted: Schema.mutableKey(Schema.Number),
  finished: Schema.mutableKey(Schema.Number),
  attemptCount: Schema.mutableKey(Schema.Number),
  nextAttemptAt: Schema.mutableKey(Schema.NullOr(Schema.String)),
  terminal: Schema.mutableKey(Schema.Boolean)
})
type BoundaryErrorEpoch = typeof BoundaryErrorEpoch.Type

export const BoundaryRetryLogState = Schema.Struct({
  deadline: Schema.mutableKey(Schema.String),
  phase: Schema.mutableKey(Schema.Literals(["waiting", "due"]))
})
export type BoundaryRetryLogState = typeof BoundaryRetryLogState.Type

// RunLoopResult stays a TypeScript type: it uses the imported type EpochProgressSummary.
export interface RunLoopResult {
  runId: string;
  mode: "run_loop";
  stoppedReason: string;
  iterations: number;
  idleIterations: number;
  desiredWorkers: number;
  maxWorkers: number;
  schedulerTicks: number;
  epochSettlement: boolean;
  epochsSettled: number;
  schedulerEpoch?: EpochProgressSummary | null;
  epochAdmissions: number;
  epochAvailabilityRefreshes: number;
  epochTargetsAdmitted: number;
  epochErrors: EpochError[];
  epochPaused: boolean;
  lastEpoch?: EpochSettlementResult | undefined;
  epochTargetsMadeAvailable: number;
  workersStarted: number;
  workerResults: WorkerResultSummary[];
  workerErrors: WorkerError[];
  knowledgeMaintenanceRuns: Record<string, unknown>[];
  knowledgeMaintenanceErrors: KnowledgeMaintenanceError[];
  integrationDrains: number;
  dryRun: boolean;
  finalStatus: {
    activeWorkers: number;
    admittedTargets: number;
    schedulableTargets: number;
    unhandledEvents: number;
  };
}

// TriggerAgentResult stays a TypeScript type: it uses RunLoopResult, which stays a TypeScript type.
export type TriggerAgentResult = RunLoopResult;

export interface RunLoopDeps {
  sandboxProvider?: SandboxProvider;
  providerProbe?: () => Promise<ProviderProbeResult>;
  /** Test seam: the worker job's task executor and sandbox provisioning; production passes nothing. */
  workerJobDeps?: Pick<NonNullable<Parameters<typeof workerJobDescriptor>[1]>, "executor" | "provisionSandbox">;
  /** Test seam: starts the background steering-explain consumer (default `startSteeringExplainConsumer`). */
  steeringExplainConsumer?: (params: SteeringExplainConsumerParams) => SteeringExplainConsumerHandle;
}

/** How long shutdown waits for in-flight explain jobs; past it they are cancelled and requeued. */
const STEERING_EXPLAIN_DRAIN_MS = 30_000;

export function providerCircuitConfigFromArgs(args: Map<string, string | true>) {
  return runSync(providerCircuitConfigFromArgsEffect(args));
}

export const providerCircuitConfigFromArgsEffect = (args: Map<string, string | true>) => Effect.gen(function* () {
  const positive = (flag: string, fallback: number): Effect.Effect<number, RunLoopError> => {
    const value = numberArg(args, flag, fallback);
    return !Number.isFinite(value) || value < 1 || !Number.isInteger(value)
      ? Effect.fail(runLoopError(`${flag} must be a positive integer`))
      : Effect.succeed(value);
  };
  return {
    threshold: yield* positive("--provider-outage-threshold", 6),
    windowSeconds: yield* positive("--provider-outage-window-seconds", 300),
    probeIntervalSeconds: Math.min(300, yield* positive("--provider-probe-interval-seconds", 60)),
  };
});

const ProviderCircuitEvent = Schema.Literals(["provider_circuit_opened", "provider_probe", "provider_circuit_closed"])
type ProviderCircuitEvent = typeof ProviderCircuitEvent.Type

export function createProviderCircuitBreaker(
  config: ReturnType<typeof providerCircuitConfigFromArgs>,
  deps: {
    probe: () => Promise<ProviderProbeResult>;
    emit: (event: ProviderCircuitEvent, payload: Record<string, unknown>) => void;
    now?: () => number;
    log?: (message: string) => void;
  },
) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.error(message));
  let outages: number[] = [];
  let openedAt: number | null = null;
  let nextProbeAt: number | null = null;
  let intervalSeconds = config.probeIntervalSeconds;
  let probing = false;
  const snapshot = () => ({
    state: openedAt === null ? "closed" : "open",
    opened_at: openedAt === null ? null : new Date(openedAt).toISOString(),
    next_probe_at: nextProbeAt === null ? null : new Date(nextProbeAt).toISOString(),
    probe_interval_seconds: intervalSeconds,
    outage_count: outages.length,
    threshold: config.threshold,
    window_seconds: config.windowSeconds,
  });
  // probeIfDue stays a Promise method: the run loop chains it with .then/.finally, and it never rejects (a probe failure is a value).
  return {
    isOpen: () => openedAt !== null,
    snapshot,
    recordClosure(errorKind: string | undefined): void {
      if (errorKind !== "provider_outage") return;
      const at = now();
      outages = outages.filter((time) => time >= at - config.windowSeconds * 1_000);
      outages.push(at);
      if (openedAt !== null || outages.length < config.threshold) return;
      openedAt = at;
      intervalSeconds = config.probeIntervalSeconds;
      nextProbeAt = at + intervalSeconds * 1_000;
      deps.emit("provider_circuit_opened", snapshot());
      log(`[run-loop] provider circuit opened: ${outages.length} outages; waiting ${intervalSeconds}s before probe`);
    },
    async probeIfDue(): Promise<boolean> {
      if (openedAt === null || probing || nextProbeAt === null || now() < nextProbeAt) return false;
      probing = true;
      try {
        let result: ProviderProbeResult;
        try { result = await deps.probe(); }
        catch (error) { result = { success: false, error: error instanceof Error ? error.message : String(error) }; }
        if (!result.success) {
          intervalSeconds = Math.min(300, intervalSeconds * 2);
          nextProbeAt = now() + intervalSeconds * 1_000;
        }
        deps.emit("provider_probe", { ...snapshot(), success: result.success, error: result.error ?? null, probed_at: new Date(now()).toISOString() });
        log(`[run-loop] provider circuit probe ${result.success ? "succeeded" : `failed; retry in ${intervalSeconds}s`}`);
        if (result.success) {
          openedAt = null;
          nextProbeAt = null;
          outages = [];
          deps.emit("provider_circuit_closed", snapshot());
          log("[run-loop] provider circuit closed: resuming worker claims");
        }
        return true;
      } finally { probing = false; }
    },
  };
}

/**
 * Records the run's widening policy (always, so it is auditable even at its
 * default) and, when any model-node feature is on, the model-node policies.
 * With adjudication and the knowledge feed both off the payload is exactly
 * today's (plan §11 #14). An enforce request also records the mode workers
 * will run, resolved by the worker's own rule, and warns once when it is
 * downgraded to shadow.
 */
export function recordRunLoopFlags(
  store: StateStore,
  runId: string,
  flags: { writeSetFlags: WriteSetIntegrationFlags; nodeFlags: ModelNodeFlags },
  options: { advisoryConfig?: AdvisoryAdjudicationConfig; warn?: (message: string) => void } = {},
): void {
  const { writeSetFlags, nodeFlags } = flags;
  const enforce = nodeFlags.advisoryAdjudication === "enforce"
    ? resolveWorkerAdvisoryMode("enforce", options.advisoryConfig)
    : null;
  const modelNodesOn = nodeFlags.advisoryAdjudication !== "off" || nodeFlags.checkpointKnowledgeFeed === "on";
  const flagEvent = addEvent(store, runId, "write_set_integration_flags", "run-loop", {
    write_set_widening: writeSetFlags.writeSetWidening,
    ...(modelNodesOn && {
      advisory_adjudication: nodeFlags.advisoryAdjudication,
      ...(enforce && {
        advisory_adjudication_effective: enforce.mode,
        ...(enforce.downgradedReason && { advisory_adjudication_downgraded_reason: enforce.downgradedReason }),
      }),
      checkpoint_knowledge_feed: nodeFlags.checkpointKnowledgeFeed,
      checkpoint_knowledge_cap: nodeFlags.checkpointKnowledgeCap,
    }),
    created_by: "run-loop",
  });
  markEventHandled(store, flagEvent);
  if (enforce?.downgradedReason) {
    (options.warn ?? console.warn)(
      `[advisory-adjudication] enforce requested; running shadow (${enforce.downgradedReason}). ` +
        "Calibrate and write qualified thresholds to enable enforce.",
    );
  }
}

export function startWorkerSummaryIfEnabled(params: {
  args: Map<string, string | true>;
  store: StateStore;
  runId: string;
  globals: GlobalArgs;
  gameId?: string | undefined;
  shouldClaim?: (() => boolean) | undefined;
  onFatalError?: ((cause: unknown, context: { job: JobRecord | null; operation: string }) => void) | undefined;
  onShutdownAbandoned?: ((count: number) => void) | undefined;
  start?: typeof startWorkerSummaryProcessor;
}): ((options?: { maxWaitMs?: number }) => Promise<void>) | null {
  if (!workerSummaryFlag(params.args)) return null;
  const { store, runId, globals, gameId, shouldClaim, onFatalError, onShutdownAbandoned } = params;
  const flagEvent = addEvent(store, runId, "worker_summary_flag_recorded", "run-loop", {
    worker_summary: true,
    created_by: "run-loop",
  });
  markEventHandled(store, flagEvent);
  return (params.start ?? startWorkerSummaryProcessor)(store, { globals }, {
    ...(gameId === undefined ? {} : { gameId }),
    ...(shouldClaim ? { shouldClaim } : {}),
    ...(onFatalError ? { onFatalError } : {}),
    ...(onShutdownAbandoned ? { onShutdownAbandoned } : {}),
  });
}

export function startLibrarianConsumerIfEnabled(params: {
  args: Map<string, string | true>;
  store: StateStore;
  runId: string;
  globals: GlobalArgs;
  gameId?: string | undefined;
  shouldClaim?: (() => boolean) | undefined;
  start?: typeof startLibrarianConsumerLane;
}): ((options?: { maxWaitMs?: number }) => Promise<void>) | null {
  if (!librarianConsumerFlag(params.args)) return null;
  const { store, runId, globals, gameId, shouldClaim } = params;
  const flagEvent = addEvent(store, runId, "librarian_consumer_flag_recorded", "run-loop", {
    librarian_consumer: true,
    created_by: "run-loop",
  });
  markEventHandled(store, flagEvent);
  return (params.start ?? startLibrarianConsumerLane)({
    runId,
    globals,
    ...(gameId === undefined ? {} : { gameId }),
    ...(shouldClaim ? { shouldClaim } : {}),
  });
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function epochOrdinalForBoundary(
  store: StateStore,
  schedulerEpochId: string | undefined,
  fallback: number,
): number {
  if (!schedulerEpochId) return fallback;
  const row = store.db
    .query<{ ordinal: number }, [string]>("SELECT ordinal FROM epochs WHERE id = ?")
    .get(schedulerEpochId);
  return row?.ordinal ?? fallback;
}

export function sandboxSleepConfigFromArgs(args: Map<string, string | true>): {
  sandboxSleep: boolean;
  sandboxSleepDebounceMs: number;
} {
  return {
    sandboxSleep: !booleanArg(args, "--no-sandbox-sleep"),
    sandboxSleepDebounceMs: nonNegativeInt(
      numberArg(args, "--sandbox-sleep-debounce-ms", DEFAULT_SANDBOX_SLEEP_DEBOUNCE_MS),
    ),
  };
}

function targetPressureSnapshotForRunLoop(params: {
  maxWorkers: number;
  inFlightWorkers: number;
  runId: string;
  store: StateStore;
}): TargetPressureSnapshot {
  const activeWorkers = activeWorkerCount(params.store, params.runId);
  const openSlots = Math.max(0, params.maxWorkers - params.inFlightWorkers);
  return {
    admittedTargets: admittedTargetCount(params.store, params.runId),
    activeWorkers,
    maxWorkers: params.maxWorkers,
    openSlots,
    runningWorkers: params.inFlightWorkers,
    schedulableTargets: schedulableTargetCount(params.store, params.runId),
  };
}

function boundaryErrorEpoch(store: StateStore, runId: string): BoundaryErrorEpoch | null {
  if (activeSchedulerEpoch(store, runId)) return null;
  const row = withBusyRetry(
    () =>
      store.db
        .query(
          `
            SELECT id, ordinal, status, boundary_status, admitted_count, finished_count,
                   boundary_attempt_count, boundary_next_attempt_at
            FROM epochs
            WHERE run_id = ?
              AND admitted_count > 0
              AND COALESCE(boundary_status, '') NOT LIKE 'manual_discarded%'
            ORDER BY ordinal DESC
            LIMIT 1
          `,
        )
        .get(runId) as Record<string, unknown> | undefined,
  );
  return row && String(row.status) === "error"
    ? {
        id: String(row.id),
        ordinal: Number(row.ordinal),
        admitted: Number(row.admitted_count ?? 0),
        finished: Number(row.finished_count ?? 0),
        attemptCount: Number(row.boundary_attempt_count ?? 0),
        nextAttemptAt: row.boundary_next_attempt_at == null ? null : String(row.boundary_next_attempt_at),
        terminal: String(row.boundary_status) === "retry_exhausted",
      }
    : null;
}

/**
 * The latest epoch settled with saved evidence but its boundary Sync never ran: an
 * operator hold, or a process that died between the save point and Sync. Resume
 * relaunches that boundary instead of admitting over it; its close moves it off.
 */
export function heldBoundarySyncEpoch(store: StateStore, runId: string): { id: string; ordinal: number } | null {
  if (activeSchedulerEpoch(store, runId)) return null;
  const row = withBusyRetry(
    () =>
      store.db
        .query(
          `SELECT id, ordinal, status, boundary_status FROM epochs
           WHERE run_id = ? AND COALESCE(boundary_status, '') NOT LIKE 'manual_discarded%'
           ORDER BY ordinal DESC LIMIT 1`,
        )
        .get(runId) as Record<string, unknown> | undefined,
  );
  if (!row || String(row.status) !== "completed" || !["sync_pending", "sync_held"].includes(String(row.boundary_status))) return null;
  const evidence = withBusyRetry(() =>
    store.db
      .query(
        `SELECT 1 FROM events WHERE run_id = ? AND event_type = 'epoch_checkpoint_progress'
           AND json_extract(payload_json, '$.phase') = 'epoch_settled_evidence' AND json_extract(payload_json, '$.epoch_id') = ? LIMIT 1`,
      )
      .get(runId, String(row.id)),
  );
  return evidence ? { id: String(row.id), ordinal: Number(row.ordinal) } : null;
}

function isBoundarySettled(boundaryError: BoundaryErrorEpoch, noActiveWork: boolean): boolean {
  return boundaryError.finished >= boundaryError.admitted || noActiveWork;
}

export function epochBoundaryWorkPending(
  store: StateStore,
  runId: string,
  at = new Date(),
  noActiveWork = false,
): boolean {
  const activeEpoch = activeSchedulerEpoch(store, runId);
  if (activeEpoch) {
    const progress = schedulerEpochProgress(store, activeEpoch.id);
    return progress.remaining === 0 && progress.claimed === 0;
  }
  const failedBoundary = boundaryErrorEpoch(store, runId);
  return failedBoundary !== null &&
    !failedBoundary.terminal &&
    isBoundarySettled(failedBoundary, noActiveWork) &&
    (!failedBoundary.nextAttemptAt || Date.parse(failedBoundary.nextAttemptAt) <= at.getTime());
}

function knowledgeProgressReporter(
  store: StateStore,
  runId: string,
  params: Parameters<KnowledgeProgressReporter>[2],
): (event: KnowledgeMaintenanceProgressEvent) => void {
  return (event) => {
    try {
      addEvent(store, runId, "knowledge_maintenance_progress", "run-loop", {
        lane: params.lane,
        mode: params.mode ?? null,
        epoch_id: params.epochId ?? null,
        epoch_ordinal: params.epochOrdinal ?? null,
        repo_root: params.repoRoot ?? event.repo_root ?? null,
        stage: event.stage,
        status: event.status,
        tool: event.tool ?? null,
        command: event.command ?? null,
        reason: event.reason ?? null,
        exit_code: event.exit_code ?? null,
        duration_ms: event.duration_ms ?? null,
        summary: event.summary ?? null,
        error: event.error ?? null,
        progress_created_at: event.created_at,
        created_by: "run-loop",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[run-loop] knowledge progress event failed: ${message}`);
    }
  };
}

function cloneArgs(args: Map<string, string | true>, entries: [string, string | true][]): Map<string, string | true> {
  const next = new Map(args);
  for (const [key, value] of entries) next.set(key, value);
  return next;
}

function knowledgeMaintenanceArgs(args: Map<string, string | true>, runId: string, runPrAgentByDefault: boolean): Map<string, string | true> {
  const next = new Map<string, string | true>([["--run-id", runId]]);
  for (const key of [
    "--agent-state-enrichment",
    "--graph-db",
    "--knowledge-curator-enrichment",
    "--no-pr-index",
    "--no-rebuild",
    "--no-run-pr-agent",
    "--no-tool-index",
    "--no-tool-runners",
    "--progress-only",
    "--pr-jobs",
    "--pr-limit",
    "--rerun-existing-prs",
    "--run-pr-agent",
    "--sources",
    "--worker-limit",
  ]) {
    const value = args.get(key);
    if (value !== undefined) next.set(key, value);
  }
  if (runPrAgentByDefault && !next.has("--run-pr-agent") && !next.has("--no-run-pr-agent")) next.set("--run-pr-agent", true);
  if (next.has("--run-pr-agent") && !next.has("--pr-limit")) next.set("--pr-limit", "8");
  return next;
}

function knowledgeMaintenanceIntervalMs(globals: GlobalArgs, args: Map<string, string | true>): number {
  if (booleanArg(args, "--no-knowledge-maintenance")) return 0;
  const fallback = globals.dryRunAgents ? 0 : 5 * 60_000;
  return Math.max(0, Math.floor(numberArg(args, "--knowledge-maintenance-interval-ms", fallback)));
}

export function createKnowledgeMaintenanceClock(intervalMs: number, initializedAt = Date.now()): {
  isDue: (now?: number) => boolean;
  markCompleted: (now?: number) => void;
} {
  let lastCompletedAt = intervalMs > 0 ? 0 : initializedAt;
  return {
    isDue: (now = Date.now()) => intervalMs > 0 && now - lastCompletedAt >= intervalMs,
    markCompleted: (now = Date.now()) => { lastCompletedAt = now; },
  };
}

function integrationRetryDue(store: StateStore, runId: string): boolean {
  return Boolean(
    store.db
      .query("SELECT 1 FROM jobs WHERE kind = 'integration' AND run_id = ? AND status = 'waiting' AND next_attempt_at <= ? LIMIT 1")
      .get(runId, new Date().toISOString()),
  );
}

export async function waitForRestingTrigger(
  idleSleepMs: number,
  extras: Array<Promise<void> | null> = [],
  sleepFor: (ms: number) => Promise<void> = sleep,
): Promise<void> {
  return runPromise(waitForRestingTriggerEffect(idleSleepMs, extras, sleepFor));
}

/** Rests until the sleep ends or any live task settles; the tasks are the loop's own Promises. */
export const waitForRestingTriggerEffect = (
  idleSleepMs: number,
  extras: Array<Promise<void> | null> = [],
  sleepFor: (ms: number) => Promise<void> = sleep,
) => {
  const live = extras.filter((task): task is Promise<void> => task != null);
  return Effect.asVoid(fromPromise(() => live.length === 0 ? sleepFor(idleSleepMs) : Promise.race([sleepFor(idleSleepMs), ...live])));
};

export function boundaryRetryRest(
  store: StateStore,
  runId: string,
  idleSleepMs: number,
  now = Date.now(),
  noActiveWork = false,
): { ordinal: number; nextAttemptAt: string; sleepMs: number } | null {
  const boundaryError = boundaryErrorEpoch(store, runId);
  if (
    !boundaryError ||
    boundaryError.terminal ||
    !isBoundarySettled(boundaryError, noActiveWork) ||
    !boundaryError.nextAttemptAt
  ) return null;
  const retryAt = Date.parse(boundaryError.nextAttemptAt);
  if (!Number.isFinite(retryAt) || retryAt <= now) return null;
  return {
    ordinal: boundaryError.ordinal,
    nextAttemptAt: boundaryError.nextAttemptAt,
    sleepMs: Math.min(idleSleepMs, retryAt - now),
  };
}

export function boundaryRetryLogTransition(
  previous: BoundaryRetryLogState | null,
  retry: { ordinal: number; nextAttemptAt: string },
  phase: "waiting" | "due",
  sleepMs = 0,
): { state: BoundaryRetryLogState; message: string | null } {
  const state = { deadline: retry.nextAttemptAt, phase } satisfies BoundaryRetryLogState;
  if (previous?.deadline === state.deadline && previous.phase === state.phase) {
    return { state, message: null };
  }
  return {
    state,
    message: phase === "waiting"
      ? `[run-loop] epoch ${retry.ordinal}: boundary retry due at ${retry.nextAttemptAt}, sleeping ${sleepMs}ms`
      : `[run-loop] epoch ${retry.ordinal}: boundary retry due at ${retry.nextAttemptAt}, retrying now`,
  };
}

export function launchBoundaryRetryIfDue(
  store: StateStore,
  runId: string,
  launch: (trigger: string, schedulerEpochId: string) => void,
  now = Date.now(),
  noActiveWork = false,
): boolean {
  const boundaryError = boundaryErrorEpoch(store, runId);
  if (
    !boundaryError ||
    boundaryError.terminal ||
    !isBoundarySettled(boundaryError, noActiveWork) ||
    (boundaryError.nextAttemptAt && Date.parse(boundaryError.nextAttemptAt) > now)
  ) return false;
  launch(`retry scheduler epoch ${boundaryError.ordinal} boundary`, boundaryError.id);
  return true;
}

export function shouldEvaluateEpochBoundary(params: {
  boundaryError: boolean;
  epochPaused: boolean;
  runningEpoch: boolean;
}): boolean {
  return !params.runningEpoch && (params.boundaryError || !params.epochPaused);
}

export function selectRunLoopSchedulerCondition(params: {
  blocked: boolean;
  boundary: boolean;
  planning: boolean;
  fallback: "planning" | "dispatching" | "waiting";
}): "blocked" | "boundary" | "planning" | "dispatching" | "waiting" {
  if (params.blocked) return "blocked";
  if (params.boundary) return "boundary";
  if (params.planning) return "planning";
  return params.fallback;
}

/**
 * Live worker-count control: a change to the run's stored desired_workers (from
 * set-desired-workers or the dashboard) becomes the claim limit, uncapped by the
 * spawn-time --max-workers. Null while the stored value is unchanged or outside 1..256.
 */
export function liveWorkerConcurrency(stored: number | null, lastStored: number): number | null {
  return stored !== lastStored && isDesiredWorkerCount(stored) ? stored : null;
}

function schedulerTickArgs(
  args: Map<string, string | true>,
  params: { runId: string },
): Map<string, string | true> {
  return cloneArgs(args, [
    ["--run-id", params.runId],
    ["--no-start-epoch", true],
  ]);
}

export async function runRunLoop(
  globals: GlobalArgs,
  args: Map<string, string | true>,
  deps: RunLoopDeps = {},
): Promise<RunLoopResult> {
  return runPromise(runRunLoopEffect(globals, args, deps));
}

/**
 * The run loop: one Effect that drives the loop's own Promise tasks (worker
 * settlement, integration drains, epoch boundaries, scheduler ticks), which it
 * starts without waiting and joins at the end. Its try/catch/finally became
 * `body`, the failure record and `cleanup`, run in that order.
 */
export const runRunLoopEffect = (
  globals: GlobalArgs,
  args: Map<string, string | true>,
  deps: RunLoopDeps = {},
) => Effect.gen(function* () {
  const store = openState(globals.stateDir);
  const borrowedStore = borrowState(store);
  const gameId = globals.game?.gameId ?? globals.gameId;
  // Integration scope gate: the resolved game's ordering policy (null = off).
  // Without a resolved game the queue resolves the run's game itself.
  const integrationOrdering = globals.game ? { ordering: editScopePolicyFromGame({ ordering: gameOrdering(globals.game) }) } : {};
  let observedRunId = "";
  const workerResults: WorkerResultSummary[] = [];
  const workerErrors: WorkerError[] = [];
  const schedulerResults: SchedulerTickResult[] = [];
  const knowledgeMaintenanceRuns: Record<string, unknown>[] = [];
  const knowledgeMaintenanceErrors: KnowledgeMaintenanceError[] = [];
  let runningScheduler: Promise<void> | null = null;
  let runningKnowledgeMaintenance: Promise<void> | null = null;
  let runningProviderProbe: Promise<void> | null = null;
  let startupSandboxReconciliation: Promise<unknown> | null = null;
  let stoppedReason = "running";
  let stopRequested = false;
  let iterations = 0;
  let idleIterations = 0;
  let workersStarted = 0;
  let integrationDrains = 0;
  let workerConsumerForCleanup: JobConsumerHandle | null = null;
  let steeringExplainForCleanup: SteeringExplainConsumerHandle | null = null;
  let runLoopFailure: unknown = null;
  let fatalStateError: unknown = null;
  let abandonedBackgroundBorrowers = 0;
  let stopWorkerSummary: ((options?: { maxWaitMs?: number }) => Promise<void>) | null = null;
  let stopLibrarianConsumer: ((options?: { maxWaitMs?: number }) => Promise<void>) | null = null;
  let modelNodeLanes: ModelNodeLanes | null = null;
  let runLoopWakeResolve: (() => void) | null = null;
  const stop = () => {
    stopRequested = true;
    stoppedReason = "signal";
  };
  const onFatalStateError = (
    cause: unknown,
    context: { job: JobRecord | null; operation: string },
  ): void => {
    if (fatalStateError || !isStateStoreClosedError(cause)) return;
    fatalStateError = cause;
    stopRequested = true;
    stoppedReason = "database_closed";
    const close = stateStoreCloseInfo(store);
    const observedStack = cause instanceof Error ? cause.stack ?? cause.message : String(cause);
    console.error(
      `[run-loop] shared StateStore closed during ${context.operation}` +
        `${context.job ? ` for ${context.job.jobId}` : ""}; exiting immediately\n` +
        `Close recorded at: ${close?.closedAt ?? "unknown"}\n` +
        `${close?.stack ?? "No StateStore close stack was recorded"}\n` +
        `Closed-database error:\n${observedStack}`,
    );
    runLoopWakeResolve?.();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  const body = Effect.gen(function* () {
    const leaseId = stringArg(args, "--lease-id", "").trim();
    if (!leaseId) return yield* runLoopError("run-loop requires --lease-id");
    const runId = stringArg(args, "--run-id", (yield* getLatestRunEffect(store))?.id ?? "");
    if (!runId) return yield* runLoopError("No run found. Run init-run first.");
    const run = yield* getRunEffect(store, runId);
    if (!run) return yield* runLoopError(`Run not found: ${runId}`);
    yield* assertSchedulableRunEffect(run, "run-loop");
    const sessionGameId = run.gameId ?? globals.game?.gameId ?? globals.gameId;
    // Start and resume both pass here: enforce needs a clean steering backfill under the integration head.
    const sessionScope = {
      ...(globals.game ? { game: globals.game } : {}),
      ...(sessionGameId === undefined ? {} : { gameId: sessionGameId }),
    };
    yield* assertSteeringGatePreflightEffect(store, { ...sessionScope, repoRoot: globals.repoRoot, command: "run-loop" });
    if (!globals.dryRunAgents) {
      yield* assertSandboxAdmissionEffect(store, {
        ...sessionScope,
        ...(globals.sandboxProfile === undefined ? {} : { profile: globals.sandboxProfile }),
      });
    }
    const sandboxProvider = deps.sandboxProvider
      ?? (Option.getOrUndefined(yield* Config.option(Config.String("DAYTONA_API_KEY")))?.trim() ? new DaytonaSandboxProvider() : undefined);
    const sandboxDeps = sandboxProvider ? { sandboxProvider } : {};
    if (sessionGameId) {
      // Deleting a stalled Daytona sandbox can take minutes per sandbox. Reconciliation only
      // touches sandboxes listed before any claim, so workers start without waiting for it.
      startupSandboxReconciliation = reconcileSandboxes(store, { gameId: sessionGameId }, sandboxDeps)
        .catch((cause) => console.warn("[sandbox] startup reconciliation failed", cause));
    }
    observedRunId = runId;
    setRunSchedulerCondition(store, runId, "idle");

    const maxIterations = booleanArg(args, "--once") ? 1 : numberArg(args, "--max-iterations", 0);
    const maxIdleIterations = numberArg(args, "--max-idle-iterations", 0);
    const idleSleepMs = numberArg(args, "--idle-sleep-ms", 5_000);
    const providerCircuit = createProviderCircuitBreaker(yield* providerCircuitConfigFromArgsEffect(args), {
      probe: deps.providerProbe ?? (() => probeWorkerProvider({ provider: globals.provider, model: globals.model })),
      emit: (event, payload) => {
        const eventId = addEvent(store, runId, event, "run-loop", {
          ...payload, provider: globals.provider, model: globals.model,
        });
        markEventHandled(store, eventId);
      },
    });
    const requestedMaxWorkers = numberArg(args, "--max-workers", run.desiredWorkers);
    let maxWorkers = Math.max(0, Math.min(run.desiredWorkers, requestedMaxWorkers));
    let observedDesiredWorkers = run.desiredWorkers;
    if (requestedMaxWorkers > run.desiredWorkers) {
      yield* Console.error(
        `[run-loop] --max-workers ${requestedMaxWorkers} exceeds run desired_workers ${run.desiredWorkers}; clamping to ${maxWorkers}. ` +
          `Raise the run's desired_workers (or re-init with --desired-workers) to use the full pool.`,
      );
    }
    const baseRev = yield* resolveBaseRevEffect(globals.repoRoot, stringArg(args, "--base-rev", "unknown"));
    const ttlSeconds = yield* workerTtlSecondsEffect(globals, args);
    const { sandboxSleep, sandboxSleepDebounceMs } = sandboxSleepConfigFromArgs(args);
    const postReturnCheckCommand = stringArg(args, "--post-return-check-command", "");
    const graphDbPath = stringArg(args, "--graph-db", globals.graphDbPath ?? resourceGraphDbPath());
    const writeSetFlags = writeSetIntegrationFlags(args);
    const nodeFlags = modelNodeFlags(args);
    recordRunLoopFlags(store, runId, { writeSetFlags, nodeFlags });
    stopWorkerSummary = startWorkerSummaryIfEnabled({
      args,
      store: borrowedStore,
      runId,
      globals,
      gameId,
      shouldClaim: () => !providerCircuit.isOpen() && getDispatchState(borrowedStore, gameId)?.active_workflow?.kind !== "sync",
      onFatalError: onFatalStateError,
      onShutdownAbandoned: (count) => {
        abandonedBackgroundBorrowers = Math.max(abandonedBackgroundBorrowers, count);
      },
    });
    stopLibrarianConsumer = startLibrarianConsumerIfEnabled({
      args,
      store: borrowedStore,
      runId,
      globals,
      gameId,
      shouldClaim: () => !providerCircuit.isOpen() && getDispatchState(borrowedStore, gameId)?.active_workflow?.kind !== "sync",
    });
    // Out-of-band model-node work (shadow adjudication, checkpoint knowledge):
    // durable jobs on their own lanes, never counted toward drain or idle exit.
    modelNodeLanes = startModelNodeLanesIfEnabled({
      store: borrowedStore,
      runId,
      globals,
      advisoryAdjudication: nodeFlags.advisoryAdjudication,
      checkpointKnowledgeFeed: nodeFlags.checkpointKnowledgeFeed === "on",
      checkpointKnowledgeCap: nodeFlags.checkpointKnowledgeCap,
      shouldClaim: () => !providerCircuit.isOpen() && getDispatchState(borrowedStore, gameId)?.active_workflow?.kind !== "sync",
      onFatalError: onFatalStateError,
      onShutdownAbandoned: (count) => {
        abandonedBackgroundBorrowers = Math.max(abandonedBackgroundBorrowers, count);
      },
    });
    const exitOnWorkerError = booleanArg(args, "--exit-on-worker-error");
    const workerThinkingLevel = stringArg(args, "--worker-thinking-level", globals.thinkingLevel);
    const workerConfigureCommand = stringArg(args, "--worker-configure-command", defaultConfigureCommand(globals));
    const maintenanceIntervalMs = knowledgeMaintenanceIntervalMs(globals, args);
    const epochSettlementEnabled = true;
    const schedulerEpochConfig = schedulerEpochConfigFromArgs(globals, args, { workerPoolSize: maxWorkers });
    const epochWorktreeDir = stringArg(args, "--epoch-worktree", resolve(globals.stateDir, "epoch_worktree"));
    const epochConfigureCommand = stringArg(args, "--epoch-configure-command", defaultConfigureCommand(globals));
    const epochLinkPaths = stringArg(args, "--epoch-link-paths", "orig")
      .split(",")
      .map((path) => path.trim())
      .filter(Boolean);
    const epochPauseThreshold = nonNegativeInt(numberArg(args, "--epoch-regression-pause-threshold", 12));
    const epochRequeueLimit = nonNegativeInt(numberArg(args, "--epoch-regression-requeue-limit", 32));
    const harnessDraftPrEnabled = !booleanArg(args, "--no-harness-draft-pr");
    const ciParityEnabled = !booleanArg(args, "--no-ci-parity");
    const preCommitGateEnabled = !booleanArg(args, "--no-pre-commit-gate");
    const preCommitAutofixEnabled = !booleanArg(args, "--no-precommit-autofix");
    const linkCompleteUnitsEnabled = booleanArg(args, "--link-complete-units");
    const boundarySyncEnabled = !booleanArg(args, "--no-boundary-sync");
    const syncMergePolicy = syncMergePolicyArg(args);
    const breakageGateEnabled = !booleanArg(args, "--no-breakage-gate");
    const boundaryBuildFixerEnabled = !booleanArg(args, "--no-boundary-build-fixer");
    const validation = globals.game?.validation;
    const boundaryRetry = {
      enabled: (validation?.epochBoundaryRetryEnabled ?? true) && !booleanArg(args, "--no-epoch-boundary-retry"),
      maxAttempts: Math.max(1, nonNegativeInt(numberArg(args, "--epoch-boundary-retry-max-attempts", validation?.epochBoundaryRetryMaxAttempts ?? 5))),
      baseMs: nonNegativeInt(numberArg(args, "--epoch-boundary-retry-base-ms", validation?.epochBoundaryRetryBaseMs ?? 120_000)),
      maxMs: nonNegativeInt(numberArg(args, "--epoch-boundary-retry-max-ms", validation?.epochBoundaryRetryMaxMs ?? 1_800_000)),
    };
    const fullKgMaintenanceMode = stringArg(args, "--full-kg-maintenance-mode", "full").trim().toLowerCase();
    let runningEpoch: Promise<void> | null = null;
    let epochsSettled = 0;
    let epochPaused = false;
    let lastEpoch: EpochSettlementResult | undefined;
    const epochErrors: EpochError[] = [];
    let epochTargetsMadeAvailable = 0;
    let epochAdmissions = 0;
    let epochAvailabilityRefreshes = 0;
    let epochTargetsAdmitted = 0;
    let lastSchedulerEpoch: EpochProgressSummary | null = null;
    const knowledgeMaintenanceClock = createKnowledgeMaintenanceClock(maintenanceIntervalMs);
    let schedulerBlocked = false;
    // Blocked-only parking: every remaining candidate is blocked by class
    // readiness. No epoch exists and no settlement runs; each iteration
    // reloads readiness (cached per revision) and retries admission, so an
    // integration that advances baseRev or an operator resume unparks it.
    let readinessParked: { blocked: number; rev: string | null } | null = null;
    const noteReadinessParked = (blocked: number, rev: string | null): void => {
      if (readinessParked?.blocked !== blocked || readinessParked.rev !== rev) {
        console.error(`[run-loop] admission parked at ${rev ?? "unknown revision"}: ${blocked} remaining target(s) blocked by class readiness; no epoch created`);
      }
      readinessParked = { blocked, rev };
    };
    let boundaryRetryLogState: BoundaryRetryLogState | null = null;
    let runningIntegrationDrain: Promise<void> | null = null;
    let integrationFlushPending = false;
    const pendingSettleWork = new Set<Promise<void>>();
    let settleWake = new Promise<void>((resolveWake) => { runLoopWakeResolve = resolveWake; });
    const resetSettleWake = (): void => {
      settleWake = new Promise<void>((resolveWake) => { runLoopWakeResolve = resolveWake; });
    };
    const workerCtx: WorkerJobRunContext = {
      store: borrowedStore,
      globals,
      runId,
      dispatchLeaseId: leaseId,
      baseRev,
      ttlSeconds,
      sandboxSleep,
      sandboxSleepDebounceMs,
      concurrencyLimit: maxWorkers,
      thinkingLevel: workerThinkingLevel,
      postReturnCheckCommand,
      workerConfigureCommand,
      graphDbPath,
      writeSetFlags,
      advisoryAdjudication: nodeFlags.advisoryAdjudication,
      workerIdPrefix: "runloop",
    };
    const handleWorkerJobSettled = (
      job: JobRecord,
      settle: { status: "succeeded" | "failed"; error?: string; outcome?: TaskOutcome },
    ): void => {
      const workerStateId = typeof job.payload.worker_state_id === "string" ? job.payload.worker_state_id : "";
      const workerId = typeof job.payload.worker_id === "string" ? job.payload.worker_id : workerStateId || job.jobId;
      const row = workerStateId
        ? store.db.query(`SELECT lifecycle_status, summary_json, best_checkpoint_id, exact, error_summary
            FROM worker_state WHERE id = ?`).get(workerStateId) as Record<string, unknown> | undefined
        : undefined;
      let summary: Record<string, unknown> = {};
      try { summary = JSON.parse(String(row?.summary_json ?? "{}")) as Record<string, unknown>; } catch { /* malformed summaries are reported from error_summary */ }
      const summaryError = summary.error && typeof summary.error === "object" ? summary.error as Record<string, unknown> : undefined;
      const errorKind = typeof summaryError?.kind === "string" ? summaryError.kind : undefined;
      providerCircuit.recordClosure(errorKind);
      // Durable source enqueue (SQL only) so the loop can exit right after this worker.
      if (workerStateId) modelNodeLanes?.afterWorkerSettled(workerStateId);
      const error = settle.error ?? (typeof row?.error_summary === "string" ? row.error_summary : undefined);
      workerResults.push({
        workerStateId,
        lifecycleStatus: String(row?.lifecycle_status ?? (settle.status === "failed" ? "error" : "unknown")),
        bestCheckpointId: typeof row?.best_checkpoint_id === "string" ? row.best_checkpoint_id : null,
        exact: Boolean(row?.exact),
        ...(error === undefined ? {} : { error }),
        ...(errorKind === undefined ? {} : { errorKind }),
      });
      workersStarted += 1;
      if (settle.status === "failed") {
        const recoveryFilters = workerJobClaimRecoveryFilters(job);
        let recoveryTask: Promise<void>;
        recoveryTask = recoverActiveClaims({
          globals,
          leaseId,
          store,
          runId,
          repoRoot: run.game?.repoRoot ?? globals.repoRoot,
          force: true,
          ...(recoveryFilters.claimIdFilter === undefined ? {} : { claimIdFilter: recoveryFilters.claimIdFilter }),
          ...(recoveryFilters.workerIdFilter === undefined ? {} : { workerIdFilter: recoveryFilters.workerIdFilter }),
          reason: `run-loop recovered failed worker job ${job.jobId}: ${(error ?? "unknown failure").slice(0, 500)}`,
          processIntegrations: false,
        }).then((recovery) => {
          const epochTargetId = typeof job.payload.claimed_epoch_target_id === "string"
            ? job.payload.claimed_epoch_target_id
            : "";
          if (epochTargetId) requeueAdmittedWorkerJob(store, epochTargetId);
          // Recovery queues the worker's integration job after this settle asked
          // for a drain, and that drain may already have run empty. Ask again:
          // the job holds its source_path unclaimable until it settles.
          if (recovery.workerOutputIntegration?.queued.length) {
            integrationFlushPending = true;
            runLoopWakeResolve?.();
          }
          const ownershipSkip = recovery.skippedActiveClaims.find((claim) =>
            claim.claimId === recoveryFilters.claimIdFilter && claim.reason === "worker_id_filter"
          );
          if (ownershipSkip) {
            console.error(
              `[run-loop] claim ${String(ownershipSkip.claimId)} now owned by ${String(ownershipSkip.workerId)}; skipping recovery for failed job ${job.jobId}`,
            );
          }
          workerErrors.push({ workerId, error: recovery.recoveredClaims > 0 ? `${error ?? "worker job failed"} (recovered ${recovery.recoveredClaims} active claim(s))` : error ?? "worker job failed" });
        }).catch((recoveryError) => {
          workerErrors.push({ workerId, error: `${error ?? "worker job failed"}; claim recovery failed: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}` });
        }).finally(() => pendingSettleWork.delete(recoveryTask));
        pendingSettleWork.add(recoveryTask);
        if (exitOnWorkerError && errorKind !== "provider_outage") { stopRequested = true; stoppedReason = "worker_error"; }
      } else if (String(row?.lifecycle_status ?? "") === "error") {
        workerErrors.push({ workerId, error: error ?? `Worker state closed as ${String(row?.lifecycle_status)}` });
        if (exitOnWorkerError && errorKind !== "provider_outage") { stopRequested = true; stoppedReason = "worker_error"; }
      }
      integrationFlushPending = true;
      runLoopWakeResolve?.();
    };
    const workerDescriptor = workerJobDescriptor(workerCtx, {
      ...deps.workerJobDeps,
      ...sandboxDeps,
      trackSandboxDeletion: (deletion) => {
        pendingSettleWork.add(deletion);
        void deletion.finally(() => pendingSettleWork.delete(deletion));
      },
    });
    const workerConsumer = startJobConsumer(borrowedStore, workerDescriptor, workerKernelOps(workerCtx), {
      intervalMs: 1_000,
      actor: "runner",
      runId,
      shouldClaim: () => !(maxIterations > 0 && iterations >= maxIterations) && !schedulerBlocked && !epochPaused
        && !providerCircuit.isOpen()
        && !runningEpoch && !runningIntegrationDrain
        && (gameId ? getHarnessState(store.db, gameId)?.execution.desired : undefined) !== "paused",
      onFatalError: onFatalStateError,
      onJobSettled: handleWorkerJobSettled,
    });
    workerConsumerForCleanup = workerConsumer;
    // Compiler-delta explain jobs (plan 3.4.1) drain in the background, in build sandboxes. Not worker
    // work: boundaries, idle exit and iteration counts never look at it.
    steeringExplainForCleanup = (deps.steeringExplainConsumer ?? startSteeringExplainConsumer)({
      store: borrowedStore,
      gameId,
      steeringGate: globals.game?.matching?.steeringGate ?? null,
      repoRoot: globals.repoRoot,
      workDir: resolve(globals.stateDir, "steering-explain", "work"),
      dryRun: globals.dryRunAgents,
    });
    const syncSchedulerCondition = (fallback: "planning" | "dispatching" | "waiting"): void => {
      setRunSchedulerCondition(
        store,
        runId,
        providerCircuit.isOpen() ? "waiting" : selectRunLoopSchedulerCondition({
          blocked: schedulerBlocked || epochPaused,
          boundary: Boolean(
            runningEpoch ||
              runningKnowledgeMaintenance ||
              runningIntegrationDrain,
          ),
          planning: Boolean(runningScheduler),
          fallback,
        }),
      );
    };
    while (!stopRequested) {
      const dispatchLease = yield* heartbeatDispatchEffect(store, {
        leaseId,
        ...(gameId === undefined ? {} : { gameId }),
      });
      schedulerBlocked = dispatchLease.status === "blocked";
      // The consumer re-reads the descriptor limit every tick: a raise claims more,
      // a cut stops new claims and lets in-flight workers finish.
      const liveWorkers = liveWorkerConcurrency(withBusyRetry(() => readRunDesiredWorkers(store, runId)), observedDesiredWorkers);
      if (liveWorkers !== null) {
        observedDesiredWorkers = liveWorkers;
        if (liveWorkers !== maxWorkers) {
          yield* Console.error(`[run-loop] worker concurrency ${maxWorkers} -> ${liveWorkers}`);
          maxWorkers = liveWorkers;
          workerCtx.concurrencyLimit = liveWorkers;
          workerDescriptor.concurrencyLimit = liveWorkers;
          schedulerEpochConfig.workerPoolSize = liveWorkers;
        }
      }
      const desiredPause = (gameId ? getHarnessState(store.db, gameId)?.execution.desired : undefined) === "paused";
      syncSchedulerCondition("planning");
      let didWork = false;
      resetSettleWake();
      if (providerCircuit.isOpen() && !runningProviderProbe) {
        runningProviderProbe = providerCircuit.probeIfDue().then((probed) => {
          if (probed) runLoopWakeResolve?.();
        }).finally(() => {
          runningProviderProbe = null;
        });
      }
      const reaped = yield* reapWorkerJobsEffect(store, workerCtx, sandboxDeps);
      if (reaped.recovered > 0) {
        yield* Console.error(`[run-loop] reaped worker jobs and recovered ${reaped.recovered} active claim(s)`);
        didWork = true;
      }
      // Reaped and expired claims queue their integration jobs without a drain;
      // each job holds its source_path unclaimable until it settles.
      if (reaped.recovered > 0 || reaped.expiredClaimsRecovered > 0) integrationFlushPending = true;
      // A drain otherwise starts only when a worker settles; an integration job in retry
      // backoff (e.g. a transient git index.lock) would wait for the next settle.
      if (!integrationFlushPending && !runningIntegrationDrain && integrationRetryDue(store, runId)) integrationFlushPending = true;
      if (integrationFlushPending && !runningIntegrationDrain) {
        integrationFlushPending = false;
        let task: Promise<void>;
        task = processWorkerOutputIntegrationQueue({
          dryRun: globals.dryRunAgents,
          leaseId,
          ...integrationOrdering,
          // Advance per commit, not only when the drain resolves: a drain that
          // throws after an applied job would otherwise leave baseRev behind a
          // commit whose job is already succeeded and no longer holds its file.
          onIntegrated: (integratedRev) => { workerCtx.baseRev = integratedRev; },
          repoRoot: globals.repoRoot,
          runId,
          stateDir: globals.stateDir,
          store,
        }).then((drainResult) => {
          integrationDrains += 1;
          // New workers base their sandboxes on the latest per-accept
          // integration commit; in-flight workers keep their original base.
          if (drainResult.headRev) workerCtx.baseRev = drainResult.headRev;
        })
          .catch((error) => console.error(`[run-loop] worker output integration drain failed: ${error instanceof Error ? error.message : String(error)}`))
          .finally(() => { if (runningIntegrationDrain === task) runningIntegrationDrain = null; });
        runningIntegrationDrain = task;
        didWork = true;
      }
      const noActiveWorkBeforeMaintenance = workerConsumer.inFlight() === 0 && pendingSettleWork.size === 0 && !integrationFlushPending;
      const boundaryWorkPendingBeforeMaintenance = epochBoundaryWorkPending(store, runId, new Date(), noActiveWorkBeforeMaintenance);
      const blockingIntegrationsBeforeMaintenance = blockingWorkerOutputIntegrationCount(store, runId);

      if (
        !providerCircuit.isOpen() &&
        !runningKnowledgeMaintenance &&
        !boundaryWorkPendingBeforeMaintenance &&
        blockingIntegrationsBeforeMaintenance === 0 &&
        knowledgeMaintenanceClock.isDue()
      ) {
        let task: Promise<void>;
        task = runKnowledgeMaintenance(globals, knowledgeMaintenanceArgs(args, runId, !globals.dryRunAgents), {
          progress: knowledgeProgressReporter(store, runId, { lane: "scheduled", mode: globals.dryRunAgents ? "dry_run" : "full", repoRoot: globals.repoRoot }),
          stateStore: borrowedStore,
        })
          .then((result) => {
            knowledgeMaintenanceRuns.push(result);
          })
          .catch((error) => {
            knowledgeMaintenanceErrors.push({ error: error instanceof Error ? error.message : String(error) });
          })
          .finally(() => {
            knowledgeMaintenanceClock.markCompleted();
            if (runningKnowledgeMaintenance === task) runningKnowledgeMaintenance = null;
          });
        runningKnowledgeMaintenance = task;
        syncSchedulerCondition("planning");
        didWork = true;
      }

      let emptyEpochBoundaryLaunched = false;
      const launchEpochSettlement = (trigger: string, schedulerEpochId?: string): void => {
        syncSchedulerCondition("planning");
        const epochOrdinal = epochOrdinalForBoundary(store, schedulerEpochId, epochsSettled + 1);
        const baseRevAtBoundaryStart = workerCtx.baseRev;
        let task: Promise<void>;
        task = runEpochBoundary({
          store,
          globals,
          args,
          runId,
          leaseId,
          trigger,
          schedulerEpochId,
          epochOrdinal,
          config: {
            epochConfigureCommand,
            epochLinkPaths,
            epochPauseThreshold,
            epochRequeueLimit,
            harnessDraftPrEnabled,
            ciParityEnabled,
            preCommitGateEnabled,
            preCommitAutofixEnabled,
            linkCompleteUnitsEnabled,
            boundarySyncEnabled,
            syncMergePolicy,
            breakageGateEnabled,
            boundaryBuildFixerEnabled,
            fullKgMaintenanceMode,
            writeSetFlags,
            schedulerEpochConfig,
            graphDbPath,
            epochWorktreeDir,
            boundaryRetry,
          },
          reportKnowledgeProgress: knowledgeProgressReporter,
        })
          .then((outcome) => {
            // Fresh or reconciled: enqueue this epoch's knowledge jobs now (SQL
            // only); the lane's catch-up reads stored rows, so it is idempotent.
            modelNodeLanes?.afterEpochBoundary(schedulerEpochId);
            // Workers base new worktrees on the latest epoch boundary commit.
            // Compare-and-set: the boundary sha was captured at snapshot time,
            // so if an integration drain or resolver advanced baseRev during
            // the (long) report build, the newer value wins.
            if (outcome.boundaryHeadSha && workerCtx.baseRev === baseRevAtBoundaryStart) {
              workerCtx.baseRev = outcome.boundaryHeadSha;
            }
            if (globals.dryRunAgents || outcome.boundaryResult || outcome.reconciled) epochsSettled += 1;
            if (outcome.boundaryResult) {
              lastEpoch = outcome.boundaryResult;
              epochPaused = outcome.paused || outcome.boundaryResult.repair.paused;
            }
            if (outcome.error) epochErrors.push({ error: outcome.error });
            if (outcome.ok && outcome.paused) {
              epochPaused = true;
              stopRequested = true;
              stoppedReason = "paused";
            }
            if (outcome.terminal) {
              epochPaused = true;
              schedulerBlocked = true;
              stopRequested = true;
              stoppedReason = "epoch_boundary_retry_exhausted";
            }
            if (outcome.knowledgeMaintenanceRun) knowledgeMaintenanceRuns.push(outcome.knowledgeMaintenanceRun);
            if (isReadinessBlockedOnly(outcome.nextEpoch)) {
              noteReadinessParked(outcome.nextEpoch.blocked.length, outcome.nextEpoch.readiness?.rev ?? null);
            } else if (outcome.nextEpoch) {
              readinessParked = null;
              const nextEpoch = outcome.nextEpoch;
              lastSchedulerEpoch = nextEpoch.progress;
              epochAdmissions += nextEpoch.admission?.admitted ?? 0;
              epochTargetsAdmitted += nextEpoch.admission?.admitted ?? 0;
              epochTargetsMadeAvailable += nextEpoch.admission?.admitted ?? 0;
              if ((nextEpoch.admission?.admitted ?? 0) > 0) {
                didWork = true;
              }
            }
          })
          .finally(() => {
            if (runningEpoch === task) runningEpoch = null;
          });
        runningEpoch = task;
      };
      // A boundary must not launch while a worker-output drain is applying:
      // the same iteration that settles the last worker starts a drain, and
      // the boundary's blocking-integration check would then throw a spurious
      // error epoch. The drain finishes fast; the next iteration launches.
      if (epochSettlementEnabled && !runningIntegrationDrain && !providerCircuit.isOpen()) {
        const boundaryError = boundaryErrorEpoch(store, runId);
        if (shouldEvaluateEpochBoundary({
          boundaryError: Boolean(boundaryError),
          epochPaused,
          runningEpoch: Boolean(runningEpoch),
        })) {
          const noActiveWork = workerConsumer.inFlight() === 0 && pendingSettleWork.size === 0 && !integrationFlushPending;
          const boundarySettled = boundaryError && isBoundarySettled(boundaryError, noActiveWork);
          const boundaryRetryDue = boundaryError && (!boundaryError.nextAttemptAt || Date.parse(boundaryError.nextAttemptAt) <= Date.now());
          const heldBoundary = !boundaryError && !desiredPause && !epochPaused ? heldBoundarySyncEpoch(store, runId) : null;
          if (boundaryError?.terminal) {
            epochPaused = true;
            schedulerBlocked = true;
            stopRequested = true;
            stoppedReason = "epoch_boundary_retry_exhausted";
          } else if (boundaryError && boundarySettled && boundaryRetryDue) {
            if (boundaryError.nextAttemptAt) {
              const transition = boundaryRetryLogTransition(boundaryRetryLogState, {
                ordinal: boundaryError.ordinal,
                nextAttemptAt: boundaryError.nextAttemptAt,
              }, "due");
              boundaryRetryLogState = transition.state;
              if (transition.message) yield* Console.error(transition.message);
            }
            didWork = true;
            launchBoundaryRetryIfDue(store, runId, launchEpochSettlement, Date.now(), noActiveWork);
          } else if (boundaryError && boundarySettled) {
            schedulerBlocked = true;
            syncSchedulerCondition("waiting");
          } else if (boundaryError) {
            didWork = true;
            schedulerBlocked = true;
            syncSchedulerCondition("planning");
            addEvent(store, runId, "epoch_boundary_waiting_for_recovery", "run-loop", {
              epoch_id: boundaryError.id,
              ordinal: boundaryError.ordinal,
              admitted: boundaryError.admitted,
              finished: boundaryError.finished,
              created_by: "run-loop",
            });
            yield* Console.error(
              `[run-loop] epoch ${boundaryError.ordinal}: boundary is still failed but only ${boundaryError.finished}/${boundaryError.admitted} targets are finished; waiting before admitting a new epoch`,
            );
          } else if (desiredPause) {
            // Stop claiming immediately, then capture a partial epoch only
            // after workers, their settlement callbacks, and integration drain.
            if (workerConsumer.inFlight() === 0 && pendingSettleWork.size === 0 && !integrationFlushPending) {
              const settledEpoch = activeSchedulerEpoch(store, runId);
              if (settledEpoch) {
                didWork = true;
                launchEpochSettlement("pause requested after active claims settled", settledEpoch.id);
              } else {
                stopRequested = true;
                stoppedReason = "paused";
              }
            }
          } else if (heldBoundary) {
            didWork = true;
            yield* Console.error(`[run-loop] epoch ${heldBoundary.ordinal}: settled with boundary Sync pending; resuming its boundary`);
            launchEpochSettlement("resume held boundary sync", heldBoundary.id);
          } else if (!epochPaused) {
            const readiness = yield* fromPromise(() => readinessForAdmission({
              globals, store, runId, rev: workerCtx.baseRev, currentRev: () => workerCtx.baseRev,
            }));
            const admissionOutcome = ensureSchedulerEpochFromBoard({
              config: schedulerEpochConfig,
              globals,
              graphDbPath,
              runId,
              store,
              ...(readiness ? { readiness } : {}),
            });
            if (isReadinessBlockedOnly(admissionOutcome)) {
              noteReadinessParked(admissionOutcome.blocked.length, admissionOutcome.readiness?.rev ?? null);
              syncSchedulerCondition("waiting");
            } else {
            readinessParked = null;
            const epochResult = admissionOutcome;
            const jobCoverageRepair = reconcileOrphanedEpochTargets(store, epochResult.epoch, epochResult.progress);
            if (jobCoverageRepair.added > 0 || jobCoverageRepair.removed > 0) {
              didWork = true;
            }
            lastSchedulerEpoch = epochResult.progress;
            epochAvailabilityRefreshes += 1;
            const admittedNow = epochResult.admission?.admitted ?? 0;
            const madeAvailableNow = epochResult.admission?.admitted ?? 0;
            if (admittedNow > 0) {
              epochAdmissions += 1;
              epochTargetsAdmitted += admittedNow;
            }
            if (madeAvailableNow > 0) didWork = true;
            epochTargetsMadeAvailable += madeAvailableNow;

            if (admittedNow > 0) {
              yield* Console.error(
                `[run-loop] epoch ${epochResult.progress.ordinal}: admitted ${admittedNow} new target(s); ` +
                  `${epochResult.progress.admitted} admitted, ${epochResult.progress.available} available`,
              );
              addEvent(store, runId, "epoch_admitted", "run-loop", {
                epoch_id: epochResult.epoch.id,
                ordinal: epochResult.progress.ordinal,
                admitted: epochResult.progress.admitted,
                admitted_now: admittedNow,
                available: epochResult.progress.available,
                created_by: "run-loop",
              });
            }

            if (
              epochResult.progress.remaining === 0 &&
              epochResult.progress.claimed === 0 &&
              workerConsumer.inFlight() === 0
            ) {
              didWork = true;
              emptyEpochBoundaryLaunched = epochResult.progress.admitted === 0;
              launchEpochSettlement(`scheduler epoch ${epochResult.progress.ordinal} completed`, epochResult.epoch.id);
            }
            }
          }
        }
      }

      const schedulerEvent = nextUnhandledEvent(store, runId);
      if (!providerCircuit.isOpen() && !schedulerBlocked && !desiredPause && !runningEpoch && !runningIntegrationDrain && !runningScheduler && schedulerEvent) {
        const tickArgs = schedulerTickArgs(args, { runId });
        let task: Promise<void>;
        task = runSchedulerTick(globals, tickArgs, { ownsSchedulerCondition: false, readinessRev: workerCtx.baseRev })
          .then((result) => {
            schedulerResults.push(result);
            if (result.schedulerEpoch) lastSchedulerEpoch = result.schedulerEpoch;
            const admittedByTick = result.epochAdmission?.admitted ?? 0;
            if (admittedByTick > 0) {
              epochAdmissions += 1;
              epochTargetsAdmitted += admittedByTick;
            }
            epochTargetsMadeAvailable += result.epochAdmission?.admitted ?? 0;
            if (result.epochAvailabilityRefresh) epochAvailabilityRefreshes += 1;
          })
          .catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            schedulerResults.push({
              runId,
              eventType: "scheduler_error",
              eventProducer: message,
            });
            if (message.startsWith("Epoch admission refused:")) {
              schedulerBlocked = true;
              epochPaused = true;
              console.error(`[run-loop] ${message}`);
            }
          })
          .finally(() => {
            if (runningScheduler === task) runningScheduler = null;
          });
        runningScheduler = task;
        syncSchedulerCondition("planning");
        didWork = true;
      }

      if (!providerCircuit.isOpen() && (didWork || workerConsumer.inFlight() === 0)) iterations += 1;
      if (providerCircuit.isOpen() || didWork || workerConsumer.inFlight() > 0 || runningEpoch || runningIntegrationDrain) idleIterations = 0;
      else idleIterations += 1;

      if (!providerCircuit.isOpen() && maxIdleIterations > 0 && idleIterations >= maxIdleIterations && unhandledEventCount(store, runId) === 0) {
        stoppedReason = "idle";
        break;
      }
      if (!providerCircuit.isOpen() && maxIterations > 0 && iterations >= maxIterations && workerConsumer.inFlight() === 0 && !runningEpoch && !runningIntegrationDrain && pendingSettleWork.size === 0) {
        stoppedReason = "max_iterations";
        break;
      }
      syncSchedulerCondition("waiting");
      const noActiveWorkAtRest = workerConsumer.inFlight() === 0 && pendingSettleWork.size === 0 && !integrationFlushPending;
      const retryRest = providerCircuit.isOpen() ? null : boundaryRetryRest(store, runId, idleSleepMs, Date.now(), noActiveWorkAtRest);
      // Keep heartbeating and checking probe deadlines even with a long normal idle sleep.
      const restingSleepMs = providerCircuit.isOpen() ? Math.min(Math.max(1, idleSleepMs), 1_000) : retryRest?.sleepMs ?? idleSleepMs;
      if (retryRest) {
        const transition = boundaryRetryLogTransition(boundaryRetryLogState, retryRest, "waiting", restingSleepMs);
        boundaryRetryLogState = transition.state;
        if (transition.message) yield* Console.error(transition.message);
      }
      yield* waitForRestingTriggerEffect(restingSleepMs, [
        settleWake,
        emptyEpochBoundaryLaunched ? null : runningEpoch,
        runningIntegrationDrain,
        runningKnowledgeMaintenance,
        runningScheduler,
      ]);
    }

    if (workerConsumer.inFlight() > 0) {
      // A stopped pool must not wedge for hours awaiting worker TTLs (workers
      // ignore SIGTERM). Give in-flight workers a short grace, then kill them;
      // claim recovery returns any interrupted active targets to admitted state.
      addEvent(store, runId, "pool_stopping", "run-loop", {
        reason: stoppedReason,
        running_workers: workerConsumer.inFlight(),
        created_by: "run-loop",
      });
      const grace = new Promise<void>((resolveGrace) => setTimeout(resolveGrace, 30_000));
      const stopPromise = workerConsumer.stop();
      yield* fromPromise(() => Promise.race([stopPromise, grace]));
      if (workerConsumer.inFlight() > 0) yield* fromPromise(() => workerConsumer.cancelAll());
      yield* fromPromise(() => stopPromise);
    } else {
      yield* fromPromise(() => workerConsumer.stop());
    }
    if (pendingSettleWork.size > 0) yield* fromPromise(() => Promise.allSettled([...pendingSettleWork]));
    if (runningIntegrationDrain) yield* fromPromise(() => runningIntegrationDrain);
    if (integrationFlushPending) {
      const finalDrain = yield* processWorkerOutputIntegrationQueueEffect({
        dryRun: globals.dryRunAgents,
        leaseId,
        ...integrationOrdering,
        repoRoot: globals.repoRoot,
        runId,
        stateDir: globals.stateDir,
        store,
      });
      if (finalDrain.headRev) workerCtx.baseRev = finalDrain.headRev;
      integrationDrains += 1;
      integrationFlushPending = false;
    }
    if (runningEpoch) yield* fromPromise(() => runningEpoch);
    if (runningScheduler) yield* fromPromise(() => runningScheduler);
    if (runningKnowledgeMaintenance) yield* fromPromise(() => runningKnowledgeMaintenance);
    if (runningProviderProbe) yield* fromPromise(() => runningProviderProbe);
    if (stoppedReason === "running") stoppedReason = "complete";
    const finalActiveSchedulerEpoch = activeSchedulerEpoch(store, runId);
    const finalSchedulerEpoch = lastSchedulerEpoch ?? (finalActiveSchedulerEpoch ? schedulerEpochProgress(store, finalActiveSchedulerEpoch.id) : null);

    const result: RunLoopResult = {
      runId,
      mode: "run_loop",
      stoppedReason,
      iterations,
      idleIterations,
      desiredWorkers: observedDesiredWorkers,
      maxWorkers,
      schedulerTicks: schedulerResults.filter((result) => result.status !== "no_unhandled_events").length,
      epochSettlement: epochSettlementEnabled,
      epochsSettled,
      schedulerEpoch: finalSchedulerEpoch,
      epochAdmissions,
      epochAvailabilityRefreshes,
      epochTargetsAdmitted,
      epochErrors,
      epochPaused,
      lastEpoch,
      epochTargetsMadeAvailable,
      workersStarted,
      workerResults,
      workerErrors,
      knowledgeMaintenanceRuns,
      knowledgeMaintenanceErrors,
      integrationDrains,
      dryRun: globals.dryRunAgents,
      finalStatus: {
        activeWorkers: activeWorkerCount(store, runId),
        admittedTargets: admittedTargetCount(store, runId),
        schedulableTargets: schedulableTargetCount(store, runId),
        unhandledEvents: unhandledEventCount(store, runId),
      },
    };
    return result;
  });
  // catch: record the failure (a closed store stops the loop as fatal), then rethrow after cleanup.
  const recordFailure = (cause: unknown) => Effect.sync(() => {
    runLoopFailure = cause;
    if (isStateStoreClosedError(cause)) {
      onFatalStateError(cause, { job: null, operation: "run-loop" });
    }
  });
  // finally: a cleanup failure replaces the loop's outcome, as a throw from finally did.
  const cleanup = Effect.gen(function* () {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    const consumer = workerConsumerForCleanup;
    if ((runLoopFailure || fatalStateError) && consumer?.inFlight()) {
      yield* tryCatch(fromPromise(() => consumer.cancelAll()), (cause) =>
        Console.error(`[run-loop] worker cancellation during error cleanup failed: ${cause instanceof Error ? cause.message : String(cause)}`));
    }
    if (consumer) {
      yield* tryCatch(fromPromise(() => consumer.stop()), (cause) =>
        Console.error(`[run-loop] worker consumer cleanup failed: ${cause instanceof Error ? cause.message : String(cause)}`));
    }
    // Before the store closes: stop claiming, wait for running explain jobs, and past the deadline abort
    // them and hand their claims back (queued again); `close` then keeps any late completion off the store.
    const steeringExplain = steeringExplainForCleanup;
    if (steeringExplain) {
      steeringExplain.stop();
      yield* tryCatch(
        Effect.gen(function* () {
          if (!(yield* fromPromise(() => steeringExplain.drain(STEERING_EXPLAIN_DRAIN_MS)))) {
            yield* Console.error(`[run-loop] steering-explain jobs still running after ${STEERING_EXPLAIN_DRAIN_MS} ms were cancelled and requeued`);
          }
        }),
        (cause) => Console.error(`[run-loop] steering-explain drain failed: ${cause instanceof Error ? cause.message : String(cause)}`),
      ).pipe(Effect.ensuring(Effect.sync(() => steeringExplain.close())));
    }
    if (runningProviderProbe) yield* fromPromise(() => runningProviderProbe);
    if (startupSandboxReconciliation) yield* fromPromise(() => startupSandboxReconciliation);
    const stopSummary = stopWorkerSummary;
    if (stopSummary) yield* fromPromise(() => stopSummary({ maxWaitMs: 15_000 }));
    const stopLibrarian = stopLibrarianConsumer;
    if (stopLibrarian) yield* fromPromise(() => stopLibrarian({ maxWaitMs: 15_000 }));
    // Final synchronous catch-up of both kinds, then stop the lanes.
    const lanes = modelNodeLanes;
    if (lanes) yield* fromPromise(() => lanes.stop({ maxWaitMs: 15_000 }));
    const closed = stateStoreCloseInfo(store);
    if (observedRunId && !closed) {
      yield* setRunSchedulerConditionEffect(store, observedRunId, "idle").pipe(Effect.catch((error) => {
        const cause = error instanceof Rejected ? error.cause : error;
        if (!isStateStoreClosedError(cause)) return Effect.fail(error);
        onFatalStateError(cause, { job: null, operation: "scheduler-condition-cleanup" });
        return Effect.void;
      }));
    }
    if (!stateStoreCloseInfo(store) && abandonedBackgroundBorrowers === 0) {
      store.db.close();
    } else if (!stateStoreCloseInfo(store) && abandonedBackgroundBorrowers > 0) {
      yield* Console.warn("[run-loop] leaving StateStore owner open because background knowledge still borrows it");
    }
  });
  const outcome = yield* Effect.exit(body);
  if (Exit.isFailure(outcome)) yield* recordFailure(reason(outcome.cause));
  yield* cleanup;
  return yield* outcome;
});

export async function runLoop(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(runLoopEffect(globals, args));
}

export const runLoopEffect = (globals: GlobalArgs, args: Map<string, string | true>) => Effect.gen(function* () {
  const leaseId = stringArg(args, "--lease-id", "").trim();
  const run = yield* Effect.exit(runRunLoopEffect(globals, args));
  const runError = Exit.isFailure(run) ? reason(run.cause) : null;
  const stoppedReason = Exit.isSuccess(run)
    ? run.value.stoppedReason
    : isStateStoreClosedError(runError) ? "database_closed" : "error";
  const settlement = yield* Effect.exit(settleRunOnExitEffect({ globals, args, leaseId, stoppedReason }));
  if (Exit.isFailure(settlement)) {
    if (Exit.isSuccess(run)) return yield* settlement;
    const settlementError = reason(settlement.cause);
    yield* Console.error(
      `[run-loop] exit settlement failed after preserving the original run-loop error: ` +
        `${settlementError instanceof Error ? settlementError.stack ?? settlementError.message : String(settlementError)}`,
    );
  }
  const result = yield* run;
  yield* Console.log(JSON.stringify(result, null, 2));
});
