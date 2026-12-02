import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  activeClaimsForRun,
  addEvent,
  bestCheckpointForWorkerState,
  workerStateHasExecutionEvidence,
  type ActiveClaimRecord,
  type StateStore,
} from "@server/core/harness-runtime/run-state";
import { getLatestRunEffect, getRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { closeWorkerStateEffect } from "@server/core/harness-runtime/run-state/worker-state.js";
import { enqueueWorkerOutputIntegrationEffect } from "@server/core/harness-runtime/run-state/worker-output-integration.js";
import { infrastructureFailureReason } from "@server/core/harness-runtime/run-state/infrastructure-failure.js";
import { immediateTransactionEffect, nowEffect, openStateEffect } from "@server/core/orchestrator-state";
import { processWorkerOutputIntegrationQueueEffect, type WorkerOutputIntegrationApplyResult } from "@server/core/harness-runtime/phases/running/integration/worker-output-queue.js";
import { editScopePolicyFromGame } from "@server/core/validation/edit-scope/edit-scope.js";
import { booleanArg, stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import type { RunBlocker } from "@server/core/shared/types";
import { fromPromise, fromSync, runPromise, runSync } from "@server/core/shared/run";
import { Console, Data, Effect, Schema } from "effect"

/** Claim recovery found a journal, claim or run that does not match what it expects. */
export class ClaimRecoveryError extends Data.TaggedError("ClaimRecoveryError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const recoveryError = (message: string, cause?: unknown) =>
  cause === undefined ? new ClaimRecoveryError({ message }) : new ClaimRecoveryError({ message, cause });

// RecoverClaimsResult stays a TypeScript type: it uses the imported type WorkerOutputIntegrationApplyResult.
export interface RecoverClaimsResult {
  runId: string;
  force: boolean;
  scannedActiveClaims: number;
  recoveredClaims: number;
  recovered: Record<string, unknown>[];
  workerOutputIntegration: { queued: string[]; processed: WorkerOutputIntegrationApplyResult[] } | null;
  blockers: RunBlocker[];
  skippedActiveClaims: Record<string, unknown>[];
}

// RecoverActiveClaimsParams stays a TypeScript type: it uses the imported type GlobalArgs.
export interface RecoverActiveClaimsParams {
  globals: GlobalArgs;
  store: StateStore;
  runId: string;
  repoRoot: string;
  force?: boolean;
  claimIdFilter?: string;
  workerStateIdFilter?: string;
  workerIdFilter?: string;
  leaseId?: string;
  reason: string;
  processIntegrations?: boolean;
}

export const RecoveryJournalRecord = Schema.Struct({
  recoveryId: Schema.mutableKey(Schema.String),
  runId: Schema.mutableKey(Schema.String),
  action: Schema.mutableKey(Schema.Literals(["run.recover", "run.hard_stop"])),
  commandId: Schema.mutableKey(Schema.String),
  correlationId: Schema.mutableKey(Schema.String),
  recoveryReason: Schema.mutableKey(Schema.String),
  expectedRunRevision: Schema.mutableKey(Schema.Number),
  cancelledClaimIds: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  cancelledOperationIds: Schema.mutableKey(Schema.mutable(Schema.Tuple([]))),
  status: Schema.mutableKey(Schema.Literals(["prepared", "completed"])),
  causedByEventId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.mutableKey(Schema.String),
  completedAt: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type RecoveryJournalRecord = typeof RecoveryJournalRecord.Type

// PreparedRecoveryClaim stays a TypeScript type: it uses the imported type ActiveClaimRecord.
interface PreparedRecoveryClaim {
  claim: ActiveClaimRecord;
  executionEvidence: boolean;
  bestCheckpoint: ReturnType<typeof bestCheckpointForWorkerState>;
  requeued: boolean;
  summaryPath: string;
}

// PreparedRunClaimRecovery stays a TypeScript type: it uses PreparedRecoveryClaim, which stays a TypeScript type.
export interface PreparedRunClaimRecovery {
  journal: RecoveryJournalRecord;
  claims: PreparedRecoveryClaim[];
  scannedActiveClaims: number;
}

// PrepareRunClaimRecoveryParams stays a TypeScript type: it uses RecoverActiveClaimsParams, which stays a TypeScript type.
export interface PrepareRunClaimRecoveryParams extends RecoverActiveClaimsParams {
  action: RecoveryJournalRecord["action"];
  commandId: string;
  correlationId: string;
  expectedRunRevision: number;
}

function claimExpired(ttl: string): boolean {
  const ttlMs = Date.parse(ttl);
  return Number.isFinite(ttlMs) && ttlMs <= Date.now();
}

function recoveryArtifactDir(globals: GlobalArgs, runId: string, workerStateId: string): string {
  return resolve(globals.stateDir, "runs", runId, "worker_state", workerStateId, "state");
}

function recordString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const parseStringArray = (value: unknown, label: string): Effect.Effect<string[], ClaimRecoveryError> =>
  Effect.gen(function* () {
    const parsed: unknown = yield* Effect.try({
      try: () => (typeof value === "string" ? JSON.parse(value) : value),
      catch: (cause) => recoveryError(`Invalid ${label}`, cause),
    });
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string" || !item.trim())) {
      return yield* recoveryError(`${label} must be an array of non-empty strings`);
    }
    return parsed.map((item) => String(item));
  });

const rowToRecoveryJournal = (row: Record<string, unknown>): Effect.Effect<RecoveryJournalRecord, ClaimRecoveryError> =>
  Effect.gen(function* () {
    const recoveryId = String(row.recovery_id);
    const action = String(row.action);
    if (action !== "run.recover" && action !== "run.hard_stop") {
      return yield* recoveryError(`Recovery journal ${recoveryId} has unsupported action ${action}`);
    }
    const status = String(row.status);
    if (status !== "prepared" && status !== "completed") {
      return yield* recoveryError(`Recovery journal ${recoveryId} has unsupported status ${status}`);
    }
    const claimIds = yield* parseStringArray(row.cancelled_claim_ids_json, "cancelled_claim_ids_json");
    if (new Set(claimIds).size !== claimIds.length) {
      return yield* recoveryError(`Recovery journal ${recoveryId} contains duplicate cancelled claim ids`);
    }
    const operationIds = yield* parseStringArray(row.cancelled_operation_ids_json, "cancelled_operation_ids_json");
    if (operationIds.length > 0) {
      return yield* recoveryError(`Recovery journal ${recoveryId} has unsupported durable operation ids`);
    }
    return {
      recoveryId,
      runId: String(row.run_id),
      action,
      commandId: String(row.command_id),
      correlationId: String(row.correlation_id),
      recoveryReason: String(row.recovery_reason),
      expectedRunRevision: Number(row.expected_run_revision),
      cancelledClaimIds: claimIds,
      cancelledOperationIds: [],
      status,
      causedByEventId: row.caused_by_event_id == null ? null : String(row.caused_by_event_id),
      createdAt: String(row.created_at),
      completedAt: row.completed_at == null ? null : String(row.completed_at),
    };
  });

const recoveryJournalById = (store: StateStore, recoveryId: string) =>
  Effect.gen(function* () {
    const row = yield* fromSync(() => store.db
      .query("SELECT * FROM run_recovery_journal WHERE recovery_id = ?")
      .get(recoveryId) as Record<string, unknown> | undefined);
    if (!row) return yield* recoveryError(`Recovery journal not found: ${recoveryId}`);
    return yield* rowToRecoveryJournal(row);
  });

const targetClaimRow = (store: StateStore, claimId: string) =>
  fromSync(() => store.db
    .query("SELECT run_id, status FROM target_claims WHERE id = ?")
    .get(claimId) as { run_id: string; status: string } | undefined);

function recoverySummaryForClaim(store: StateStore, claimId: string): Record<string, unknown> | null {
  const row = store.db
    .query(
      `SELECT worker_state.summary_json
       FROM worker_state
       JOIN target_claims ON target_claims.id = worker_state.target_claim_id
       WHERE target_claims.id = ?`,
    )
    .get(claimId) as { summary_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed: unknown = JSON.parse(String(row.summary_json ?? "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Persists the complete cancelled-subject set before writing recovery files.
 * A prepared row is resumed after a crash and remains the attribution source.
 */
export async function prepareRunClaimRecovery(
  params: PrepareRunClaimRecoveryParams,
): Promise<PreparedRunClaimRecovery> {
  return runPromise(prepareRunClaimRecoveryEffect(params));
}

export const prepareRunClaimRecoveryEffect = (params: PrepareRunClaimRecoveryParams) =>
  Effect.gen(function* () {
    const force = params.force ?? false;
    const allActive = yield* fromSync(() => activeClaimsForRun(params.store, params.runId));
    const selected = allActive.filter((claim) => {
      if (params.claimIdFilter && claim.claimId !== params.claimIdFilter) return false;
      if (params.workerStateIdFilter && claim.workerStateId !== params.workerStateIdFilter) return false;
      if (params.workerIdFilter && claim.workerId !== params.workerIdFilter) return false;
      return force || claimExpired(claim.ttl);
    });
    const journal = yield* immediateTransactionEffect(params.store.db, Effect.gen(function* () {
      const existingRow = yield* fromSync(() => params.store.db
        .query("SELECT * FROM run_recovery_journal WHERE run_id = ? AND status = 'prepared'")
        .get(params.runId) as Record<string, unknown> | undefined);
      if (existingRow) {
        const existing = yield* rowToRecoveryJournal(existingRow);
        if (existing.action !== params.action) {
          return yield* recoveryError(
            `Run ${params.runId} already has prepared ${existing.action} recovery ${existing.recoveryId}`,
          );
        }
        if (existing.expectedRunRevision !== params.expectedRunRevision) {
          return yield* recoveryError(
            `Recovery journal ${existing.recoveryId} expects run revision ${existing.expectedRunRevision}, found ${params.expectedRunRevision}`,
          );
        }
        const merged = [...new Set([...existing.cancelledClaimIds, ...selected.map((claim) => claim.claimId)])];
        if (merged.length !== existing.cancelledClaimIds.length) {
          yield* fromSync(() => params.store.db
            .query(
              `UPDATE run_recovery_journal
               SET cancelled_claim_ids_json = ?
               WHERE recovery_id = ? AND status = 'prepared'`,
            )
            .run(JSON.stringify(merged), existing.recoveryId));
        }
        return yield* recoveryJournalById(params.store, existing.recoveryId);
      }
      const recoveryId = randomUUID();
      const createdAt = yield* nowEffect;
      yield* fromSync(() => params.store.db
        .query(
          `INSERT INTO run_recovery_journal (
             recovery_id, run_id, action, command_id, correlation_id,
             recovery_reason, expected_run_revision, cancelled_claim_ids_json,
             cancelled_operation_ids_json, status, caused_by_event_id, created_at, completed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 'prepared', NULL, ?, NULL)`,
        )
        .run(
          recoveryId,
          params.runId,
          params.action,
          params.commandId,
          params.correlationId,
          params.reason,
          params.expectedRunRevision,
          JSON.stringify(selected.map((claim) => claim.claimId)),
          createdAt,
        ));
      return yield* recoveryJournalById(params.store, recoveryId);
    }));

    const activeById = new Map((yield* fromSync(() => activeClaimsForRun(params.store, params.runId))).map((claim) => [claim.claimId, claim]));
    const claims: PreparedRecoveryClaim[] = [];
    for (const claimId of journal.cancelledClaimIds) {
      const claim = activeById.get(claimId);
      if (!claim) {
        const summary = yield* fromSync(() => recoverySummaryForClaim(params.store, claimId));
        if (summary?.recovery_id !== journal.recoveryId) {
          return yield* recoveryError(
            `Journaled claim ${claimId} is neither active nor settled by recovery ${journal.recoveryId}`,
          );
        }
        continue;
      }
      const executionEvidence = yield* fromSync(() => workerStateHasExecutionEvidence(params.store, claim.workerStateId));
      const bestCheckpoint = yield* fromSync(() => bestCheckpointForWorkerState(params.store, claim.workerStateId));
      const requeued = bestCheckpoint == null;
      const summaryPath = yield* writeRecoverySummary({
        claim,
        globals: params.globals,
        recoveryCreatedAt: journal.createdAt,
        recoveryId: journal.recoveryId,
        requeued,
        reason: journal.recoveryReason,
        runId: params.runId,
      });
      claims.push({ claim, executionEvidence, bestCheckpoint, requeued, summaryPath });
    }
    const prepared: PreparedRunClaimRecovery = { journal, claims, scannedActiveClaims: allActive.length };
    return prepared;
  });

/** Settles every journaled SQL subject inside the caller's run transition tx. */
export function settlePreparedRunClaimRecovery(
  params: PrepareRunClaimRecoveryParams,
  prepared: PreparedRunClaimRecovery,
): RecoverClaimsResult {
  return runSync(settlePreparedRunClaimRecoveryEffect(params, prepared));
}

export const settlePreparedRunClaimRecoveryEffect = (
  params: PrepareRunClaimRecoveryParams,
  prepared: PreparedRunClaimRecovery,
) =>
  Effect.gen(function* () {
    const force = params.force ?? false;
    if (!params.store.db.inTransaction) {
      return yield* recoveryError("Prepared run claim recovery must settle inside the run transition transaction");
    }
    const journal = yield* recoveryJournalById(params.store, prepared.journal.recoveryId);
    if (journal.status !== "prepared" || journal.runId !== params.runId || journal.action !== params.action) {
      return yield* recoveryError(`Recovery journal ${journal.recoveryId} no longer matches ${params.action} for run ${params.runId}`);
    }
    const recovered: Record<string, unknown>[] = [];
    const queuedIntegrations: string[] = [];
    for (const item of prepared.claims) {
      const claimRow = yield* targetClaimRow(params.store, item.claim.claimId);
      if (!claimRow || claimRow.run_id !== params.runId) {
        return yield* recoveryError(`Journaled claim ${item.claim.claimId} does not belong to run ${params.runId}`);
      }
      if (claimRow.status === "closed") {
        const summary = yield* fromSync(() => recoverySummaryForClaim(params.store, item.claim.claimId));
        if (summary?.recovery_id !== journal.recoveryId) {
          return yield* recoveryError(`Journaled claim ${item.claim.claimId} was closed outside recovery ${journal.recoveryId}`);
        }
        continue;
      }
      if (claimRow.status !== "active") {
        return yield* recoveryError(`Journaled claim ${item.claim.claimId} has unsupported status ${claimRow.status}`);
      }
      yield* closeWorkerStateEffect(params.store, {
        workerStateId: item.claim.workerStateId,
        authority: { host: "claim-recovery" },
        lifecycleStatus: "error",
        epochTargetStatus: item.requeued ? "admitted" : "finished",
        errorSummary: `Recovered interrupted active worker: ${journal.recoveryReason}`,
        summary: {
          recovery_id: journal.recoveryId,
          run_id: params.runId,
          epoch_id: item.claim.epochId,
          epoch_target_id: item.claim.epochTargetId,
          target_claim_id: item.claim.claimId,
          worker_state_id: item.claim.workerStateId,
          worker_id: item.claim.workerId,
          target: item.claim.target,
          write_set: item.claim.writeSet,
          summary_path: item.summaryPath,
          recovered_by: "recover-claims",
          recovery_reason: journal.recoveryReason,
          execution_evidence: item.executionEvidence,
          selected_checkpoint_id: item.bestCheckpoint?.id ?? null,
          epoch_target_status: item.requeued ? "admitted" : "finished",
          requeued: item.requeued,
        },
      });
      const wakeEvent = yield* fromSync(() => addEvent(params.store, params.runId, "worker_error", "recover-claims", {
        recovery_id: journal.recoveryId,
        worker_state_id: item.claim.workerStateId,
        target_claim_id: item.claim.claimId,
        epoch_target_id: item.claim.epochTargetId,
        worker_id: item.claim.workerId,
        lifecycle_status: "error",
        execution_evidence: item.executionEvidence,
        selected_checkpoint_id: item.bestCheckpoint?.id ?? null,
        epoch_target_status: item.requeued ? "admitted" : "finished",
        requeued: item.requeued,
        summary_path: item.summaryPath,
        reason: journal.recoveryReason,
      }));
      let integrationItemId: string | null = null;
      if (item.bestCheckpoint) {
        const integration = yield* enqueueWorkerOutputIntegrationEffect(params.store, {
          runId: params.runId,
          epochId: item.claim.epochId,
          epochTargetId: item.claim.epochTargetId,
          targetClaimId: item.claim.claimId,
          workerStateId: item.claim.workerStateId,
          workerCheckpointId: item.bestCheckpoint.id,
          targetKey: `${recordString(item.claim.target.unit)}::${recordString(item.claim.target.symbol)}`,
          patchPath: item.bestCheckpoint.patchPath ?? null,
          diffPath: item.bestCheckpoint.diffPath ?? null,
          writeSet: item.claim.writeSet,
          metadata: {
            recovery_id: journal.recoveryId,
            lifecycle_status: "error",
            recovered_by: "recover-claims",
            recovery_reason: journal.recoveryReason,
            worker_state_summary_path: item.summaryPath,
            worker_worktree_path: item.claim.worktreePath ?? null,
            target: item.claim.target,
          },
        });
        integrationItemId = integration.id;
        queuedIntegrations.push(integration.id);
      }
      recovered.push({
        claimId: item.claim.claimId,
        workerStateId: item.claim.workerStateId,
        epochTargetId: item.claim.epochTargetId,
        workerId: item.claim.workerId,
        target: item.claim.target,
        writeSet: item.claim.writeSet,
        executionEvidence: item.executionEvidence,
        selectedCheckpointId: item.bestCheckpoint?.id ?? null,
        epochTargetStatus: item.requeued ? "admitted" : "finished",
        requeued: item.requeued,
        wakeEvent,
        workerStateSummary: item.summaryPath,
        workerOutputIntegrationItemId: integrationItemId,
      });
    }

    for (const claimId of journal.cancelledClaimIds) {
      const row = yield* targetClaimRow(params.store, claimId);
      const summary = yield* fromSync(() => recoverySummaryForClaim(params.store, claimId));
      if (!row || row.run_id !== params.runId || row.status !== "closed" || summary?.recovery_id !== journal.recoveryId) {
        return yield* recoveryError(`Recovery ${journal.recoveryId} did not settle journaled claim ${claimId}`);
      }
    }
    const remainingActive = yield* fromSync(() => activeClaimsForRun(params.store, params.runId));
    if (remainingActive.length > 0) {
      return yield* recoveryError(
        `Recovery ${journal.recoveryId} found unjournaled active claim(s): ${remainingActive.map((claim) => claim.claimId).join(", ")}`,
      );
    }
    const blockers: RunBlocker[] = [];
    if (queuedIntegrations.length > 0) {
      blockers.push({
        code: "worker_output_integration_lease_unavailable",
        message: `Recovery left worker output integration work queued until dispatch authority is available: ${queuedIntegrations.join(", ")}`,
        source_kind: "worker_output_integration",
        source_id: queuedIntegrations.join(","),
        recoverable: true,
      });
    }
    const result: RecoverClaimsResult = {
      runId: params.runId,
      force,
      scannedActiveClaims: prepared.scannedActiveClaims,
      recoveredClaims: journal.cancelledClaimIds.length,
      recovered: journal.cancelledClaimIds.map((claimId) =>
        recovered.find((entry) => entry.claimId === claimId) ?? { claimId, recoveryId: journal.recoveryId },
      ),
      workerOutputIntegration:
        queuedIntegrations.length > 0 ? { queued: queuedIntegrations, processed: [] } : null,
      blockers,
      skippedActiveClaims: [],
    };
    return result;
  });

export function completeRunRecoveryJournal(
  store: StateStore,
  input: { recoveryId: string; causedByEventId: string; completedAt?: string },
): RecoveryJournalRecord {
  return runSync(completeRunRecoveryJournalEffect(store, input));
}

export const completeRunRecoveryJournalEffect = (
  store: StateStore,
  input: { recoveryId: string; causedByEventId: string; completedAt?: string },
) =>
  Effect.gen(function* () {
    if (!store.db.inTransaction) {
      return yield* recoveryError("Recovery journal completion must share the run transition transaction");
    }
    const completedAt = input.completedAt ?? (yield* nowEffect);
    const result = yield* fromSync(() => store.db
      .query(
        `UPDATE run_recovery_journal
         SET status = 'completed', caused_by_event_id = ?, completed_at = ?
         WHERE recovery_id = ? AND status = 'prepared'`,
      )
      .run(input.causedByEventId, completedAt, input.recoveryId));
    if (result.changes !== 1) return yield* recoveryError(`Recovery journal ${input.recoveryId} could not be completed`);
    return yield* recoveryJournalById(store, input.recoveryId);
  });

export async function recoverActiveClaims(params: RecoverActiveClaimsParams): Promise<RecoverClaimsResult> {
  return runPromise(recoverActiveClaimsEffect(params));
}

export const recoverActiveClaimsEffect = (params: RecoverActiveClaimsParams) =>
  Effect.gen(function* () {
    const preparedJournal = yield* fromSync(() => params.store.db
      .query("SELECT recovery_id, action FROM run_recovery_journal WHERE run_id = ? AND status = 'prepared'")
      .get(params.runId) as { recovery_id: string; action: string } | undefined);
    if (preparedJournal) {
      return yield* recoveryError(
        `Run ${params.runId} has prepared ${preparedJournal.action} recovery ${preparedJournal.recovery_id}; resume that run control operation before standalone claim recovery`,
      );
    }
    const force = params.force ?? false;
    const claimIdFilter = params.claimIdFilter ?? "";
    const workerStateIdFilter = params.workerStateIdFilter ?? "";
    const workerIdFilter = params.workerIdFilter ?? "";
    const processIntegrations = params.processIntegrations ?? true;
    const activeClaims = yield* fromSync(() => activeClaimsForRun(params.store, params.runId));
    const selectedClaims = activeClaims.filter((claim) => {
      if (claimIdFilter && claim.claimId !== claimIdFilter) return false;
      if (workerStateIdFilter && claim.workerStateId !== workerStateIdFilter) return false;
      if (workerIdFilter && claim.workerId !== workerIdFilter) return false;
      return force || claimExpired(claim.ttl);
    });
    const skippedClaims = activeClaims.filter((claim) => !selectedClaims.some((selected) => selected.claimId === claim.claimId));
    const recovered: Record<string, unknown>[] = [];
    const queuedIntegrations: string[] = [];
    const blockers: RunBlocker[] = [];

    for (const claim of selectedClaims) {
      const hadExecutionEvidence = yield* fromSync(() => workerStateHasExecutionEvidence(params.store, claim.workerStateId));
      const bestCheckpoint = yield* fromSync(() => bestCheckpointForWorkerState(params.store, claim.workerStateId));
      const requeued = bestCheckpoint == null;
      const summaryPath = yield* writeRecoverySummary({ claim, globals: params.globals, requeued, reason: params.reason, runId: params.runId });
      yield* closeWorkerStateEffect(params.store, {
        workerStateId: claim.workerStateId,
        authority: { host: "claim-recovery" },
        lifecycleStatus: "error",
        epochTargetStatus: requeued ? "admitted" : "finished",
        errorSummary: `Recovered interrupted active worker: ${params.reason}`,
        infrastructureFailure: infrastructureFailureReason(params.reason)
          ? { reason: params.reason }
          : null,
        summary: {
          run_id: params.runId,
          epoch_id: claim.epochId,
          epoch_target_id: claim.epochTargetId,
          target_claim_id: claim.claimId,
          worker_state_id: claim.workerStateId,
          worker_id: claim.workerId,
          target: claim.target,
          write_set: claim.writeSet,
          summary_path: summaryPath,
          recovered_by: "recover-claims",
          recovery_reason: params.reason,
          execution_evidence: hadExecutionEvidence,
          selected_checkpoint_id: bestCheckpoint?.id ?? null,
          epoch_target_status: requeued ? "admitted" : "finished",
          requeued,
        },
      });
      const wakeEvent = yield* fromSync(() => addEvent(params.store, params.runId, "worker_error", "recover-claims", {
        worker_state_id: claim.workerStateId,
        target_claim_id: claim.claimId,
        epoch_target_id: claim.epochTargetId,
        worker_id: claim.workerId,
        lifecycle_status: "error",
        execution_evidence: hadExecutionEvidence,
        selected_checkpoint_id: bestCheckpoint?.id ?? null,
        epoch_target_status: requeued ? "admitted" : "finished",
        requeued,
        summary_path: summaryPath,
        reason: params.reason,
      }));
      let integrationItemId: string | null = null;
      if (bestCheckpoint) {
        const item = yield* enqueueWorkerOutputIntegrationEffect(params.store, {
          runId: params.runId,
          epochId: claim.epochId,
          epochTargetId: claim.epochTargetId,
          targetClaimId: claim.claimId,
          workerStateId: claim.workerStateId,
          workerCheckpointId: bestCheckpoint.id,
          targetKey: `${recordString(claim.target.unit)}::${recordString(claim.target.symbol)}`,
          patchPath: bestCheckpoint.patchPath ?? null,
          diffPath: bestCheckpoint.diffPath ?? null,
          writeSet: claim.writeSet,
          metadata: {
            lifecycle_status: "error",
            recovered_by: "recover-claims",
            recovery_reason: params.reason,
            worker_state_summary_path: summaryPath,
            worker_worktree_path: claim.worktreePath ?? null,
            target: claim.target,
          },
        });
        integrationItemId = item.id;
        queuedIntegrations.push(item.id);
      }
      recovered.push({
        claimId: claim.claimId,
        workerStateId: claim.workerStateId,
        epochTargetId: claim.epochTargetId,
        workerId: claim.workerId,
        target: claim.target,
        writeSet: claim.writeSet,
        executionEvidence: hadExecutionEvidence,
        selectedCheckpointId: bestCheckpoint?.id ?? null,
        epochTargetStatus: requeued ? "admitted" : "finished",
        requeued,
        wakeEvent,
        workerStateSummary: summaryPath,
        workerOutputIntegrationItemId: integrationItemId,
      });
    }
    let workerOutputIntegration: { queued: string[]; processed: WorkerOutputIntegrationApplyResult[] } | null = null;
    if (queuedIntegrations.length > 0) {
      workerOutputIntegration = { queued: queuedIntegrations, processed: [] };
    }
    const leaseId = params.leaseId;
    if (processIntegrations && queuedIntegrations.length > 0 && leaseId?.trim()) {
      const integration = yield* processWorkerOutputIntegrationQueueEffect({
        dryRun: params.globals.dryRunAgents,
        leaseId,
        // The resolved game's ordering policy; without one the queue resolves the run's game.
        ...(params.globals.game ? { ordering: editScopePolicyFromGame(params.globals.game) } : {}),
        repoRoot: params.repoRoot,
        runId: params.runId,
        stateDir: params.globals.stateDir,
        store: params.store,
        limit: Math.max(16, queuedIntegrations.length),
      });
      workerOutputIntegration = {
        queued: queuedIntegrations,
        processed: integration.processed,
      };
    } else if (processIntegrations && queuedIntegrations.length > 0) {
      blockers.push({
        code: "worker_output_integration_lease_unavailable",
        message: `Recovery left worker output integration work queued until dispatch authority is available: ${queuedIntegrations.join(", ")}`,
        source_kind: "worker_output_integration",
        source_id: queuedIntegrations.join(","),
        recoverable: true,
      });
    }

    const result: RecoverClaimsResult = {
      runId: params.runId,
      force,
      scannedActiveClaims: activeClaims.length,
      recoveredClaims: recovered.length,
      recovered,
      workerOutputIntegration,
      blockers,
      skippedActiveClaims: skippedClaims.map((claim) => ({
        claimId: claim.claimId,
        workerStateId: claim.workerStateId,
        workerId: claim.workerId,
        ttl: claim.ttl,
        target: claim.target,
        reason:
          claimIdFilter && claim.claimId !== claimIdFilter
            ? "claim_id_filter"
            : workerStateIdFilter && claim.workerStateId !== workerStateIdFilter
              ? "worker_state_id_filter"
              : workerIdFilter && claim.workerId !== workerIdFilter
                ? "worker_id_filter"
                : force
                  ? "filtered"
                  : "not_expired_without_force",
      })),
    };
    return result;
  });

const writeRecoverySummary = (params: {
  claim: ActiveClaimRecord;
  globals: GlobalArgs;
  recoveryCreatedAt?: string;
  recoveryId?: string;
  requeued: boolean;
  reason: string;
  runId: string;
}) =>
  Effect.gen(function* () {
    const artifactDir = recoveryArtifactDir(params.globals, params.runId, params.claim.workerStateId);
    yield* fromPromise(() => mkdir(artifactDir, { recursive: true }));
    const summaryPath = resolve(artifactDir, "recovered_worker_state.json");
    const recoveredAt = params.recoveryCreatedAt ?? (yield* nowEffect);
    yield* fromPromise(() => writeFile(
      summaryPath,
      JSON.stringify(
        {
          run_id: params.runId,
          recovery_id: params.recoveryId ?? null,
          epoch_id: params.claim.epochId,
          epoch_target_id: params.claim.epochTargetId,
          target_claim_id: params.claim.claimId,
          worker_state_id: params.claim.workerStateId,
          worker_id: params.claim.workerId,
          target: params.claim.target,
          write_set: params.claim.writeSet,
          worktree_path: params.claim.worktreePath ?? null,
          lifecycle_status: "error",
          epoch_target_status: params.requeued ? "admitted" : "finished",
          requeued: params.requeued,
          recovered_by: "recover-claims",
          recovery_reason: params.reason,
          ttl: params.claim.ttl,
          heartbeat_at: params.claim.heartbeatAt,
          recovered_at: recoveredAt,
        },
        null,
        2,
      ),
    ));
    return summaryPath;
  });

export async function recoverClaims(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(recoverClaimsEffect(globals, args));
}

export const recoverClaimsEffect = (globals: GlobalArgs, args: Map<string, string | true>) =>
  Effect.acquireUseRelease(
    openStateEffect(globals.stateDir),
    (store) =>
      Effect.gen(function* () {
        const latest = yield* getLatestRunEffect(store);
        const runId = stringArg(args, "--run-id", latest?.id ?? "");
        if (!runId) return yield* recoveryError("No run found. Run init-run first.");
        const run = yield* getRunEffect(store, runId);
        if (!run) return yield* recoveryError(`Run not found: ${runId}`);

        const force = booleanArg(args, "--force");
        const claimIdFilter = stringArg(args, "--claim-id", "");
        const workerStateIdFilter = stringArg(args, "--worker-state-id", "");
        const workerIdFilter = stringArg(args, "--worker-id", "");
        const leaseId = stringArg(args, "--lease-id", "").trim();
        const reason = stringArg(args, "--reason", force ? "forced worker recovery after interrupted worker process" : "expired worker claim recovery");
        const result = yield* recoverActiveClaimsEffect({
          globals,
          store,
          runId,
          repoRoot: run.game?.repoRoot ?? globals.repoRoot,
          force,
          claimIdFilter,
          workerStateIdFilter,
          workerIdFilter,
          ...(leaseId ? { leaseId } : {}),
          reason,
        });

        yield* Console.log(
          JSON.stringify(
            result,
            null,
            2,
          ),
        );
      }),
    (store) => Effect.sync(() => store.db.close()),
  );
