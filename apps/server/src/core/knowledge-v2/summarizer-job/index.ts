import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";

import { workerSummarizerPrompt } from "@server/core/agent-catalog/agents/knowledge/worker-summarizer";
import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import {
  loadWorkerCondenseInput,
  type AttemptRecordCheckpointRow,
  type AttemptRecordWorkerCondenseInput,
} from "@server/core/knowledge/jobs/attempt-record.js";
import { knowledgeHarnessSessionId } from "@server/core/knowledge/jobs/harness-session.js";
import {
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  getJob,
  heartbeatJob,
} from "@server/core/job-queue/kernel.js";
import { startJobConsumer } from "@server/core/job-queue/consumer.js";
import type { JobKindDescriptor, JobQueueKernelOps, JobRecord, JobResult } from "@server/core/job-queue/types.js";
import { immediateTransactionEffect as orchestratorTransactionEffect, type StateStore } from "@server/core/orchestrator-state";
import { invariant } from "@server/core/shared/invariant";
import { fromPromise, fromSync, type Rejected, runPromise, runSync } from "@server/core/shared/run";
import { runMeleeKernelPiAgent as realRunPiAgent } from "@server/infrastructure/agent-runtime/kernel-pi-runner";
import { parseJsonObject } from "@server/infrastructure/agent-runtime/runtime";
import { createMeleeKernelSpawnContext } from "@server/infrastructure/kernel/bridge/spawn-context";
import {
  buildAttemptMechanicalRows,
  deriveWorkerRunIntegration,
  hasAttemptErrorSignal,
  attemptRunGameId,
  isRestorationCheckpoint,
  loadAttemptMatchHold,
  loadRestorationCertification,
  type AttemptSourceCheckpoint,
  type AttemptSourceCheckpointItem,
  type AttemptSourceIntegration,
  type AttemptSourceWorkerState,
} from "../ingest/attempts.js";
import { taskId } from "../ingest/common.js";
import { advanceWatermark, enqueueIndexTask, insertRunNarrative, insertWorkerRun, type KnowledgeStoreHandle } from "../records/index.js";
import { immediateTransaction } from "../storage/transaction.js";
import { openKnowledgeStore as realOpenKnowledgeStore, type KnowledgeStore } from "../storage/store.js";
import { buildTranscriptPacketEffect } from "./transcript.js";
import { Console, Data, Effect, Option, Schema } from "effect"
import { underTestRunner } from "./under-test-runner.js";
import { awaitWithDeadline } from "./deadline.js";

const KIND = "worker_summary" as const;
const CONCURRENCY_LIMIT = 16;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_STOP_MAX_WAIT_MS = 15_000;
const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_ATTEMPTS = 5;

const WorkerSource = Schema.Struct({
  worker_state_id: Schema.mutableKey(Schema.String),
  run_id: Schema.mutableKey(Schema.String),
  lifecycle_status: Schema.mutableKey(Schema.String),
  ended_at: Schema.mutableKey(Schema.NullOr(Schema.String)),
  game_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  trace_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  caused_by_event_id: Schema.mutableKey(Schema.NullOr(Schema.String))
})
type WorkerSource = typeof WorkerSource.Type

const NarrativeSubmission = Schema.Struct({
  submission_id: Schema.mutableKey(Schema.String),
  approach: Schema.mutableKey(Schema.String),
  outcome_reasoning: Schema.mutableKey(Schema.String)
})
type NarrativeSubmission = typeof NarrativeSubmission.Type

function hasTable(db: Database, name: string): boolean {
  return db.query<{ present: number }, [string]>(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name) !== null;
}

export const WorkerSummaryNarrative = Schema.Struct({
  run: Schema.mutableKey(Schema.Struct({ summary: Schema.mutableKey(Schema.String) })),
  submissions: Schema.mutableKey(Schema.mutable(Schema.Array(NarrativeSubmission))),
  notable_observations: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ observation: Schema.mutableKey(Schema.String), reusable_when: Schema.mutableKey(Schema.String) }))))
})
export type WorkerSummaryNarrative = typeof WorkerSummaryNarrative.Type

