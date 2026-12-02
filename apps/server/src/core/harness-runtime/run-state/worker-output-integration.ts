import { randomUUID } from "node:crypto";
import { enqueueJob, getJob, getJobByDedupeKey } from "@server/core/job-queue/kernel.js";
import type { JobRecord } from "@server/core/job-queue/types.js";
import { immediateTransactionEffect, now, withBusyRetry, type StateStore } from "@server/core/orchestrator-state";
import { fromSync, type Rejected, runSync } from "@server/core/shared/run";
import { Data, Effect, Result, Schema } from "effect"

/** An integration write was refused: its run, record or status does not allow it. */
export class WorkerOutputIntegrationError extends Data.TaggedError("WorkerOutputIntegrationError")<{ readonly message: string }> {}

const integrationError = (message: string) => new WorkerOutputIntegrationError({ message });

export const WorkerOutputIntegrationStatus = Schema.Literals(["queued", "applying", "applied", "conflict", "skipped", "failed", "resolved", "needs_rework", "blocked", "rejected", "resolver_failed"])
export type WorkerOutputIntegrationStatus = typeof WorkerOutputIntegrationStatus.Type

// OutcomeStatus stays a TypeScript type: it uses the generic type `Exclude<WorkerOutputIntegrationStatus, "queued" | "applying">`.
type OutcomeStatus = Exclude<WorkerOutputIntegrationStatus, "queued" | "applying">;

export const WorkerOutputIntegrationInput = Schema.Struct({
  runId: Schema.mutableKey(Schema.String),
  epochId: Schema.mutableKey(Schema.String),
  epochTargetId: Schema.mutableKey(Schema.String),
  targetClaimId: Schema.mutableKey(Schema.String),
  workerStateId: Schema.mutableKey(Schema.String),
  workerCheckpointId: Schema.mutableKey(Schema.String),
  targetKey: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  patchPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  diffPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  writeSet: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  metadata: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))
})
export type WorkerOutputIntegrationInput = typeof WorkerOutputIntegrationInput.Type

export const WorkerOutputIntegrationRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  runId: Schema.mutableKey(Schema.String),
  epochId: Schema.mutableKey(Schema.String),
  epochTargetId: Schema.mutableKey(Schema.String),
  targetClaimId: Schema.mutableKey(Schema.String),
  workerStateId: Schema.mutableKey(Schema.String),
  workerCheckpointId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  status: Schema.mutableKey(WorkerOutputIntegrationStatus),
  disposition: Schema.mutableKey(Schema.NullOr(Schema.String)),
  targetKey: Schema.mutableKey(Schema.NullOr(Schema.String)),
  patchPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  diffPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  itemPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  summaryPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  checkStdoutPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  checkStderrPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  applyStdoutPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  applyStderrPath: Schema.mutableKey(Schema.NullOr(Schema.String)),
  writeSet: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  conflictPaths: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  failureReasons: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  metadata: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))),
  createdAt: Schema.mutableKey(Schema.String),
  updatedAt: Schema.mutableKey(Schema.String),
  resolvedAt: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type WorkerOutputIntegrationRecord = typeof WorkerOutputIntegrationRecord.Type

export const WorkerOutputIntegrationUpdate = Schema.Struct({
  status: Schema.mutableKey(Schema.optionalKey(WorkerOutputIntegrationStatus)),
  disposition: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  itemPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  summaryPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  checkStdoutPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  checkStderrPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  applyStdoutPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  applyStderrPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  conflictPaths: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  failureReasons: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  metadata: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))),
  resolvedAt: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String)))
})
export type WorkerOutputIntegrationUpdate = typeof WorkerOutputIntegrationUpdate.Type

const ACTIVE_JOB_STATUSES = ["queued", "claimed", "running", "waiting"] as const;
const BLOCKING_OUTCOMES = ["conflict", "failed", "needs_rework", "blocked", "resolver_failed"] as const;

/**
 * Dispositions of the terminal, non-blocking `rejected` status: the checkpoint
 * is deselected and the target is re-admitted by the next epoch's admission.
 * `rejected_out_of_scope` is the integration order-and-scope gate's rejection.
 */
