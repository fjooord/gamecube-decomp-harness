import { randomUUID } from "node:crypto";
import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { immediateTransactionEffect } from "@server/core/orchestrator-state";
import { reconcilePendingIntegrations } from "@server/core/harness-state/pending-integrations.js";
import { newSpanId, type EventActor } from "@server/core/harness-state/events.js";
import { getHarnessStateEffect, transitionHarnessStateEffect } from "@server/core/harness-state/state.js";
import {
  getDispatchStateEffect,
  initializeDispatchStateEffect,
  recoverDispatchEffect,
  releaseDispatchDetailedEffect,
  requestDispatchEffect,
  requireLeaseEffect,
  STALE_DISPATCH_LEASE_MS,
  type DispatchLease,
} from "@server/core/harness-state";
import {
  completeRunRecoveryJournalEffect,
  prepareRunClaimRecoveryEffect,
  settlePreparedRunClaimRecoveryEffect,
} from "@server/core/harness-runtime/phases/running/jobs/recover-claims.js";
import {
  activeClaimsForRun,
  resetEpochBoundaryRetries,
  type StateStore,
} from "@server/core/harness-runtime/run-state";
import { getRunEffect, transitionRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { activateAcquiredSync } from "@server/core/harness-runtime/phases/sync/activation.js";
import type { RunBlocker, RunRecord } from "@server/core/shared/types";
import { fromPromise, fromSync, runPromise, runSync } from "@server/core/shared/run";
import { Console, Data, Effect, Schema } from "effect"

// ConfirmedRunControlInput stays a TypeScript type: it uses the imported type StateStore.
interface ConfirmedRunControlInput {
  commandId?: string;
  confirmed: boolean;
  reason: string;
  runId: string;
  spanId?: string;
  store: StateStore;
}

// SettlingRunControlInput stays a TypeScript type: it uses ConfirmedRunControlInput, which stays a TypeScript type.
interface SettlingRunControlInput extends ConfirmedRunControlInput {
  globals: GlobalArgs;
  processIntegrations?: boolean;
  repoRoot?: string;
}

export interface RecoverRunInput extends SettlingRunControlInput {
  hasActiveProcess?: (stateDir: string) => { active: boolean };
  now?: Date | number | string;
}

export const ProcessLiveness = Schema.Literals(["live", "not_live", "unknown"])
export type ProcessLiveness = typeof ProcessLiveness.Type
export const RunDispatchLeaseStaleness = Schema.Literals(["stale", "not_stale", "process_liveness_unknown"])
export type RunDispatchLeaseStaleness = typeof RunDispatchLeaseStaleness.Type
export const FORCE_RELEASE_HEARTBEAT_FRESH_MS = 10_000;

// HardStopRunInput stays a TypeScript type: it uses SettlingRunControlInput, which stays a TypeScript type.
export type HardStopRunInput = SettlingRunControlInput;
// CancelRunInput stays a TypeScript type: it uses ConfirmedRunControlInput, which stays a TypeScript type.
export type CancelRunInput = ConfirmedRunControlInput;

// RunActionInput stays a TypeScript type: it extends the generic type `Omit<ConfirmedRunControlInput, "confirmed">`.
export interface RunActionInput extends Omit<ConfirmedRunControlInput, "confirmed"> {
  actor?: "guardian" | "operator" | "runner";
}

// SettleStoppedRunInput stays a TypeScript type: it uses RunActionInput, which stays a TypeScript type.
export interface SettleStoppedRunInput extends RunActionInput {
  leaseId?: string;
}

// ActivateRunInput stays a TypeScript type: it uses RunActionInput, which stays a TypeScript type.
export interface ActivateRunInput extends RunActionInput {
  gameId?: string;
}

// SettledRunControlResult stays a TypeScript type: it uses the imported type RunRecord.
export interface SettledRunControlResult {
  cancelledClaimIds: string[];
  cancelledOperationIds: [];
  run: RunRecord;
}

// RecoverRunResult stays a TypeScript type: it uses SettledRunControlResult, which stays a TypeScript type.
export interface RecoverRunResult extends SettledRunControlResult {
  dispatchLeaseRecovered: boolean;
  recoveryReason: string;
}

// HardStopRunResult stays a TypeScript type: it uses SettledRunControlResult, which stays a TypeScript type.
export interface HardStopRunResult extends SettledRunControlResult {
  dispatchLeaseRecovered: boolean;
}

// StoppedRunSettlementResult stays a TypeScript type: it uses the imported type RunRecord.
export interface StoppedRunSettlementResult {
  leaseId: string | null;
  run: RunRecord;
  settled: boolean;
}

// RunLeaseReconciliation stays a TypeScript type: it uses the imported type RunRecord.
export interface RunLeaseReconciliation {
  action: "released_unexpected_lease" | "paused_lease_free_run";
  message: string;
  run: RunRecord;
}

export interface ForceReleaseDispatchLeaseInput {
  commandId?: string;
  confirmed: boolean;
  gameId: string;
  hasActiveLeaseProcess: (stateDir: string, leaseId: string) => { active: boolean };
  now?: Date | number | string;
  reason: string;
  stateDir: string;
  store: StateStore;
}

/** A run control action needs operator confirmation and the request did not confirm it. */
export class RunControlConfirmationRequiredError extends Data.TaggedError("RunControlConfirmationRequiredError")<{
  readonly message: string;
  readonly action: string;
}> {}

export const runControlConfirmationRequired = (action: string) =>
  new RunControlConfirmationRequiredError({ message: `${action} requires operator confirmation`, action });

/** A run control action is blocked by the run, its lease or its process; `blockerCodes` name each reason. */
export class RunControlBlockedError extends Data.TaggedError("RunControlBlockedError")<{
  readonly message: string;
  readonly blockerCodes: string[];
}> {}

const blocked = (message: string, blockerCodes: string[]) => new RunControlBlockedError({ message, blockerCodes });

/** Run control found durable state it cannot act on: a missing run, game id or event, or a journal conflict. */
export class RunControlStateError extends Data.TaggedError("RunControlStateError")<{ readonly message: string }> {}

const stateError = (message: string) => new RunControlStateError({ message });

const requireConfirmation = (confirmed: boolean, action: string): Effect.Effect<void, RunControlConfirmationRequiredError> =>
  confirmed ? Effect.void : Effect.fail(runControlConfirmationRequired(action));

export function forceReleaseDispatchLease(input: ForceReleaseDispatchLeaseInput): { leaseId: string; released: true } {
  return runSync(forceReleaseDispatchLeaseEffect(input));
}

export const forceReleaseDispatchLeaseEffect = (input: ForceReleaseDispatchLeaseInput) => Effect.gen(function* () {
  yield* requireConfirmation(input.confirmed, "run.force_release_lease");
  return yield* immediateTransactionEffect(input.store.db, Effect.gen(function* () {
    const lease = (yield* getDispatchStateEffect(input.store, input.gameId))?.active_workflow ?? null;
    if (!lease) {
      return yield* blocked(
        `Game ${input.gameId} has no active dispatch lease`,
        ["dispatch_lease_missing"],
      );
    }

    const heartbeatAt = Date.parse(lease.heartbeat_at);
    const at = timeMs(input.now);
    if (!Number.isFinite(heartbeatAt) || !Number.isFinite(at) || at - heartbeatAt <= FORCE_RELEASE_HEARTBEAT_FRESH_MS) {
      return yield* blocked(
        `Dispatch lease ${lease.lease_id} heartbeat is recent; force-release refused`,
        ["dispatch_lease_heartbeat_recent"],
      );
    }

    const active = yield* fromSync(() => input.hasActiveLeaseProcess(input.stateDir, lease.lease_id).active).pipe(
      Effect.mapError(() => blocked(
        `Dispatch lease ${lease.lease_id} process liveness could not be determined; force-release refused`,
        ["process_liveness_unknown"],
      )),
    );
    if (active) {
      return yield* blocked(
        `Dispatch lease ${lease.lease_id} still has a live scheduler process; force-release refused`,
        ["dispatch_lease_process_live"],
      );
    }

    yield* recoverDispatchEffect(input.store, {
      actor: "operator",
      cancelledSubjectIds: [],
      commandId: input.commandId ?? `command-run-force-release-lease-${randomUUID()}`,
      correlationId: lease.workflow_id,
      gameId: input.gameId,
      leaseId: lease.lease_id,
      now: new Date(at).toISOString(),
      recoveryReason: input.reason,
    });
    const result: { leaseId: string; released: true } = { leaseId: lease.lease_id, released: true };
    return result;
  }));
});

const requireRun = (store: StateStore, runId: string) => Effect.gen(function* () {
  const run = yield* getRunEffect(store, runId);
  if (!run) return yield* stateError(`Run not found: ${runId}`);
  return run;
});

function commandId(input: Pick<ConfirmedRunControlInput, "commandId">, action: string): string {
  return input.commandId ?? `command-${action}-${randomUUID()}`;
}

const runLease = (store: StateStore, run: RunRecord) => Effect.gen(function* () {
  const lease = (yield* getDispatchStateEffect(store, run.gameId ?? undefined))?.active_workflow ?? null;
  return lease?.kind === "run" && lease.workflow_id === run.id ? lease : null;
});

interface ReconcileHardStoppedHarnessStateInput {
  cancelledClaimIds: string[];
  commandId: string;
  runId: string;
  store: StateStore;
}

export function reconcileHardStoppedHarnessState(input: ReconcileHardStoppedHarnessStateInput): void {
  runSync(reconcileHardStoppedHarnessStateEffect(input));
}

export const reconcileHardStoppedHarnessStateEffect = (input: ReconcileHardStoppedHarnessStateInput) => Effect.gen(function* () {
  const run = yield* requireRun(input.store, input.runId);
  const gameId = yield* requireGameId(run);
  const harness = yield* getHarnessStateEffect(input.store.db, gameId);
  if (!harness || harness.execution.workflow !== "run") return;
  yield* transitionHarnessStateEffect(input.store.db, {
    gameId,
    expectedRevision: harness.identity.revision,
    commandId: `${input.commandId}:harness-hard-stopped`,
    patch: { execution: { workflow: "none", status: "paused" } },
    boundary: {
      eventId: `${input.commandId}:harness-hard-stopped`,
      kind: "recovered",
      outcome: "hard_stopped",
      runId: input.runId,
      evidence: {
        run_id: input.runId,
        cancelled_claim_ids: input.cancelledClaimIds,
      },
    },
  });
});

function timeMs(value: Date | number | string | undefined): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") return Date.parse(value);
  return Date.now();
}

