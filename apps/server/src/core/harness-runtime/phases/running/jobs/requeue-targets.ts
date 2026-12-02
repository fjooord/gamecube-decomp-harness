import { getDispatchStateEffect } from "@server/core/harness-state";
import { stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { type StateStore } from "@server/core/harness-runtime/run-state";
import { getRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { requeueEpochTargetEffect } from "@server/core/harness-runtime/run-state/epochs.js";
import { openStateEffect } from "@server/core/orchestrator-state";
import { fromSync, runPromise, runSync } from "@server/core/shared/run";
import { providerOutageReason } from "@server/core/harness-runtime/run-state/infrastructure-failure.js";
import { createManagedProcessController } from "@server/infrastructure/process-control/managed-process-controller.js";
import { Console, Data, Effect, Schema } from "effect"

/** A target requeue was refused: bad arguments, an unknown run or epoch, a live lease or no matching target. */
export class RequeueTargetsError extends Data.TaggedError("RequeueTargetsError")<{ readonly message: string }> {}

const requeueError = (message: string) => new RequeueTargetsError({ message });

export interface RequeueTargetsInput {
  cappedByProviderOutage: boolean;
  epochId: string;
  hasActiveLeaseProcess: (stateDir: string, leaseId: string) => { active: boolean };
  reason: string;
  runId: string;
  stateDir: string;
  store: StateStore;
  targetKeys: string[];
}

export const RequeueTargetsResult = Schema.Struct({
  schema_version: Schema.mutableKey(Schema.Literal("requeue_targets_v1")),
  epoch_id: Schema.mutableKey(Schema.String),
  epoch_status: Schema.mutableKey(Schema.String),
  reason: Schema.mutableKey(Schema.String),
  requeued: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ epoch_target_id: Schema.mutableKey(Schema.String), target_key: Schema.mutableKey(Schema.String), job_id: Schema.mutableKey(Schema.String), infra_failure_count_before: Schema.mutableKey(Schema.Number), infra_failure_count_after: Schema.mutableKey(Schema.Number) })))),
  run_id: Schema.mutableKey(Schema.String),
  selected_target_count: Schema.mutableKey(Schema.Number),
  status: Schema.mutableKey(Schema.Literals(["deferred", "requeued"])),
  target_keys: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  message: Schema.mutableKey(Schema.String)
})
export type RequeueTargetsResult = typeof RequeueTargetsResult.Type

const assertNoLiveRunLease = (input: RequeueTargetsInput, gameId: string) =>
  Effect.gen(function* () {
    const lease = (yield* getDispatchStateEffect(input.store, gameId))?.active_workflow ?? null;
    if (!lease || lease.kind !== "run" || lease.workflow_id !== input.runId) return;

    const active = yield* Effect.try({
      try: () => input.hasActiveLeaseProcess(input.stateDir, lease.lease_id).active,
      catch: () => requeueError(`Dispatch lease ${lease.lease_id} process liveness could not be determined; target requeue refused`),
    });
    if (active) return yield* requeueError(`Dispatch lease ${lease.lease_id} still has a live scheduler process; target requeue refused`);
  });