export const WORKER_OUTPUT_REJECTED_DISPOSITIONS = ["operator_rejected", "rejected_out_of_scope"] as const;
export type WorkerOutputRejectedDisposition = typeof WORKER_OUTPUT_REJECTED_DISPOSITIONS[number];
export const REJECTED_OUT_OF_SCOPE_DISPOSITION: WorkerOutputRejectedDisposition = "rejected_out_of_scope";

export function isBlockingWorkerOutputIntegrationStatus(status: WorkerOutputIntegrationStatus): boolean {
  return BLOCKING_OUTCOMES.includes(status as typeof BLOCKING_OUTCOMES[number]);
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value !== "string" || !value.trim()) return [];
  try { const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : []; }
  catch { return []; }
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string" || !value.trim()) return {};
  try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; }
  catch { return {}; }
}

function outcomeFromRow(row: Record<string, unknown>): WorkerOutputIntegrationRecord {
  return {
    id: String(row.id), runId: String(row.run_id), epochId: String(row.epoch_id),
    epochTargetId: String(row.epoch_target_id), targetClaimId: String(row.target_claim_id),
    workerStateId: String(row.worker_state_id), workerCheckpointId: String(row.worker_checkpoint_id),
    status: String(row.status) as OutcomeStatus, disposition: row.disposition == null ? null : String(row.disposition),
    targetKey: row.target_key == null ? null : String(row.target_key), patchPath: row.patch_path == null ? null : String(row.patch_path),
    diffPath: row.diff_path == null ? null : String(row.diff_path), itemPath: row.item_path == null ? null : String(row.item_path),
    summaryPath: row.summary_path == null ? null : String(row.summary_path), checkStdoutPath: row.check_stdout_path == null ? null : String(row.check_stdout_path),
    checkStderrPath: row.check_stderr_path == null ? null : String(row.check_stderr_path), applyStdoutPath: row.apply_stdout_path == null ? null : String(row.apply_stdout_path),
    applyStderrPath: row.apply_stderr_path == null ? null : String(row.apply_stderr_path), writeSet: stringArray(row.write_set_json),
    conflictPaths: stringArray(row.conflict_paths_json), failureReasons: stringArray(row.failure_reasons_json), metadata: jsonObject(row.metadata_json),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at), resolvedAt: row.resolved_at == null ? null : String(row.resolved_at),
  };
}

function jobRecord(store: StateStore, job: JobRecord): WorkerOutputIntegrationRecord {
  const p = job.payload;
  const checkpointId = String(p.worker_checkpoint_id);
  const checkpoint = store.db.query("SELECT patch_path, diff_path, write_set_json FROM worker_checkpoints WHERE id = ?").get(checkpointId) as Record<string, unknown> | undefined;
  return {
    id: job.jobId, runId: String(p.run_id), epochId: String(p.epoch_id), epochTargetId: String(p.epoch_target_id),
    targetClaimId: String(p.target_claim_id), workerStateId: String(p.worker_state_id), workerCheckpointId: checkpointId,
    status: job.status === "claimed" || job.status === "running" ? "applying" : "queued", disposition: null,
    targetKey: p.target_key == null ? null : String(p.target_key), patchPath: checkpoint?.patch_path == null ? null : String(checkpoint.patch_path),
    diffPath: checkpoint?.diff_path == null ? null : String(checkpoint.diff_path), itemPath: null, summaryPath: null,
    checkStdoutPath: null, checkStderrPath: null, applyStdoutPath: null, applyStderrPath: null,
    writeSet: stringArray(checkpoint?.write_set_json), conflictPaths: [], failureReasons: [], metadata: jsonObject(p.metadata),
    createdAt: job.createdAt, updatedAt: job.updatedAt, resolvedAt: null,
  };
}

export function getWorkerOutputIntegration(store: StateStore, id: string): WorkerOutputIntegrationRecord | null {
  const outcome = withBusyRetry(() => store.db.query("SELECT * FROM integration_outcomes WHERE id = ?").get(id) as Record<string, unknown> | undefined);
  if (outcome) return outcomeFromRow(outcome);
  const job = getJob(store, id);
  return job?.kind === "integration" ? jobRecord(store, job) : null;
}

export function enqueueWorkerOutputIntegration(store: StateStore, input: WorkerOutputIntegrationInput): WorkerOutputIntegrationRecord {
  return runSync(enqueueWorkerOutputIntegrationEffect(store, input));
}