function mergeRunBlockers(current: RunBlocker[], additions: RunBlocker[]): RunBlocker[] {
  const merged = new Map(current.map((blocker) => [`${blocker.code}\0${blocker.source_kind}\0${blocker.source_id}`, blocker]));
  for (const blocker of additions) {
    merged.set(`${blocker.code}\0${blocker.source_kind}\0${blocker.source_id}`, blocker);
  }
  return [...merged.values()];
}

const requireGameId = (run: RunRecord, explicit?: string): Effect.Effect<string, RunControlStateError> => {
  const gameId = explicit ?? run.gameId ?? run.game?.gameId;
  return gameId ? Effect.succeed(gameId) : Effect.fail(stateError(`Run ${run.id} has no game id; dispatch authority cannot be managed`));
};

const dispatchReleaseEventId = (store: StateStore, causedByEventId: string | null) => Effect.gen(function* () {
  if (!causedByEventId) return yield* stateError("Dispatch release did not record a causal event");
  const event = yield* fromSync(() => store.db
    .query("SELECT event_type, causation_id FROM game_events WHERE event_id = ?")
    .get(causedByEventId) as { event_type: string; causation_id: string } | null);
  if (!event) return yield* stateError(`Dispatch release event ${causedByEventId} was not found`);
  if (event.event_type === "game.dispatch_released") return causedByEventId;
  if (event.event_type === "game.dispatch_acquired") return event.causation_id;
  return yield* stateError(`Dispatch release ended with unexpected event ${event.event_type}`);
});