export interface WorkerSummaryHandlerDeps {
  globals: GlobalArgs;
  runPiAgent?: typeof realRunPiAgent;
  openKnowledgeStore?: (globals: GlobalArgs) => KnowledgeStore;
  log?: (message: string) => void;
}

export interface WorkerSummaryProcessorOptions {
  intervalMs?: number;
  leaseMs?: number;
  gameId?: string;
  shouldClaim?: () => boolean;
  onFatalError?: (cause: unknown, context: { job: JobRecord | null; operation: string }) => void;
  onShutdownAbandoned?: (count: number) => void;
}

/** A worker summary could not be produced: a missing worker state, a model failure or timeout, or an invalid narrative. */
export class WorkerSummaryError extends Data.TaggedError("WorkerSummaryError")<{ readonly message: string }> {}

/** The worker summarizer returned a narrative that does not fit the narrative schema or the run's submissions. */
export class NarrativeShapeError extends Data.TaggedError("NarrativeShapeError")<{ readonly message: string }> {}

const summaryError = (message: string) => new WorkerSummaryError({ message });
const shapeError = (message: string) => new NarrativeShapeError({ message });

export function enqueueWorkerSummaryForWorker(store: StateStore, workerStateId: string): JobRecord {
  return runSync(enqueueWorkerSummaryForWorkerEffect(store, workerStateId));
}

export const enqueueWorkerSummaryForWorkerEffect = (
  store: StateStore,
  workerStateId: string,
): Effect.Effect<JobRecord, WorkerSummaryError | Rejected> =>
  orchestratorTransactionEffect(store.db, Effect.gen(function* () {
    const source = yield* fromSync(() => store.db.query(`SELECT ws.id AS worker_state_id, ws.run_id, ws.lifecycle_status, ws.ended_at,
      r.game_id, r.trace_id, r.caused_by_event_id
      FROM worker_state ws JOIN runs r ON r.id = ws.run_id WHERE ws.id = ?`).get(workerStateId) as WorkerSource | null);
    if (!source || source.ended_at === null) return yield* summaryError(`Completed worker state not found: ${workerStateId}`);
    const gameId = source.game_id ?? "melee";
    const at = source.ended_at;
    return yield* fromSync(() => enqueueJob(store, {
      kind: KIND,
      dedupeKey: workerStateId,
      gameId,
      runId: source.run_id,
      payload: { worker_state_id: workerStateId, run_id: source.run_id },
      traceId: source.trace_id ?? `trace-worker-summary-${gameId}`,
      ...(source.caused_by_event_id ? { causedByEventId: source.caused_by_event_id } : {}),
      executionClass: "local",
      actor: "runner",
      at,
    }));
  }));

export function catchUpWorkerSummaries(store: StateStore, gameId?: string): number {
  return runSync(catchUpWorkerSummariesEffect(store, gameId));
}

export const catchUpWorkerSummariesEffect = (
  store: StateStore,
  gameId?: string,
): Effect.Effect<number, WorkerSummaryError | Rejected> =>
  orchestratorTransactionEffect(store.db, Effect.gen(function* () {
    const rows = yield* fromSync(() => store.db.query(`SELECT ws.id FROM worker_state ws JOIN runs r ON r.id = ws.run_id
      LEFT JOIN jobs j ON j.kind = 'worker_summary' AND j.dedupe_key = ws.id
      WHERE ws.ended_at IS NOT NULL AND j.job_id IS NULL
        AND (? IS NULL OR COALESCE(r.game_id, 'melee') = ?)
      ORDER BY ws.ended_at, ws.id`).all(gameId ?? null, gameId ?? null) as Array<{ id: string }>);
    for (const row of rows) yield* enqueueWorkerSummaryForWorkerEffect(store, row.id);
    return rows.length;
  }));

export function validateNarrative(value: Record<string, unknown> | null): WorkerSummaryNarrative {
  return runSync(validateNarrativeEffect(value));
}