export const enqueueWorkerOutputIntegrationEffect = (
  store: StateStore,
  input: WorkerOutputIntegrationInput,
): Effect.Effect<WorkerOutputIntegrationRecord, WorkerOutputIntegrationError | Rejected> =>
  fromSync((): Result.Result<WorkerOutputIntegrationRecord, WorkerOutputIntegrationError> => {
  const existingOutcome = store.db.query("SELECT * FROM integration_outcomes WHERE worker_checkpoint_id = ?").get(input.workerCheckpointId) as Record<string, unknown> | undefined;
  const existingJob = getJobByDedupeKey(store, "integration", input.workerCheckpointId);
  if (existingJob && ACTIVE_JOB_STATUSES.includes(existingJob.status as typeof ACTIVE_JOB_STATUSES[number])) return Result.succeed(jobRecord(store, existingJob));
  if (existingOutcome && existingJob?.status === "succeeded") return Result.succeed(outcomeFromRow(existingOutcome));
  const game = store.db.query("SELECT game_id FROM runs WHERE id = ?").get(input.runId) as { game_id?: string } | undefined;
  if (!game?.game_id) return Result.fail(integrationError(`Run ${input.runId} has no game id`));
  const job = enqueueJob(store, {
    kind: "integration", dedupeKey: input.workerCheckpointId, gameId: game.game_id, runId: input.runId,
    priority: 0, concurrencyKey: input.runId, executionClass: "local",
    payload: { run_id: input.runId, epoch_id: input.epochId, epoch_target_id: input.epochTargetId,
      target_claim_id: input.targetClaimId, worker_state_id: input.workerStateId,
      worker_checkpoint_id: input.workerCheckpointId, target_key: input.targetKey ?? null,
      metadata: (input.metadata ?? {}) as never },
  });
  return Result.succeed(jobRecord(store, job));
  }).pipe(Effect.flatMap(Effect.fromResult));

export function updateWorkerOutputIntegration(store: StateStore, id: string, patch: WorkerOutputIntegrationUpdate): WorkerOutputIntegrationRecord {
  return runSync(updateWorkerOutputIntegrationEffect(store, id, patch));
}

export const updateWorkerOutputIntegrationEffect = (
  store: StateStore,
  id: string,
  patch: WorkerOutputIntegrationUpdate,
): Effect.Effect<WorkerOutputIntegrationRecord, WorkerOutputIntegrationError | Rejected> =>
  immediateTransactionEffect(store.db, fromSync((): Result.Result<WorkerOutputIntegrationRecord, WorkerOutputIntegrationError> => {
    const currentRow = store.db.query("SELECT * FROM integration_outcomes WHERE id=?").get(id) as Record<string, unknown> | undefined;
    const base = currentRow ? outcomeFromRow(currentRow) : getWorkerOutputIntegration(store, id);
    if (!base || !base.workerCheckpointId) return Result.fail(integrationError(`Worker output integration not found: ${id}`));
    const status = patch.status ?? base.status;
    if (status === "queued" || status === "applying") return Result.fail(integrationError(`Dispatch status ${status} belongs to the job kernel`));
    const at = now(); const metadata = patch.metadata ? { ...base.metadata, ...patch.metadata } : base.metadata;
    store.db.query(`INSERT INTO integration_outcomes (id,run_id,epoch_id,epoch_target_id,target_claim_id,worker_state_id,worker_checkpoint_id,status,disposition,target_key,patch_path,diff_path,item_path,summary_path,check_stdout_path,check_stderr_path,apply_stdout_path,apply_stderr_path,write_set_json,conflict_paths_json,failure_reasons_json,metadata_json,created_at,updated_at,resolved_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(worker_checkpoint_id) DO UPDATE SET status=excluded.status,disposition=excluded.disposition,target_key=excluded.target_key,patch_path=excluded.patch_path,diff_path=excluded.diff_path,item_path=excluded.item_path,summary_path=excluded.summary_path,check_stdout_path=excluded.check_stdout_path,check_stderr_path=excluded.check_stderr_path,apply_stdout_path=excluded.apply_stdout_path,apply_stderr_path=excluded.apply_stderr_path,write_set_json=excluded.write_set_json,conflict_paths_json=excluded.conflict_paths_json,failure_reasons_json=excluded.failure_reasons_json,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at,resolved_at=excluded.resolved_at`).run(
      base.id,base.runId,base.epochId,base.epochTargetId,base.targetClaimId,base.workerStateId,base.workerCheckpointId,status,
      patch.disposition === undefined ? base.disposition : patch.disposition,base.targetKey,base.patchPath,base.diffPath,
      patch.itemPath === undefined ? base.itemPath : patch.itemPath,patch.summaryPath === undefined ? base.summaryPath : patch.summaryPath,
      patch.checkStdoutPath === undefined ? base.checkStdoutPath : patch.checkStdoutPath,patch.checkStderrPath === undefined ? base.checkStderrPath : patch.checkStderrPath,
      patch.applyStdoutPath === undefined ? base.applyStdoutPath : patch.applyStdoutPath,patch.applyStderrPath === undefined ? base.applyStderrPath : patch.applyStderrPath,
      JSON.stringify(base.writeSet),JSON.stringify(patch.conflictPaths ?? base.conflictPaths),JSON.stringify(patch.failureReasons ?? base.failureReasons),JSON.stringify(metadata),
      currentRow ? base.createdAt : at,at,patch.resolvedAt === undefined ? base.resolvedAt : patch.resolvedAt);
    return Result.succeed(outcomeFromRow(store.db.query("SELECT * FROM integration_outcomes WHERE worker_checkpoint_id=?").get(base.workerCheckpointId) as Record<string, unknown>));
  }).pipe(Effect.flatMap(Effect.fromResult)));