/** Atomically acquires dispatch authority and activates a ready/paused run. */
export function activateRun(input: ActivateRunInput): { leaseId: string; run: RunRecord } {
  return runSync(activateRunEffect(input));
}

export const activateRunEffect = (input: ActivateRunInput) => Effect.gen(function* () {
  const operationCommandId = commandId(input, "run-activate");
  const actionSpanId = input.spanId ?? newSpanId();
  return yield* immediateTransactionEffect(input.store.db, Effect.gen(function* () {
    const original = yield* requireRun(input.store, input.runId);
    if (original.status === "active") {
      const existing = yield* runLease(input.store, original);
      if (!existing || existing.status !== "active") {
        return yield* blocked(`Run ${original.id} is active without its active dispatch lease`, ["run_lease_disagreement"]);
      }
      const current: { leaseId: string; run: RunRecord } = { leaseId: existing.lease_id, run: original };
      return current;
    }
    if (original.status !== "ready" && original.status !== "paused") {
      return yield* blocked(`Run ${original.id} is ${original.status}; activation requires ready or paused`, ["run_not_ready_or_paused"]);
    }
    const gameId = yield* requireGameId(original, input.gameId);
    yield* initializeDispatchStateEffect(input.store, { gameId, traceId: `trace-game-${gameId}` });
    const actor = input.actor ?? "operator";
    if (original.status === "paused") yield* fromSync(() => resetEpochBoundaryRetries(input.store, original.id));
    const decision = yield* requestDispatchEffect(input.store, {
      actor,
      commandId: operationCommandId,
      correlationId: original.id,
      kind: "run",
      gameId,
      reason: input.reason,
      spanId: actionSpanId,
      workflowId: original.id,
    });
    if (decision.queued) {
      return yield* blocked(
        `Dispatch lease is held by ${decision.blockedBy.kind}:${decision.blockedBy.workflow_id}; run ${original.id} was queued`,
        ["dispatch_lease_unavailable"],
      );
    }
    const run = yield* transitionRunEffect(input.store, original.id, {
      actor,
      causationId: decision.state.caused_by_event_id ?? operationCommandId,
      commandId: operationCommandId,
      correlationId: original.id,
      eventType: "run.activated",
      expectedRevision: original.revision,
      patch: { status: "active", stopRequest: null },
      payload: { lease_id: decision.leaseId },
      spanId: actionSpanId,
    });
    const activated: { leaseId: string; run: RunRecord } = { leaseId: decision.leaseId, run };
    return activated;
  }));
});

