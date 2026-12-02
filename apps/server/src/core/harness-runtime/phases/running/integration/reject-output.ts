import {
  addEvent,
  type StateStore,
  type WorkerOutputIntegrationRecord,
  type WorkerOutputIntegrationUpdate,
} from "@server/core/harness-runtime/run-state";
import {
  updateWorkerOutputIntegrationEffect,
  type WorkerOutputIntegrationError,
} from "@server/core/harness-runtime/run-state/worker-output-integration.js";
import { immediateTransactionEffect, nowEffect } from "@server/core/orchestrator-state";
import { fromSync, runSync, type Rejected } from "@server/core/shared/run";
import { Data, Effect } from "effect";

/** A worker output could not be rejected: it has no checkpoint, or its checkpoint row is gone. */
export class WorkerOutputRejectError extends Data.TaggedError("WorkerOutputRejectError")<{ readonly message: string }> {}

// RejectWorkerOutputIntegrationInput stays a TypeScript type: it uses the imported type WorkerOutputIntegrationRecord.
export interface RejectWorkerOutputIntegrationInput {
  outcome: WorkerOutputIntegrationRecord;
  disposition: string;
  /** Event source: "operator" for resolve-integration, "worker-output-integration" for the queue's gates. */
  actor: string;
  reason: string;
  /** Merged into the outcome's metadata. */
  metadata: Record<string, unknown>;
  /** Further outcome fields (summary path, failure reasons) written in the same transaction. */
  update?: Omit<WorkerOutputIntegrationUpdate, "status" | "disposition" | "resolvedAt" | "metadata">;
  /** Merged into the checkpoint's metadata_json under these keys, in the same transaction. */
  checkpointMetadata?: Record<string, unknown>;
  /** Event payload; defaults to the outcome, target, checkpoint and reason. */
  eventPayload?: Record<string, unknown>;
}

// RejectWorkerOutputIntegrationResult stays a TypeScript type: it uses the imported type WorkerOutputIntegrationRecord.
export interface RejectWorkerOutputIntegrationResult {
  updated: WorkerOutputIntegrationRecord;
  resolvedAt: string;
  eventId: string;
}

/**
 * Terminal `rejected` disposition for one worker output, atomically: the
 * outcome row, the checkpoint deselected (`selected = 0`, so the target is
 * re-admitted by the next epoch's board admission) and the event. Callers own
 * their own guards (the operator wrapper's live-lease check; the queue's
 * serial claim).
 */
export function rejectWorkerOutputIntegrationRecord(
  store: StateStore,
  input: RejectWorkerOutputIntegrationInput,
): RejectWorkerOutputIntegrationResult {
  return runSync(rejectWorkerOutputIntegrationRecordEffect(store, input));
}

export const rejectWorkerOutputIntegrationRecordEffect = (
  store: StateStore,
  input: RejectWorkerOutputIntegrationInput,
): Effect.Effect<RejectWorkerOutputIntegrationResult, WorkerOutputRejectError | WorkerOutputIntegrationError | Rejected> =>
  Effect.gen(function* () {
    const checkpointId = input.outcome.workerCheckpointId;
    if (!checkpointId) return yield* new WorkerOutputRejectError({ message: `Worker output integration ${input.outcome.id} has no checkpoint` });
    return yield* immediateTransactionEffect(store.db, Effect.gen(function* () {
      const resolvedAt = yield* nowEffect;
      const updated = yield* updateWorkerOutputIntegrationEffect(store, input.outcome.id, {
        ...(input.update ?? {}),
        status: "rejected",
        disposition: input.disposition,
        resolvedAt,
        metadata: input.metadata,
      });
      const checkpointUpdate = yield* fromSync(() => store.db
        .query("UPDATE worker_checkpoints SET selected = 0 WHERE id = ?")
        .run(checkpointId));
      if (checkpointUpdate.changes !== 1) {
        return yield* new WorkerOutputRejectError({ message: `Worker checkpoint not found: ${checkpointId}` });
      }
      const checkpointMetadata = input.checkpointMetadata;
      if (checkpointMetadata) {
        yield* fromSync(() => {
          const row = store.db.query("SELECT metadata_json FROM worker_checkpoints WHERE id = ?").get(checkpointId) as { metadata_json?: unknown } | undefined;
          let current: Record<string, unknown> = {};
          try {
            const parsed: unknown = typeof row?.metadata_json === "string" ? JSON.parse(row.metadata_json) : {};
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
          } catch {
            current = {};
          }
          store.db
            .query("UPDATE worker_checkpoints SET metadata_json = ? WHERE id = ?")
            .run(JSON.stringify({ ...current, ...checkpointMetadata }), checkpointId);
        });
      }
      const eventId = yield* fromSync(() => addEvent(store, input.outcome.runId, "worker_integration_rejected", input.actor, input.eventPayload ?? {
        outcome_id: input.outcome.id,
        target_key: input.outcome.targetKey,
        checkpoint_id: checkpointId,
        reason: input.reason,
      }));
      const result: RejectWorkerOutputIntegrationResult = { updated, resolvedAt, eventId };
      return result;
    }));
  });