function parseSummary(value: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(value ?? "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function cappedProviderOutage(store: StateStore, params: { epochTargetId: string; epochId: string; runId: string }): boolean {
  const rows = store.db
    .query(`SELECT summary_json, error_summary FROM worker_state
      WHERE run_id = ? AND epoch_id = ? AND epoch_target_id = ?`)
    .all(params.runId, params.epochId, params.epochTargetId) as Array<Record<string, unknown>>;
  return rows.some((row) => {
    const summary = parseSummary(row.summary_json);
    const infrastructureFailure = summary.infrastructure_failure;
    const capped = infrastructureFailure
      && typeof infrastructureFailure === "object"
      && !Array.isArray(infrastructureFailure)
      && (infrastructureFailure as Record<string, unknown>).capped === true;
    if (!capped) return false;
    const evidence = `${JSON.stringify(summary)}\n${String(row.error_summary ?? "")}`;
    return providerOutageReason(evidence) !== null;
  });
}

export function requeueTargetsForRun(input: RequeueTargetsInput): RequeueTargetsResult {
  return runSync(requeueTargetsForRunEffect(input));
}

export const requeueTargetsForRunEffect = (input: RequeueTargetsInput) =>
  Effect.gen(function* () {
  const reason = input.reason.trim();
  if (!reason) return yield* requeueError("Target requeue requires a non-empty reason");
  const targetKeys = [...new Set(input.targetKeys.map((key) => key.trim()).filter(Boolean))];
  const run = yield* getRunEffect(input.store, input.runId);
  if (!run) return yield* requeueError(`Run not found: ${input.runId}`);
  if (!run.gameId) return yield* requeueError(`Run ${input.runId} has no game id`);
  yield* assertNoLiveRunLease(input, run.gameId);

  const epoch = yield* fromSync(() => input.store.db.query("SELECT id, run_id, status FROM epochs WHERE id = ?").get(input.epochId) as Record<string, unknown> | undefined);
  if (!epoch || String(epoch.run_id) !== input.runId) {
    return yield* requeueError(`Epoch not found for run ${input.runId}: ${input.epochId}`);
  }
  const epochStatus = String(epoch.status);
  const finished = yield* fromSync(() => input.store.db.query(`SELECT id, target_key FROM epoch_targets
    WHERE epoch_id = ? AND run_id = ? AND status = 'finished'
    ORDER BY admission_index ASC`).all(input.epochId, input.runId) as Array<Record<string, unknown>>);
  const selected = yield* fromSync(() => finished.filter((target) =>
    (targetKeys.length === 0 || targetKeys.includes(String(target.target_key)))
    && (!input.cappedByProviderOutage || cappedProviderOutage(input.store, {
      epochTargetId: String(target.id), epochId: input.epochId, runId: input.runId,
    }))
  ));
  if (targetKeys.length > 0) {
    const selectedKeys = new Set(selected.map((target) => String(target.target_key)));
    const missing = targetKeys.filter((key) => !selectedKeys.has(key));
    if (missing.length > 0) {
      const capFilter = input.cappedByProviderOutage ? " finished targets capped by provider outage" : " finished targets";
      return yield* requeueError(`No matching${capFilter} for target key(s): ${missing.join(", ")}`);
    }
  }
  if (selected.length === 0) {
    const filter = targetKeys.length > 0 ? ` for target key(s): ${targetKeys.join(", ")}` : "";
    const capFilter = input.cappedByProviderOutage ? " capped by provider outage" : "";
    return yield* requeueError(`No finished${capFilter} epoch targets matched${filter}`);
  }

  if (epochStatus !== "active") {
    const keys = selected.map((target) => String(target.target_key));
    const deferred: RequeueTargetsResult = {
      schema_version: "requeue_targets_v1",
      run_id: input.runId,
      epoch_id: input.epochId,
      epoch_status: epochStatus,
      reason,
      target_keys: keys,
      selected_target_count: keys.length,
      requeued: [],
      status: "deferred",
      message: `Epoch ${input.epochId} is ${epochStatus}; ${keys.length} target(s) will re-admit at the next board admission.`,
    };
    return deferred;
  }

  const requeuedTargets = yield* Effect.forEach(selected, (target) => requeueEpochTargetEffect(input.store, {
    epochTargetId: String(target.id),
    actor: "operator",
  }));
  const requeued = requeuedTargets.map((target) => ({
    epoch_target_id: target.epochTargetId,
    target_key: target.targetKey,
    job_id: target.jobId,
    infra_failure_count_before: target.infraFailureCountBefore,
    infra_failure_count_after: target.infraFailureCountAfter,
  }));
  const result: RequeueTargetsResult = {
    schema_version: "requeue_targets_v1",
    run_id: input.runId,
    epoch_id: input.epochId,
    epoch_status: epochStatus,
    reason,
    target_keys: requeued.map((target) => target.target_key),
    selected_target_count: requeued.length,
    requeued,
    status: "requeued",
    message: `Requeued ${requeued.length} finished epoch target(s) for another worker attempt.`,
  };
  return result;
  });

export function targetKeysFromArgv(argv: string[]): string[] {
  return runSync(targetKeysFromArgvEffect(argv));
}

export const targetKeysFromArgvEffect = (argv: string[]): Effect.Effect<string[], RequeueTargetsError> =>
  Effect.gen(function* () {
    const targetKeys: string[] = [];
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index] ?? "";
      if (arg === "--target-key") {
        const value = argv[index + 1];
        if (!value || value.startsWith("--")) return yield* requeueError("Missing value for --target-key");
        targetKeys.push(value);
        index += 1;
      } else if (arg.startsWith("--target-key=")) {
        const value = arg.slice("--target-key=".length);
        if (!value) return yield* requeueError("Missing value for --target-key");
        targetKeys.push(value);
      }
    }
    return targetKeys;
  });

export async function requeueTargets(
  globals: GlobalArgs,
  args: Map<string, string | true>,
  argv: string[] = process.argv.slice(2),
): Promise<void> {
  return runPromise(requeueTargetsEffect(globals, args, argv));
}

export const requeueTargetsEffect = (globals: GlobalArgs, args: Map<string, string | true>, argv: string[]) =>
  Effect.gen(function* () {
    const runId = stringArg(args, "--run-id", "").trim();
    const epochId = stringArg(args, "--epoch-id", "").trim();
    const reason = stringArg(args, "--reason", "").trim();
    if (!runId) return yield* requeueError("requeue-targets requires --run-id <id>");
    if (!epochId) return yield* requeueError("requeue-targets requires --epoch-id <id>");
    if (!reason) return yield* requeueError("requeue-targets requires --reason <text>");

    const processController = yield* fromSync(() => createManagedProcessController({
      packageRoot: globals.repoRoot,
      gameToSummary: () => ({}),
    }));
    yield* Effect.acquireUseRelease(
      openStateEffect(globals.stateDir),
      (store) =>
        Effect.gen(function* () {
          const result = yield* requeueTargetsForRunEffect({
            cappedByProviderOutage: args.get("--capped-by-provider-outage") === true,
            epochId,
            hasActiveLeaseProcess: (stateDir, leaseId) => processController.hasActiveLeaseProcess(stateDir, leaseId),
            reason,
            runId,
            stateDir: globals.stateDir,
            store,
            targetKeys: yield* targetKeysFromArgvEffect(argv),
          });
          yield* Console.log(JSON.stringify(result, null, 2));
        }),
      (store) => Effect.sync(() => store.db.close()),
    );
  });