/** Run-loop exit boundary: release authority, activate a waiting successor, and park the run. */
export function settleStoppedRun(input: SettleStoppedRunInput): StoppedRunSettlementResult {
  return runSync(settleStoppedRunEffect(input));
}

export const settleStoppedRunEffect = (input: SettleStoppedRunInput) => Effect.gen(function* () {
  const operationCommandId = commandId(input, "run-stop-settled");
  const actionSpanId = input.spanId ?? newSpanId();
  return yield* immediateTransactionEffect(input.store.db, Effect.gen(function* () {
    const original = yield* requireRun(input.store, input.runId);
    const lease = yield* runLease(input.store, original);
    if (original.status === "paused" && !lease) {
      yield* reconcileHardStoppedHarnessStateEffect({
        cancelledClaimIds: [],
        commandId: operationCommandId,
        runId: original.id,
        store: input.store,
      });
      const settledAlready: StoppedRunSettlementResult = { leaseId: null, run: original, settled: true };
      return settledAlready;
    }
    if (original.status !== "active") {
      return yield* blocked(`Run ${original.id} is ${original.status}; stop settlement requires active`, ["run_not_settling"]);
    }
    const activeClaims = yield* fromSync(() => activeClaimsForRun(input.store, original.id));
    if (activeClaims.length > 0) {
      return yield* blocked(
        `Run ${original.id} still has ${activeClaims.length} active claim(s) at run-loop exit settlement: ${activeClaims.map((claim) => claim.claimId).join(", ")}`,
        ["unsettled_claims"],
      );
    }
    if (!lease || (input.leaseId && lease.lease_id !== input.leaseId)) {
      return yield* blocked(`Run ${original.id} lost its dispatch lease before run-loop exit settlement`, ["run_lease_disagreement"]);
    }
    const actor = input.actor ?? "runner";
    const gameId = yield* requireGameId(original);
    const release = yield* releaseDispatchDetailedEffect(input.store, {
      actor,
      commandId: operationCommandId,
      correlationId: original.id,
      leaseId: lease.lease_id,
      gameId,
      spanId: actionSpanId,
    });
    const released = release.state;
    if (released.active_workflow?.kind === "run" && released.active_workflow.workflow_id === original.id) {
      return yield* blocked(`Run ${original.id} dispatch lease could not be released`, ["dispatch_release_blocked"]);
    }
    if (!release.releasedEventId) return yield* stateError(`Run ${original.id} dispatch release did not accept a release event`);
    const releaseEventId = release.releasedEventId;
    if (released.active_workflow?.kind === "sync") {
      const successor = release.successorActivation;
      if (
        !successor || successor.kind !== "sync" ||
        successor.workflowId !== released.active_workflow.workflow_id ||
        successor.leaseId !== released.active_workflow.lease_id
      ) {
        return yield* stateError(`Run ${original.id} sync handoff is missing its accepted request activation context`);
      }
      yield* fromSync(() => activateAcquiredSync({
        actor: successor.actor,
        causationId: successor.causationId,
        store: input.store,
        gameId,
        syncId: successor.workflowId,
        leaseId: successor.leaseId,
        commandId: successor.commandId,
        correlationId: successor.correlationId,
        spanId: successor.spanId,
      }));
    }
    if (lease.requested_handoff?.target_kind === "pr") {
      yield* Console.error(
        `[run-control] released run ${original.id} without activating dormant PR successor ${lease.requested_handoff.target_workflow_id}`,
      );
    }
    const run = yield* transitionRunEffect(input.store, original.id, {
      actor,
      causationId: releaseEventId,
      commandId: operationCommandId,
      correlationId: original.id,
      eventType: "run.paused",
      expectedRevision: original.revision,
      patch: { status: "paused" },
      payload: {},
      spanId: actionSpanId,
    });
    yield* reconcileHardStoppedHarnessStateEffect({
      cancelledClaimIds: [],
      commandId: operationCommandId,
      runId: run.id,
      store: input.store,
    });
    const settled: StoppedRunSettlementResult = { leaseId: null, run, settled: true };
    return settled;
  }));
});

/** Loud startup repair for the two status/lease crash-window shapes. */
export function reconcileRunLeaseState(input: RunActionInput): RunLeaseReconciliation | null {
  return runSync(reconcileRunLeaseStateEffect(input));
}

