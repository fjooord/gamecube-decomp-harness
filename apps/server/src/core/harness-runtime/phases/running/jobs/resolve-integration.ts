import { getDispatchStateEffect } from "@server/core/harness-state";
import { stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import {
  getWorkerOutputIntegration,
  type StateStore,
} from "@server/core/harness-runtime/run-state";
import { getRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { isBlockingWorkerOutputIntegrationStatus } from "@server/core/harness-runtime/run-state/worker-output-integration.js";
import { rejectWorkerOutputIntegrationRecordEffect } from "@server/core/harness-runtime/phases/running/integration/reject-output.js";
import { immediateTransactionEffect, openStateEffect } from "@server/core/orchestrator-state";
import { createManagedProcessController } from "@server/infrastructure/process-control/managed-process-controller.js";
import { fromSync, runPromise, runSync } from "@server/core/shared/run";
import { Console, Data, Effect, Schema } from "effect"

/** An operator integration resolution was refused: bad arguments, an unknown run or outcome, or a live lease. */
export class ResolveIntegrationError extends Data.TaggedError("ResolveIntegrationError")<{ readonly message: string }> {}

const resolveError = (message: string) => new ResolveIntegrationError({ message });

export const IntegrationResolutionChoice = Schema.Literal("reject")
export type IntegrationResolutionChoice = typeof IntegrationResolutionChoice.Type

export interface ResolveWorkerOutputIntegrationInput {
  choice: IntegrationResolutionChoice;
  hasActiveLeaseProcess: (stateDir: string, leaseId: string) => { active: boolean };
  outcomeId: string;
  reason: string;
  runId: string;
  stateDir: string;
  store: StateStore;
}

export const ResolveWorkerOutputIntegrationResult = Schema.Struct({
  schema_version: Schema.mutableKey(Schema.Literal("worker_output_integration_resolution_v1")),
  choice: Schema.mutableKey(IntegrationResolutionChoice),
  run_id: Schema.mutableKey(Schema.String),
  outcome_id: Schema.mutableKey(Schema.String),
  target_key: Schema.mutableKey(Schema.NullOr(Schema.String)),
  checkpoint_id: Schema.mutableKey(Schema.String),
  previous_status: Schema.mutableKey(Schema.String),
  status: Schema.mutableKey(Schema.Literal("rejected")),
  disposition: Schema.mutableKey(Schema.Literal("operator_rejected")),
  resolved_at: Schema.mutableKey(Schema.String),
  event_id: Schema.mutableKey(Schema.String),
  checkpoint_selected: Schema.mutableKey(Schema.Literal(false)),
  target_remains_open: Schema.mutableKey(Schema.Literal(true)),
  message: Schema.mutableKey(Schema.String)
})
export type ResolveWorkerOutputIntegrationResult = typeof ResolveWorkerOutputIntegrationResult.Type

const assertNoLiveRunLease = (input: ResolveWorkerOutputIntegrationInput, gameId: string) =>
  Effect.gen(function* () {
    const lease = (yield* getDispatchStateEffect(input.store, gameId))?.active_workflow ?? null;
    if (!lease || lease.kind !== "run" || lease.workflow_id !== input.runId) return;

    const active = yield* Effect.try({
      try: () => input.hasActiveLeaseProcess(input.stateDir, lease.lease_id).active,
      catch: () => resolveError(`Dispatch lease ${lease.lease_id} process liveness could not be determined; integration resolution refused`),
    });
    if (active) {
      return yield* resolveError(`Dispatch lease ${lease.lease_id} still has a live scheduler process; integration resolution refused`);
    }
  });

export function resolveWorkerOutputIntegration(input: ResolveWorkerOutputIntegrationInput): ResolveWorkerOutputIntegrationResult {
  return runSync(resolveWorkerOutputIntegrationEffect(input));
}

export const resolveWorkerOutputIntegrationEffect = (input: ResolveWorkerOutputIntegrationInput) =>
  Effect.gen(function* () {
    if (input.choice !== "reject") return yield* resolveError(`Unsupported integration resolution choice: ${input.choice}`);
    const reason = input.reason.trim();
    if (!reason) return yield* resolveError("Integration resolution requires a non-empty reason");

    return yield* immediateTransactionEffect(input.store.db, Effect.gen(function* () {
      const run = yield* getRunEffect(input.store, input.runId);
      if (!run) return yield* resolveError(`Run not found: ${input.runId}`);
      if (!run.gameId) return yield* resolveError(`Run ${input.runId} has no game id`);
      yield* assertNoLiveRunLease(input, run.gameId);

      const outcome = yield* fromSync(() => getWorkerOutputIntegration(input.store, input.outcomeId));
      if (!outcome || outcome.runId !== input.runId) {
        return yield* resolveError(`Worker output integration not found for run ${input.runId}: ${input.outcomeId}`);
      }
      if (!isBlockingWorkerOutputIntegrationStatus(outcome.status)) {
        return yield* resolveError(`Worker output integration ${outcome.id} is ${outcome.status}; only blocking outcomes can be rejected`);
      }
      const checkpointId = outcome.workerCheckpointId;
      if (!checkpointId) {
        return yield* resolveError(`Worker output integration ${outcome.id} has no checkpoint`);
      }

      const { updated, resolvedAt, eventId } = yield* rejectWorkerOutputIntegrationRecordEffect(input.store, {
        outcome,
        disposition: "operator_rejected",
        actor: "operator",
        reason,
        metadata: {
          rejected_by: "operator",
          reason,
          previous_status: outcome.status,
        },
      });

      const result: ResolveWorkerOutputIntegrationResult = {
        schema_version: "worker_output_integration_resolution_v1",
        choice: input.choice,
        run_id: input.runId,
        outcome_id: outcome.id,
        target_key: outcome.targetKey,
        checkpoint_id: checkpointId,
        previous_status: outcome.status,
        status: "rejected",
        disposition: "operator_rejected",
        resolved_at: updated.resolvedAt ?? resolvedAt,
        event_id: eventId,
        checkpoint_selected: false,
        target_remains_open: true,
        message: "The target remains open and can be re-admitted by the next epoch board admission.",
      };
      return result;
    }));
  });

export async function resolveIntegration(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(resolveIntegrationEffect(globals, args));
}

export const resolveIntegrationEffect = (globals: GlobalArgs, args: Map<string, string | true>) =>
  Effect.gen(function* () {
    const runId = stringArg(args, "--run-id", "").trim();
    const outcomeId = stringArg(args, "--outcome-id", "").trim();
    const choice = stringArg(args, "--choice", "").trim();
    const reason = stringArg(args, "--reason", "").trim();
    if (!runId) return yield* resolveError("resolve-integration requires --run-id <id>");
    if (!outcomeId) return yield* resolveError("resolve-integration requires --outcome-id <id>");
    if (choice !== "reject") return yield* resolveError("resolve-integration currently requires --choice reject");
    if (!reason) return yield* resolveError("resolve-integration requires --reason <text>");

    const processController = yield* fromSync(() => createManagedProcessController({
      packageRoot: globals.repoRoot,
      gameToSummary: () => ({}),
    }));
    yield* Effect.acquireUseRelease(
      openStateEffect(globals.stateDir),
      (store) =>
        Effect.gen(function* () {
          const result = yield* resolveWorkerOutputIntegrationEffect({
            choice,
            hasActiveLeaseProcess: (stateDir, leaseId) => processController.hasActiveLeaseProcess(stateDir, leaseId),
            outcomeId,
            reason,
            runId,
            stateDir: globals.stateDir,
            store,
          });
          yield* Console.log(JSON.stringify(result, null, 2));
        }),
      (store) => Effect.sync(() => store.db.close()),
    );
  });
