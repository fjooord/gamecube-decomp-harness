import { randomUUID } from "node:crypto";
import {
  getDispatchStateEffect,
  getHarnessStateEffect,
  initializeDispatchStateEffect,
  releaseDispatchDetailedEffect,
  requestDispatchEffect,
  requireActiveLeaseEffect,
  requireLease,
  type DispatchLease,
  type DispatchKind,
  type EventActor,
} from "@server/core/harness-state";
import { newSpanId } from "@server/core/harness-state/events.js";
import { openStateEffect } from "@server/core/orchestrator-state";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

export const DispatchGuardContext = Schema.Struct({
  game: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Struct({ gameId: Schema.mutableKey(Schema.String) })))),
  stateDir: Schema.mutableKey(Schema.String)
})
export type DispatchGuardContext = typeof DispatchGuardContext.Type

export interface DispatchGuardInput {
  actor?: EventActor;
  beginHandoffOnQueue?: boolean;
  commandId?: string;
  kind: DispatchKind;
  gameId?: string;
  reason: string;
  spanId?: string;
  stopRunOnHandoff?: (input: { reason: string; runId: string }) => Promise<unknown>;
  workflowId: string;
}

export type DispatchLeaseRevalidator = () => DispatchLease;

/** The dispatch lease is held by another workflow, so this section was queued and not run. */
export class DispatchLeaseUnavailableError extends Data.TaggedError("DispatchLeaseUnavailableError")<{
  readonly message: string;
  readonly blockedBy: { kind: DispatchKind; workflowId: string; leaseId: string };
}> {}

const leaseUnavailable = (blockedBy: { kind: DispatchKind; workflowId: string; leaseId: string }) =>
  new DispatchLeaseUnavailableError({ message: `Dispatch lease is held by ${blockedBy.kind}:${blockedBy.workflowId}`, blockedBy });

/** A dispatch section was refused: no game id, the harness is not ready for a run, or a handoff is not allowed. */
export class DispatchGuardError extends Data.TaggedError("DispatchGuardError")<{ readonly message: string }> {}

const guardError = (message: string) => new DispatchGuardError({ message });

const gameIdFor = (context: DispatchGuardContext, input: DispatchGuardInput): Effect.Effect<string, DispatchGuardError> => {
  const gameId = input.gameId ?? context.game?.gameId;
  return gameId ? Effect.succeed(gameId) : Effect.fail(guardError(`${input.kind} dispatch requires a game id`));
};

/**
 * Runs one checkout-mutating workflow section under the canonical dispatch
 * lease. Acquisition, fencing, and release all go through harness-state's
 * public API; the workflow body never reaches into dispatch_state directly.
 */
export async function withDispatchLease<T>(
  context: DispatchGuardContext,
  input: DispatchGuardInput,
  operation: (leaseId: string, revalidateLease: DispatchLeaseRevalidator) => Promise<T>,
): Promise<T> {
  return runPromise(withDispatchLeaseEffect(context, input, operation));
}

export const withDispatchLeaseEffect = <T>(
  context: DispatchGuardContext,
  input: DispatchGuardInput,
  operation: (leaseId: string, revalidateLease: DispatchLeaseRevalidator) => Promise<T>,
) => Effect.gen(function* () {
  const gameId = yield* gameIdFor(context, input);
  const actor = input.actor ?? "operator";
  const commandId = input.commandId ?? `command-${input.kind}-${randomUUID()}`;
  const actionSpanId = input.spanId ?? newSpanId();
  const store = yield* openStateEffect(context.stateDir);
  const held: { leaseId: string | null } = { leaseId: null };
  const runUnderLease = (heldLeaseId: string) => Effect.gen(function* () {
    held.leaseId = heldLeaseId;
    yield* requireActiveLeaseEffect(store, heldLeaseId, gameId);
    const revalidateLease: DispatchLeaseRevalidator = () => requireLease(store, heldLeaseId, gameId);
    return yield* fromPromise(() => operation(heldLeaseId, revalidateLease));
  });
  const body = Effect.gen(function* () {
    const canonicalState = yield* getHarnessStateEffect(store.db, gameId);
    if (input.kind === "run") {
      if (!canonicalState) return yield* guardError("Run dispatch requires an initialized harness");
      if (canonicalState.execution.desired !== "run" || !canonicalState.source.head ||
        canonicalState.execution.blockers.length > 0 ||
        Object.values(canonicalState.readiness).some(status => status !== "ready")) {
        return yield* guardError("Run dispatch requires desired run, an accepted head, and ready harness gates");
      }
      if (canonicalState.history.run_id && canonicalState.history.run_id !== input.workflowId) {
        return yield* guardError(`Run dispatch must continue ${canonicalState.history.run_id}`);
      }
    }
    yield* initializeDispatchStateEffect(store, { gameId, traceId: `trace-game-${gameId}` });
    const current = (yield* getDispatchStateEffect(store, gameId))?.active_workflow;
    if (
      input.beginHandoffOnQueue &&
      current?.kind === input.kind &&
      current.workflow_id === input.workflowId &&
      current.status === "active"
    ) {
      return yield* runUnderLease(current.lease_id);
    }
    const decision = yield* requestDispatchEffect(store, {
      actor,
      commandId,
      correlationId: input.workflowId,
      kind: input.kind,
      gameId,
      reason: input.reason,
      ...(input.beginHandoffOnQueue === undefined ? {} : { handoffOnQueue: input.beginHandoffOnQueue }),
      workflowId: input.workflowId,
      spanId: actionSpanId,
    });
    if (decision.queued) {
      if (input.beginHandoffOnQueue) {
        if (actor !== "operator") return yield* guardError("Dispatch handoff activation is operator-only");
        const holder = decision.blockedBy;
        if (holder.kind !== "run") {
          return yield* guardError(
            `Cannot hand off ${holder.kind}:${holder.workflow_id} to ${input.kind}:${input.workflowId}; only the active run supports operator handoff`,
          );
        }
        if (holder.status !== "active") {
          return yield* guardError(
            `Cannot begin dispatch handoff while ${holder.kind}:${holder.workflow_id} is ${holder.status}`,
          );
        }
        const stopRunOnHandoff = input.stopRunOnHandoff;
        if (!stopRunOnHandoff) return yield* guardError("Dispatch handoff requires a managed run stop callback");
        yield* fromPromise(() => stopRunOnHandoff({ reason: input.reason, runId: holder.workflow_id }));
      }
      return yield* leaseUnavailable({
        kind: decision.blockedBy.kind,
        workflowId: decision.blockedBy.workflow_id,
        leaseId: decision.blockedBy.lease_id,
      });
    }
    return yield* runUnderLease(decision.leaseId);
  });
  // try { body } finally { try { release } finally { close } }: a release or
  // close failure replaces the body's outcome, as the finally blocks did.
  const outcome = yield* Effect.exit(body);
  const heldLeaseId = held.leaseId;
  const released = yield* Effect.exit(heldLeaseId === null ? Effect.void : releaseDispatchDetailedEffect(store, {
    actor,
    commandId,
    correlationId: input.workflowId,
    leaseId: heldLeaseId,
    gameId,
    spanId: actionSpanId,
  }));
  yield* fromSync(() => store.db.close());
  yield* released;
  return yield* outcome;
});