export const reconcileRunLeaseStateEffect = (input: RunActionInput) => Effect.gen(function* () {
  const operationCommandId = commandId(input, "run-lease-reconcile");
  const actionSpanId = input.spanId ?? newSpanId();
  return yield* immediateTransactionEffect(input.store.db, Effect.gen(function* () {
    const original = yield* requireRun(input.store, input.runId);
    const gameId = yield* requireGameId(original);
    const lease = yield* runLease(input.store, original);
    if ((original.status === "ready" || original.status === "paused") && lease) {
      const released = (yield* releaseDispatchDetailedEffect(input.store, {
        actor: "guardian",
        commandId: operationCommandId,
        correlationId: original.id,
        leaseId: lease.lease_id,
        gameId,
        spanId: actionSpanId,
      })).state;
      if (released.active_workflow?.kind === "run" && released.active_workflow.workflow_id === original.id) {
        return yield* stateError(`Startup reconciliation could not release unexpected lease ${lease.lease_id} from ${original.status} run ${original.id}`);
      }
      const repaired: RunLeaseReconciliation = {
        action: "released_unexpected_lease",
        message: `Startup reconciliation released dispatch lease ${lease.lease_id} held by ${original.status} run ${original.id}`,
        run: original,
      };
      return repaired;
    }
    if (original.status === "active" && !lease) {
      const run = yield* transitionRunEffect(input.store, original.id, {
        actor: "guardian",
        commandId: operationCommandId,
        correlationId: original.id,
        eventType: "run.paused",
        expectedRevision: original.revision,
        patch: {
          status: "paused",
          stopRequest: original.stopRequest,
        },
        payload: {},
        spanId: actionSpanId,
      });
      const paused: RunLeaseReconciliation = {
        action: "paused_lease_free_run",
        message: `Startup reconciliation paused ${original.status} run ${original.id} because it did not own dispatch authority`,
        run,
      };
      return paused;
    }
    return null;
  }));
});

function processLiveness(
  hasActiveProcess: ((stateDir: string) => { active: boolean }) | undefined,
  stateDir: string,
): ProcessLiveness {
  if (!hasActiveProcess) return "unknown";
  try {
    return hasActiveProcess(stateDir).active ? "live" : "not_live";
  } catch {
    return "unknown";
  }
}

export function runDispatchLeaseStaleness(input: {
  hasActiveProcess?: ((stateDir: string) => { active: boolean }) | undefined;
  lease: DispatchLease | null;
  now?: Date | number | string | undefined;
  stateDir: string;
}): RunDispatchLeaseStaleness {
  if (!input.lease) return "not_stale";
  const heartbeatAt = Date.parse(input.lease.heartbeat_at);
  const at = timeMs(input.now);
  if (!Number.isFinite(heartbeatAt) || !Number.isFinite(at) || at - heartbeatAt <= STALE_DISPATCH_LEASE_MS) {
    return "not_stale";
  }
  const liveness = processLiveness(input.hasActiveProcess, input.stateDir);
  if (liveness === "unknown") return "process_liveness_unknown";
  return liveness === "not_live" ? "stale" : "not_stale";
}

export function isStaleRunDispatchLease(input: {
  hasActiveProcess?: ((stateDir: string) => { active: boolean }) | undefined;
  lease: DispatchLease | null;
  now?: Date | number | string | undefined;
  stateDir: string;
}): boolean {
  return runDispatchLeaseStaleness(input) === "stale";
}

const prepareSettlingRunClaims = (
  input: SettlingRunControlInput,
  run: RunRecord,
  action: "run.recover" | "run.hard_stop",
  operationCommandId: string,
) => {
  const repoRoot = input.repoRoot ?? run.game?.repoRoot ?? input.globals.repoRoot;
  return prepareRunClaimRecoveryEffect({
    action,
    commandId: operationCommandId,
    correlationId: run.id,
    expectedRunRevision: run.revision,
    force: true,
    globals: input.globals,
    ...(input.processIntegrations === undefined ? {} : { processIntegrations: input.processIntegrations }),
    reason: input.reason,
    repoRoot,
    runId: run.id,
    store: input.store,
  });
};

const recoverHeldLease = (
  input: Pick<ConfirmedRunControlInput, "reason" | "store">,
  run: RunRecord,
  lease: DispatchLease | null,
  cancelledClaimIds: string[],
  operationCommandId: string,
  actionSpanId: string,
  actor: EventActor,
) => Effect.gen(function* () {
  if (!lease) return null;
  if (!run.gameId) return yield* stateError(`Run ${run.id} cannot recover its dispatch lease without a game id`);
  const recovered = yield* recoverDispatchEffect(input.store, {
    actor,
    cancelledSubjectIds: cancelledClaimIds,
    commandId: operationCommandId,
    correlationId: run.id,
    leaseId: lease.lease_id,
    gameId: run.gameId,
    recoveryReason: input.reason,
    spanId: actionSpanId,
  });
  return yield* dispatchReleaseEventId(input.store, recovered.state.caused_by_event_id);
});