export function workerOutputIntegrationQueueSummary(store: StateStore, runId: string): Record<string, unknown> {
  const outcomeRows = store.db.query("SELECT status,COUNT(*) count FROM integration_outcomes WHERE run_id=? GROUP BY status").all(runId) as Record<string, unknown>[];
  const jobRows = store.db.query("SELECT status,COUNT(*) count FROM jobs WHERE kind='integration' AND run_id=? AND status IN ('queued','claimed','running','waiting') GROUP BY status").all(runId) as Record<string, unknown>[];
  const counts: Record<string, number> = {}; for (const row of [...outcomeRows,...jobRows]) counts[String(row.status)] = (counts[String(row.status)] ?? 0) + Number(row.count);
  const jobs = store.db.query("SELECT job_id id,payload_json, status,created_at,updated_at FROM jobs WHERE kind='integration' AND run_id=? AND status IN ('queued','claimed','running','waiting') ORDER BY created_at").all(runId) as Record<string, unknown>[];
  const outcomes = store.db.query("SELECT id,worker_state_id,worker_checkpoint_id,status,target_key,patch_path,item_path,created_at,updated_at FROM integration_outcomes WHERE run_id=? AND status IN ('conflict','failed','needs_rework','blocked','resolver_failed') ORDER BY created_at").all(runId) as Record<string, unknown>[];
  return { schema_version: "worker_output_integration_queue_summary_v1", run_id: runId, counts, pending: [...jobs,...outcomes] };
}

export function blockingWorkerOutputIntegrationCount(store: StateStore, runId: string): number {
  const jobs = store.db.query("SELECT COUNT(*) count FROM jobs WHERE kind='integration' AND run_id=? AND status IN ('queued','claimed','running','waiting')").get(runId) as { count: number };
  const outcomes = store.db.query("SELECT COUNT(*) count FROM integration_outcomes WHERE run_id=? AND status IN ('conflict','failed','needs_rework','blocked','resolver_failed')").get(runId) as { count: number };
  return Number(jobs.count) + Number(outcomes.count);
}

/**
 * The latest `rejected_out_of_scope` outcome for a target in a run: the
 * re-admitted target's next claim carries its reasons in the repair request.
 */
export function latestOutOfScopeRejection(store: StateStore, runId: string, targetKey: string): WorkerOutputIntegrationRecord | null {
  const row = withBusyRetry(() => store.db.query(
    "SELECT * FROM integration_outcomes WHERE run_id = ? AND target_key = ? AND status = 'rejected' AND disposition = ? ORDER BY COALESCE(resolved_at, updated_at) DESC, updated_at DESC LIMIT 1",
  ).get(runId, targetKey, REJECTED_OUT_OF_SCOPE_DISPOSITION) as Record<string, unknown> | undefined);
  return row ? outcomeFromRow(row) : null;
}
