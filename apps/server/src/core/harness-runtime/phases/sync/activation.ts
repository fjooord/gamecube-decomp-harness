import type { StateStore } from "@server/core/orchestrator-state";
import type { EventActor } from "@server/core/harness-state/events.js";
import { requireActiveLeaseEffect } from "@server/core/harness-state/lease.js";
import { runSync } from "@server/core/shared/run";
import { Data, Effect } from "effect";
import { getSyncStateEffect, transitionSyncEffect } from "./state.js";
import type { SyncState } from "./types.js";

/** The acquired lease or the sync does not match the start being activated. */
export class SyncActivationError extends Data.TaggedError("SyncActivationError")<{ readonly message: string }> {}

const activationError = (message: string) => new SyncActivationError({ message });

// ActivateAcquiredSyncInput stays a TypeScript type: it uses the imported type EventActor.
export interface ActivateAcquiredSyncInput {
  actor: EventActor;
  store: StateStore;
  gameId: string;
  syncId: string;
  leaseId: string;
  commandId: string;
  correlationId: string;
  causationId: string;
  spanId?: string;
  occurredAt?: string;
}

/**
 * Records the operator-authorized start only after dispatch authority exists.
 * The initial click may have happened before a run drained; acquiring the
 * queued handoff lease is the durable condition that permits ingesting.
 */
export function activateAcquiredSync(input: ActivateAcquiredSyncInput): SyncState {
  return runSync(activateAcquiredSyncEffect(input));
}

export const activateAcquiredSyncEffect = (input: ActivateAcquiredSyncInput) => Effect.gen(function* () {
  const lease = yield* requireActiveLeaseEffect(input.store, input.leaseId, input.gameId);
  if (lease.kind !== "sync" || lease.workflow_id !== input.syncId) {
    return yield* activationError(
      `Dispatch lease ${lease.lease_id} belongs to ${lease.kind}:${lease.workflow_id}, not sync:${input.syncId}`,
    );
  }
  const sync = yield* getSyncStateEffect(input.store, input.syncId);
  if (!sync) return yield* activationError(`Sync not found: ${input.syncId}`);
  if (sync.game_id !== input.gameId) {
    return yield* activationError(`Sync ${sync.sync_id} belongs to ${sync.game_id}, not ${input.gameId}`);
  }
  if (sync.status === "ingesting") return sync;
  if (sync.status !== "requested") {
    return yield* activationError(`sync.start requires requested status; ${sync.sync_id} is ${sync.status}`);
  }
  return yield* transitionSyncEffect(input.store, sync.sync_id, {
    actor: input.actor,
    commandId: input.commandId,
    correlationId: input.correlationId,
    causationId: input.causationId,
    expectedRevision: sync.revision,
    occurredAt: input.occurredAt,
    patch: { status: "ingesting" },
    payload: { lease_id: lease.lease_id, activation: "operator_sync_start" },
    spanId: input.spanId,
  });
});