/**
 * Reconciles durable boundaries, settles orphaned claims, breaks a stale run
 * lease when present, then records the recovery point as the final operation.
 */
export async function recoverRun(input: RecoverRunInput): Promise<RecoverRunResult> {
  return runPromise(recoverRunEffect(input));
}

export const recoverRunEffect = (input: RecoverRunInput) => Effect.gen(function* () {
  yield* requireConfirmation(input.confirmed, "run.recover");
  const operationCommandId = commandId(input, "run-recover");
  const actionSpanId = input.spanId ?? newSpanId();
  const original = yield* requireRun(input.store, input.runId);
  if (original.status === "completed" || original.status === "cancelled") {
    return yield* blocked(`Run ${original.id} is terminal (${original.status})`, ["run_terminal"]);
  }
  if (original.status !== "failed" && original.status !== "active" && original.status !== "paused") {
    return yield* blocked(`Run ${original.id} is ${original.status}; recovery requires failed, active, or paused`, [
      "run_status_not_recoverable",
    ]);
  }
  const gameId = yield* requireGameId(original);
  let lease = yield* runLease(input.store, original);
  const leaseStaleness = runDispatchLeaseStaleness({
    hasActiveProcess: input.hasActiveProcess,
    lease,
    now: input.now,
    stateDir: input.globals.stateDir,
  });
  if (original.status !== "failed") {
    const heldLease = (yield* getDispatchStateEffect(input.store, gameId))?.active_workflow ?? null;
    if (!heldLease) {
      const liveness = processLiveness(input.hasActiveProcess, input.globals.stateDir);
      if (liveness === "unknown") {
        return yield* blocked(`Run ${original.id} process liveness could not be determined`, ["process_liveness_unknown"]);
      }
      if (liveness === "live") {
        return yield* blocked(`Run ${original.id} has no dispatch lease but its scheduler process is still live`, ["dispatch_process_alive"]);
      }
      yield* Console.log("recover: no dispatch lease held and no live scheduler - proceeding");
    } else if (leaseStaleness === "process_liveness_unknown") {
      return yield* blocked(`Run ${original.id} process liveness could not be determined`, ["process_liveness_unknown"]);
    } else if (leaseStaleness !== "stale") {
      return yield* blocked(`Run ${original.id} is not failed and its dispatch lease is not stale`, ["run_not_failed", "dispatch_lease_not_stale"]);
    }
  }

  yield* initializeDispatchStateEffect(input.store, { gameId, traceId: `trace-game-${gameId}` });
  if (!lease) {
    const decision = yield* requestDispatchEffect(input.store, {
      actor: "operator",
      commandId: operationCommandId,
      correlationId: original.id,
      kind: "run",
      gameId,
      reason: `recover run: ${input.reason}`,
      spanId: actionSpanId,
      workflowId: original.id,
    });
    if (!decision.queued) lease = decision.state.active_workflow;
  }
  if (!lease) {
    return yield* blocked(`Run ${original.id} recovery dispatch authority is unavailable`, [
      "dispatch_authority_unavailable",
    ]);
  }
  yield* requireLeaseEffect(input.store, lease.lease_id, gameId);
  yield* fromSync(() => reconcilePendingIntegrations(input.store, { runId: original.id }));
  const preparedRun = yield* requireRun(input.store, original.id);
  const prepared = yield* prepareSettlingRunClaims(input, preparedRun, "run.recover", operationCommandId);
  const cancelledClaimIds = prepared.journal.cancelledClaimIds;
  const cancelledOperationIds = prepared.journal.cancelledOperationIds;
  const { run, dispatchLeaseRecovered } = yield* immediateTransactionEffect(input.store.db, Effect.gen(function* () {
    const current = yield* requireRun(input.store, original.id);
    if (current.revision !== prepared.journal.expectedRunRevision) {
      return yield* stateError(
        `Recovery journal ${prepared.journal.recoveryId} expects run revision ${prepared.journal.expectedRunRevision}, found ${current.revision}`,
      );
    }
    if (current.status !== "failed" && current.status !== "active" && current.status !== "paused") {
      return yield* blocked(`Run ${current.id} changed to ${current.status} during recovery`, ["run_status_changed"]);
    }
    const recovery = yield* settlePreparedRunClaimRecoveryEffect(
      {
        ...input,
        action: "run.recover",
        commandId: prepared.journal.commandId,
        correlationId: prepared.journal.correlationId,
        expectedRunRevision: prepared.journal.expectedRunRevision,
        force: true,
        repoRoot: input.repoRoot ?? current.game?.repoRoot ?? input.globals.repoRoot,
      },
      prepared,
    );
    const currentLease = yield* runLease(input.store, current);
    const releaseEventId = currentLease
      ? yield* recoverHeldLease(
          {
            store: input.store,
            reason: prepared.journal.recoveryReason,
          },
          current,
          currentLease,
          cancelledClaimIds,
          prepared.journal.commandId,
          actionSpanId,
          "operator",
        )
      : null;
    const transitioned = yield* transitionRunEffect(input.store, current.id, {
      actor: "operator",
      causationId: releaseEventId ?? prepared.journal.commandId,
      commandId: prepared.journal.commandId,
      correlationId: current.id,
      eventType: "run.recovered",
      expectedRevision: current.revision,
      patch: {
        blockers: mergeRunBlockers(current.blockers, recovery.blockers),
        status: "paused",
        stopRequest: null,
        terminalReason: null,
      },
      payload: {
        recovery_id: prepared.journal.recoveryId,
        recovery_reason: prepared.journal.recoveryReason,
        cancelled_claim_ids: cancelledClaimIds,
        cancelled_operation_ids: cancelledOperationIds,
        queued_work: recovery.workerOutputIntegration?.queued ?? [],
        resulting_status: "paused",
      },
      spanId: actionSpanId,
    });
    const transitionEventId = transitioned.causedByEventId;
    if (!transitionEventId) {
      return yield* stateError(`Recovered run ${transitioned.id} has no transition event id`);
    }
    yield* completeRunRecoveryJournalEffect(input.store, {
      recoveryId: prepared.journal.recoveryId,
      causedByEventId: transitionEventId,
    });
    const harness = yield* getHarnessStateEffect(input.store.db, gameId);
    const clearedBlockers = harness?.execution.blockers ?? [];
    const canClearHarnessBlockers = harness?.execution.status === "blocked"
      && clearedBlockers.length > 0
      && clearedBlockers.every((blocker) => blocker.recoverable && (blocker.source_kind === "epoch" || blocker.source_kind === "run"))
      && Object.values(harness.readiness).every((status) => status !== "blocked");
    if (harness && canClearHarnessBlockers) {
      yield* transitionHarnessStateEffect(input.store.db, {
        gameId,
        expectedRevision: harness.identity.revision,
        commandId: prepared.journal.commandId,
        patch: { execution: { workflow: "none", status: "paused", blockers: [] } },
        boundary: {
          eventId: `harness-recovered-${prepared.journal.recoveryId}`,
          kind: "recovered",
          outcome: "blockers_cleared",
          runId: transitioned.id,
          evidence: {
            cleared_blockers: clearedBlockers,
            recovery_id: prepared.journal.recoveryId,
          },
        },
      });
    }
    return { run: transitioned, dispatchLeaseRecovered: Boolean(currentLease) };
  }));
  const result: RecoverRunResult = {
    cancelledClaimIds,
    cancelledOperationIds,
    dispatchLeaseRecovered,
    recoveryReason: prepared.journal.recoveryReason,
    run,
  };
  return result;
});