export const validateNarrativeEffect = (value: Record<string, unknown> | null): Effect.Effect<WorkerSummaryNarrative, NarrativeShapeError> =>
  Effect.gen(function* () {
    const run = value?.run;
    const submissions = value?.submissions;
    const observations = value?.notable_observations;
    if (!value || !run || typeof run !== "object" || Array.isArray(run)
      || typeof (run as Record<string, unknown>).summary !== "string"
      || !Array.isArray(submissions) || !Array.isArray(observations)) {
      return yield* shapeError("worker summarizer returned an invalid narrative object");
    }
    const unexpectedTopLevel = Object.keys(value).filter((key) => !["run", "submissions", "notable_observations"].includes(key));
    const unexpectedRun = Object.keys(run).filter((key) => key !== "summary");
    if (unexpectedTopLevel.length > 0 || unexpectedRun.length > 0) {
      return yield* shapeError("worker summarizer returned fields outside the narrative schema");
    }
    for (const row of submissions) {
      if (!row || typeof row !== "object" || Array.isArray(row)
        || typeof (row as Record<string, unknown>).submission_id !== "string"
        || ((row as Record<string, unknown>).submission_id as string).trim().length === 0
        || typeof (row as Record<string, unknown>).approach !== "string"
        || typeof (row as Record<string, unknown>).outcome_reasoning !== "string") {
        return yield* shapeError("worker summarizer returned an invalid submission narrative");
      }
      if (Object.keys(row).some((key) => !["submission_id", "approach", "outcome_reasoning"].includes(key))) {
        return yield* shapeError("worker summarizer returned fields outside the submission narrative schema");
      }
    }
    for (const row of observations) {
      if (!row || typeof row !== "object" || Array.isArray(row)
        || typeof (row as Record<string, unknown>).observation !== "string"
        || typeof (row as Record<string, unknown>).reusable_when !== "string") {
        return yield* shapeError("worker summarizer returned an invalid notable observation");
      }
      if (Object.keys(row).some((key) => !["observation", "reusable_when"].includes(key))) {
        return yield* shapeError("worker summarizer returned fields outside the observation narrative schema");
      }
    }
    return value as unknown as WorkerSummaryNarrative;
  });

export function narrativeSubmissionsById(
  submissionIds: readonly string[],
  narrative: WorkerSummaryNarrative,
): Map<string, NarrativeSubmission> {
  return runSync(narrativeSubmissionsByIdEffect(submissionIds, narrative));
}

export const narrativeSubmissionsByIdEffect = (
  submissionIds: readonly string[],
  narrative: WorkerSummaryNarrative,
): Effect.Effect<Map<string, NarrativeSubmission>, NarrativeShapeError> =>
  Effect.gen(function* () {
    if (narrative.submissions.length !== submissionIds.length) {
      return yield* shapeError(`worker summarizer submission count mismatch: expected ${submissionIds.length}, received ${narrative.submissions.length}`);
    }
    const expectedIds = new Set(submissionIds);
    const rowsById = new Map<string, NarrativeSubmission>();
    for (const row of narrative.submissions) {
      if (rowsById.has(row.submission_id)) {
        return yield* shapeError(`worker summarizer returned duplicate submission_id: ${row.submission_id}`);
      }
      if (!expectedIds.has(row.submission_id)) {
        return yield* shapeError(`worker summarizer returned unknown submission_id: ${row.submission_id}`);
      }
      rowsById.set(row.submission_id, row);
    }
    const missingId = submissionIds.find((id) => !rowsById.has(id));
    if (missingId !== undefined) {
      return yield* shapeError(`worker summarizer omitted submission_id: ${missingId}`);
    }
    return rowsById;
  });

/** The narrative row of a submission that narrativeSubmissionsById checked covers every submission id. */
export function narrativeRowFor(rowsById: ReadonlyMap<string, NarrativeSubmission>, submissionId: string): NarrativeSubmission {
  const row = rowsById.get(submissionId);
  invariant(row, `narrativeSubmissionsById covers every submission id: ${submissionId}`);
  return row;
}