/** Force-settles in-flight claims and returns an active run to paused. */
export async function hardStopRun(input: HardStopRunInput): Promise<HardStopRunResult> {
  return runPromise(hardStopRunEffect(input));
}

export const hardStopRunEffect = (input: HardStopRunInput) => Effect.gen(function* () {
  yield* requireConfirmation(input.confirmed, "run.hard_stop");
  const operationCommandId = commandId(input, "run-hard-stop");
  const actionSpanId = input.spanId ?? newSpanId();
  const original = yield* requireRun(input.store, input.runId);
  const originalLease = yield* runLease(input.store, original);
  if (original.status === "paused" && !originalLease && (yield* fromSync(() => activeClaimsForRun(input.store, original.id))).length === 0) {
    yield* immediateTransactionEffect(input.store.db, reconcileHardStoppedHarnessStateEffect({
      cancelledClaimIds: [],
      commandId: operationCommandId,
      runId: original.id,
      store: input.store,
    }));
    const unchanged: HardStopRunResult = { cancelledClaimIds: [], cancelledOperationIds: [], dispatchLeaseRecovered: false, run: original };
    return unchanged;
  }
  if (original.status !== "active" && original.status !== "paused") {
    return yield* blocked(`Run ${original.id} is ${original.status}; hard stop requires active or paused`, ["run_not_active_or_paused"]);
  }
  const prepared = yield* prepareSettlingRunClaims(input, original, "run.hard_stop", operationCommandId);
  const cancelledClaimIds = prepared.journal.cancelledClaimIds;
  const cancelledOperationIds = prepared.journal.cancelledOperationIds;
  const { run, dispatchLeaseRecovered } = yield* immediateTransactionEffect(input.store.db, Effect.gen(function* () {
    const current = yield* requireRun(input.store, original.id);
    if (current.revision !== prepared.journal.expectedRunRevision) {
      return yield* stateError(
        `Recovery journal ${prepared.journal.recoveryId} expects run revision ${prepared.journal.expectedRunRevision}, found ${current.revision}`,
      );
    }
    if (current.status !== "active" && current.status !== "paused") {
      return yield* blocked(`Run ${current.id} changed to ${current.status} during hard stop`, ["run_status_changed"]);
    }
    const recovery = yield* settlePreparedRunClaimRecoveryEffect(
      {
        ...input,
        action: "run.hard_stop",
        commandId: prepared.journal.commandId,
        correlationId: prepared.journal.correlationId,
        expectedRunRevision: prepared.journal.expectedRunRevision,
        force: true,
        repoRoot: input.repoRoot ?? current.game?.repoRoot ?? input.globals.repoRoot,
      },
      prepared,
    );
    const currentLease = yield* runLease(input.store, current);
    const releaseEventId = currentLease
      ? yield* recoverHeldLease(
          {
            store: input.store,
            reason: prepared.journal.recoveryReason,
          },
          current,
          currentLease,
          cancelledClaimIds,
          prepared.journal.commandId,
          actionSpanId,
          "operator",
        )
      : null;
    const transitioned =
      current.status === "paused"
        ? current
        : yield* transitionRunEffect(input.store, current.id, {
            actor: "operator",
            causationId: releaseEventId ?? prepared.journal.commandId,
            commandId: prepared.journal.commandId,
            correlationId: current.id,
            eventType: "run.paused",
            expectedRevision: current.revision,
            patch: {
              blockers: mergeRunBlockers(current.blockers, recovery.blockers),
              status: "paused",
              stopRequest: { mode: "hard_stop", reason: input.reason },
            },
            payload: {
              recovery_id: prepared.journal.recoveryId,
              recovery_reason: prepared.journal.recoveryReason,
              cancelled_claim_ids: cancelledClaimIds,
              cancelled_operation_ids: cancelledOperationIds,
              queued_work: recovery.workerOutputIntegration?.queued ?? [],
            },
            spanId: actionSpanId,
          });
    const causedByEventId =
      transitioned === current
        ? (yield* getDispatchStateEffect(input.store, yield* requireGameId(current)))?.caused_by_event_id ?? null
        : transitioned.causedByEventId;
    if (!causedByEventId) return yield* stateError(`Hard-stopped run ${transitioned.id} has no transition event id`);
    yield* completeRunRecoveryJournalEffect(input.store, {
      recoveryId: prepared.journal.recoveryId,
      causedByEventId,
    });
    yield* reconcileHardStoppedHarnessStateEffect({
      cancelledClaimIds,
      commandId: prepared.journal.commandId,
      runId: transitioned.id,
      store: input.store,
    });
    return { run: transitioned, dispatchLeaseRecovered: Boolean(currentLease) };
  }));
  const result: HardStopRunResult = { cancelledClaimIds, cancelledOperationIds, dispatchLeaseRecovered, run };
  return result;
});