function hasColumn(db: Database, table: string, column: string): boolean {
  return db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

/** Checkpoint id -> its own runner validation artifact; empty on stores from before `artifact_path`. */
function checkpointArtifactPaths(db: Database, workerStateId: string): Map<string, string | null> {
  if (!hasColumn(db, "worker_checkpoints", "artifact_path")) return new Map();
  return new Map(db.query<{ id: string; artifact_path: string | null }, [string]>(
    "SELECT id, artifact_path FROM worker_checkpoints WHERE worker_state_id = ?",
  ).all(workerStateId).map((row) => [row.id, row.artifact_path]));
}

function sourceCheckpoint(row: AttemptRecordCheckpointRow, artifactPaths: ReadonlyMap<string, string | null>): AttemptSourceCheckpoint | null {
  if (typeof row.new_score !== "number") return null;
  return {
    id: row.id,
    attempt_index: row.attempt_index,
    validation_time: row.validation_time,
    new_score: row.new_score,
    exact_match: Number(row.exact_match),
    hard_gates_passed: Number(row.hard_gates_passed),
    ...(row.validation_state === undefined ? {} : { validation_state: row.validation_state }),
    metadata_json: row.metadata_json,
    artifact_path: artifactPaths.get(row.id) ?? null,
  };
}

const defaultStore = (globals: GlobalArgs): Effect.Effect<KnowledgeStore, WorkerSummaryError | Rejected> =>
  Effect.gen(function* () {
    if (yield* underTestRunner) {
      return yield* summaryError("worker summarizer refuses to touch the default knowledge root under a test runner; inject a temporary knowledge store");
    }
    return yield* fromSync(() => realOpenKnowledgeStore({ gameId: globals.game?.gameId ?? globals.gameId ?? "melee" }));
  });

export function handleWorkerSummaryJob(
  orchestratorStore: StateStore,
  job: JobRecord,
  deps: WorkerSummaryHandlerDeps,
): Promise<JobResult> {
  return runPromise(handleWorkerSummaryJobEffect(orchestratorStore, job, deps));
}

export const handleWorkerSummaryJobEffect = (
  orchestratorStore: StateStore,
  job: JobRecord,
  deps: WorkerSummaryHandlerDeps,
): Effect.Effect<JobResult, WorkerSummaryError | NarrativeShapeError | Rejected> =>
  Effect.gen(function* () {
    const workerStateId = typeof job.payload.worker_state_id === "string" ? job.payload.worker_state_id : job.dedupeKey;
    const input = yield* fromSync(() => loadWorkerCondenseInput(orchestratorStore.db, workerStateId));
    const openKnowledge = deps.openKnowledgeStore;
    const knowledge = openKnowledge === undefined
      ? yield* defaultStore(deps.globals)
      : yield* fromSync(() => openKnowledge(deps.globals));
    return yield* summarizeWorker(orchestratorStore, job, deps, workerStateId, input, knowledge).pipe(
      Effect.ensuring(Effect.sync(() => knowledge.close())),
    );
  });

const jobResult = (result: JobResult): JobResult => result;

const summarizeWorker = (
  orchestratorStore: StateStore,
  job: JobRecord,
  deps: WorkerSummaryHandlerDeps,
  workerStateId: string,
  input: AttemptRecordWorkerCondenseInput,
  knowledge: KnowledgeStore,
): Effect.Effect<JobResult, WorkerSummaryError | NarrativeShapeError | Rejected> =>
  Effect.gen(function* () {
    const existing = yield* fromSync(() => knowledge.db.query<{ id: string }, [string]>(
      "SELECT id FROM worker_run WHERE worker_state_id = ?",
    ).get(workerStateId));

    const state = input.worker_state as unknown as AttemptSourceWorkerState;
    // Active unverified_match rows and unresolved steering rollbacks, judged on each checkpoint's own gate evidence.
    // Undefined without recorded steering state (Melee, gate off): an existing run is skipped untouched, as before.
    // The game: its steering rows spell the worker's (report) unit without the module prefix (SMS `mario/`).
    const { matchHold, restorationCertified } = yield* fromSync(() => {
      const gameId = deps.globals.game?.gameId ?? deps.globals.gameId ?? attemptRunGameId(orchestratorStore.db, state.run_id);
      return {
        matchHold: loadAttemptMatchHold(orchestratorStore.db, state.target_key, gameId, { repoRoot: deps.globals.repoRoot }),
        // A restoration's 100 is the match only once a later gate-pass certificate covers it.
        restorationCertified: loadRestorationCertification(orchestratorStore.db, state.target_key, gameId, { repoRoot: deps.globals.repoRoot }),
      };
    });
    const restorationRun = input.checkpoints.some((row) => isRestorationCheckpoint({ metadata_json: row.metadata_json }));
    if (existing && !matchHold && !restorationRun) return jobResult({ resultRef: existing.id, detail: { skipped: "existing" } });
    const target = yield* fromSync(() => knowledge.db.query<{ id: string; stable_key: string }, [string]>(
      "SELECT id, stable_key FROM target WHERE stable_key = ? AND identity_status = 'current'",
    ).get(state.target_key.replace("::", ":")));
    if (!target) {
      deps.log?.(`worker_summary skipped ${workerStateId}: no current V2 target`);
      return jobResult({ detail: { skipped: "no_target" } });
    }
    const artifactPaths = yield* fromSync(() => checkpointArtifactPaths(orchestratorStore.db, workerStateId));
    const checkpoints = input.checkpoints.map((row) => sourceCheckpoint(row, artifactPaths)).filter((row): row is AttemptSourceCheckpoint => row !== null);
    if (checkpoints.length === 0 && !hasAttemptErrorSignal(state)) {
      deps.log?.(`worker_summary skipped ${workerStateId}: no scored checkpoint or error signal`);
      return jobResult({ detail: { skipped: "no_signal" } });
    }
    const mechanical = yield* fromSync(() => {
      const items = orchestratorStore.db.query<AttemptSourceCheckpointItem, [string, string | null, string | null]>(`SELECT disposition, item_status
        FROM checkpoint_items
        WHERE worker_checkpoint_id IN (SELECT id FROM worker_checkpoints WHERE worker_state_id = ?)
           OR (? IS NOT NULL AND target_claim_id = ?)`).all(workerStateId, state.target_claim_id, state.target_claim_id);
      const integrationTable = hasTable(orchestratorStore.db, "worker_output_integrations")
        ? "worker_output_integrations" as const
        : hasTable(orchestratorStore.db, "integration_outcomes") ? "integration_outcomes" as const : null;
      const integrationRows = integrationTable === null
        ? []
        : orchestratorStore.db.query<AttemptSourceIntegration, [string]>(`SELECT id, status, disposition,
            conflict_paths_json, failure_reasons_json, created_at, updated_at, resolved_at
          FROM ${integrationTable}
          WHERE worker_state_id = ?
          ORDER BY updated_at DESC, created_at DESC, id DESC`).all(workerStateId);
      const integration = deriveWorkerRunIntegration(integrationRows);
      const mechanical = buildAttemptMechanicalRows(state, checkpoints, items, {
        targetId: target.id,
        closedAt: new Date().toISOString(),
        integration,
        useLegacyIntegrationHeuristic: integrationTable === null,
        ...(matchHold === undefined ? {} : { matchHold }),
        restorationCertified,
      });
      return mechanical;
    });
    if (existing) {
      yield* fromSync(() => knowledge.db.query("UPDATE worker_run SET final_outcome = ?, error_type = ? WHERE id = ?")
        .run(mechanical.run.finalOutcome, mechanical.run.errorType, existing.id));
      return jobResult({ resultRef: existing.id, detail: { skipped: "existing" } });
    }
    const timeoutMs = (deps.globals.agentTimeoutSeconds || DEFAULT_TIMEOUT_SECONDS) * 1_000;
    const outputDir = resolve(deps.globals.stateDir, "knowledge_v2", "summarizer-output", new Date().toISOString().replace(/[:.]/g, "-"));
    yield* fromPromise(() => mkdir(outputDir, { recursive: true }));
    const transcript = yield* buildTranscriptPacketEffect(input.transcripts);
    const game = deps.globals.game;
    const gameId = deps.globals.game?.gameId ?? deps.globals.gameId;
    const raced = yield* awaitWithDeadline(() => (deps.runPiAgent ?? realRunPiAgent)({
      role: "summarizer",
      catalogAgentId: "worker-summarizer",
      cwd: deps.globals.repoRoot,
      prompt: workerSummarizerPrompt({
        transcript,
        checkpointSubmissionDigest: {
          checkpoints: input.checkpoints,
          submissions: mechanical.submissions,
          integration: mechanical.run.integration,
          conflict_paths: mechanical.run.integrationDetail?.conflict_paths ?? [],
        },
        targetCardReference: { id: target.id, stable_key: target.stable_key },
        repoRoot: deps.globals.repoRoot,
        stateDir: deps.globals.stateDir,
        ...(game === undefined ? {} : { game }),
      }),
      outputDir,
      dryRun: deps.globals.dryRunAgents,
      provider: deps.globals.provider,
      model: deps.globals.model,
      thinkingLevel: deps.globals.thinkingLevel,
      timeoutMs,
      toolContext: { repoRoot: deps.globals.repoRoot, stateDir: deps.globals.stateDir, ...(game === undefined ? {} : { game }) },
      kernelContext: createMeleeKernelSpawnContext({
        kind: "knowledge-curation",
        ...(gameId === undefined ? {} : { gameId }),
        sessionId: knowledgeHarnessSessionId({ globals: deps.globals, db: orchestratorStore.db, fallback: job.runId ?? workerStateId }),
        runId: job.runId ?? workerStateId,
        jobId: job.jobId,
        jobKind: "WorkerSummary",
        phase: "knowledge-curation",
        workingDir: deps.globals.repoRoot,
        metadata: { workerStateId, checkpointCount: checkpoints.length, transcriptCount: input.transcripts.length },
      }),
    }), timeoutMs);
    if (Option.isNone(raced)) return yield* summaryError(`worker summarizer timed out after ${timeoutMs}ms`);
    const result = raced.value;
    if (result.failed || result.dryRun) return yield* summaryError(result.error ?? "worker summarizer did not produce narrative output");
    const parsed = yield* fromSync(() => parseJsonObject(result.rawText));
    if (!parsed.object) return yield* summaryError(parsed.error ?? "worker summarizer output was not JSON");
    const narrative = yield* validateNarrativeEffect(parsed.object);
    const narrativeBySubmissionId = yield* narrativeSubmissionsByIdEffect(
      mechanical.submissions.map((submission) => submission.id),
      narrative,
    );
    const submissions = mechanical.submissions.map((submission) => {
      const modelRow = narrativeRowFor(narrativeBySubmissionId, submission.id);
      return {
        ...submission,
        description: `${modelRow.approach.trim()} ${modelRow.outcome_reasoning.trim()}`.trim(),
      };
    });
    const proposalDir = resolve(deps.globals.stateDir, "knowledge_v2", "proposals");
    yield* fromPromise(() => mkdir(proposalDir, { recursive: true }));
    const proposalPath = resolve(proposalDir, `${mechanical.run.id.replace(/[:/]/g, "-")}.json`);
    yield* fromPromise(() => writeFile(proposalPath, `${JSON.stringify({
      run: { id: mechanical.run.id, ...narrative.run },
      notable_observations: narrative.notable_observations,
      submissions: mechanical.submissions.map((submission) => ({
        id: submission.id,
        submission_id: narrativeRowFor(narrativeBySubmissionId, submission.id).submission_id,
        approach: narrativeRowFor(narrativeBySubmissionId, submission.id).approach,
        outcome_reasoning: narrativeRowFor(narrativeBySubmissionId, submission.id).outcome_reasoning,
      })),
    }, null, 2)}\n`, "utf8"));
    const payload = `attempt://run/${mechanical.run.id}`;
    // Kept sync: the four writes share one BEGIN IMMEDIATE of the knowledge store, run in one synchronous step.
    yield* fromSync(() => immediateTransaction(knowledge.db, () => {
      insertWorkerRun(knowledge, mechanical.run, submissions);
      insertRunNarrative(knowledge, {
        workerRunId: mechanical.run.id,
        summary: narrative.run.summary,
        notableObservations: narrative.notable_observations,
        narrative,
        producedBy: "live",
      });
      advanceWatermark(knowledge, "attempt", JSON.stringify({ last_worker_state_id: workerStateId }));
      enqueueIndexTask(knowledge, { id: taskId("run_closed", payload), pathway: "run_closed", payload });
    }));
    return jobResult({ resultRef: mechanical.run.id, detail: { proposal_path: proposalPath } });
  });

export function createWorkerSummaryHandler(store: StateStore, deps: WorkerSummaryHandlerDeps) {
  return (job: JobRecord): Promise<JobResult> => handleWorkerSummaryJob(store, job, deps);
}

const kernelOps: JobQueueKernelOps = {
  claimNextJob,
  completeJob,
  failJob: (store, token, error, input = {}) => {
    const attempts = getJob(store, token.jobId)?.attempts ?? 0;
    return failJob(store, token, error, { ...input, terminal: attempts >= MAX_ATTEMPTS });
  },
  markJobRunning: (): never => {
    invariant(false, "worker summary jobs execute inline");
  },
  heartbeatJob,
};

function descriptor(handler: (job: JobRecord) => Promise<JobResult>, leaseMs: number): JobKindDescriptor {
  return { kind: KIND, concurrencyLimit: CONCURRENCY_LIMIT, leaseMs, execution: { mode: "inline", handler } };
}

export function startWorkerSummaryProcessor(
  store: StateStore,
  handlerDeps: WorkerSummaryHandlerDeps,
  options: WorkerSummaryProcessorOptions = {},
): (options?: { maxWaitMs?: number }) => Promise<void> {
  return runSync(startWorkerSummaryProcessorEffect(store, handlerDeps, options));
}

export const startWorkerSummaryProcessorEffect = (
  store: StateStore,
  handlerDeps: WorkerSummaryHandlerDeps,
  options: WorkerSummaryProcessorOptions = {},
): Effect.Effect<(options?: { maxWaitMs?: number }) => Promise<void>, WorkerSummaryError | Rejected> =>
  Effect.gen(function* () {
    yield* catchUpWorkerSummariesEffect(store, options.gameId);
    const consumer = yield* fromSync(() => startJobConsumer(store, descriptor(createWorkerSummaryHandler(store, handlerDeps), options.leaseMs ?? DEFAULT_LEASE_MS), kernelOps, {
      intervalMs: options.intervalMs ?? 1_000,
      actor: "runner",
      ...(options.shouldClaim === undefined ? {} : { shouldClaim: options.shouldClaim }),
      ...(options.onFatalError === undefined ? {} : { onFatalError: options.onFatalError }),
    }));
    // The stop function is handed to callers that await it, so it keeps its Promise shape.
    return (stopOptions: { maxWaitMs?: number } = {}) => runPromise(Effect.gen(function* () {
      const maxWaitMs = stopOptions.maxWaitMs ?? DEFAULT_STOP_MAX_WAIT_MS;
      const outcome = yield* awaitWithDeadline(() => consumer.stop(), maxWaitMs);
      if (Option.isNone(outcome)) {
        const abandoned = consumer.inFlight();
        yield* Console.warn(`Worker summary shutdown abandoned ${abandoned} in-flight job(s) after ${maxWaitMs}ms`);
        options.onShutdownAbandoned?.(abandoned);
      }
    }));
  });