/** Cancels a settled paused or failed run; cancellation is terminal. */
export function cancelRun(input: CancelRunInput): RunRecord {
  return runSync(cancelRunEffect(input));
}

export const cancelRunEffect = (input: CancelRunInput) => Effect.gen(function* () {
  yield* requireConfirmation(input.confirmed, "run.cancel");
  const operationCommandId = commandId(input, "run-cancel");
  const actionSpanId = input.spanId ?? newSpanId();
  const original = yield* requireRun(input.store, input.runId);
  if (original.status !== "paused" && original.status !== "failed") {
    return yield* blocked(`Run ${original.id} is ${original.status}; cancellation requires paused or failed`, ["run_not_paused_or_failed"]);
  }
  const unsettledClaims = yield* fromSync(() => activeClaimsForRun(input.store, original.id));
  if (unsettledClaims.length > 0) {
    return yield* blocked(
      `Run ${original.id} has ${unsettledClaims.length} unsettled claim(s): ${unsettledClaims.map((claim) => claim.claimId).join(", ")}`,
      ["unsettled_claims"],
    );
  }
  return yield* immediateTransactionEffect(input.store.db, Effect.gen(function* () {
    const current = yield* requireRun(input.store, original.id);
    const releaseEventId = yield* recoverHeldLease(
      input,
      current,
      yield* runLease(input.store, current),
      [],
      operationCommandId,
      actionSpanId,
      "operator",
    );
    return yield* transitionRunEffect(input.store, current.id, {
      actor: "operator",
      causationId: releaseEventId ?? operationCommandId,
      commandId: operationCommandId,
      correlationId: current.id,
      eventType: "run.cancelled",
      expectedRevision: current.revision,
      patch: { status: "cancelled", stopRequest: null, terminalReason: input.reason },
      payload: {
        cancellation_reason: input.reason,
      },
      spanId: actionSpanId,
    });
  }));
});
