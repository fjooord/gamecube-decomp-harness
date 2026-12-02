import { remoteBuildsEnabledEffect } from "@server/core/validation/build/execution.js";
import { basename, dirname } from "node:path";

import { closeDefaultMeleeKernelRuntime, resetDefaultMeleeKernelRuntimeForTests } from "@server/infrastructure/kernel/bridge/runtime";
import { closeNodeKernel } from "@server/infrastructure/kernel/nodes/node-kernel";
import { loadLocalEnv } from "@server/infrastructure/env";
import { loadCodecaineEnv } from "@server/infrastructure/env/codecaine-env";
import { configureGlobalCompileJobserver } from "@server/infrastructure/shell/global-compile-jobserver";
import { parse } from "@server/core/game-registry/runtime-options.js";
import { kg2BackfillEffect } from "@server/core/knowledge-v2/backfill/cli.js";
import { kg2IngestEffect } from "@server/core/knowledge-v2/ingest/cli.js";
import { kg2IndexEffect } from "@server/core/knowledge-v2/index/job.js";
import { kg2PrioritizeEffect } from "@server/core/knowledge-v2/migration/prioritize.js";
import { kg2RenarrateEffect } from "@server/core/knowledge-v2/renarrate/cli.js";
import { kg2LibrarianEffect } from "@server/core/knowledge-v2/librarian/cli.js";
import { kg2DriftReanchorEffect, kg2DriftScanEffect } from "@server/core/knowledge-v2/drift/cli.js";
import { checkpointRun } from "@server/core/harness-runtime/phases/pr/jobs/checkpoint-run.js";
import { savePoint } from "@server/core/harness-runtime/phases/pr/jobs/save-point.js";
import {
  kgFileCard,
  kgImportAgentState,
  kgMaintain,
  kgRebuildGraph,
  kgSearch,
  kgSmoke,
  kgSources,
  kgStatus,
} from "@server/core/knowledge/jobs/kg.js";
import { recoverClaimsEffect } from "@server/core/harness-runtime/phases/running/jobs/recover-claims.js";
import { resolveIntegrationEffect } from "@server/core/harness-runtime/phases/running/jobs/resolve-integration.js";
import { requeueTargetsEffect } from "@server/core/harness-runtime/phases/running/jobs/requeue-targets.js";
import { tickEffect } from "@server/core/harness-runtime/phases/running/scheduler/tick.js";
import { runLoopEffect } from "@server/core/harness-runtime/phases/running/scheduler/run-loop.js";
import { initRunEffect } from "@server/core/harness-runtime/phases/running/service/init-run.js";
import { prepareEpochEffect } from "@server/core/harness-runtime/phases/running/service/prepare-epoch.js";
import { setBoundarySyncHoldEffect } from "@server/core/harness-runtime/phases/running/service/set-boundary-sync-hold.js";
import { setDesiredWorkersEffect } from "@server/core/harness-runtime/phases/running/service/set-desired-workers.js";
import { statusEffect } from "@server/core/harness-runtime/phases/running/service/status.js";
import { workerTaskEffect } from "@server/core/harness-runtime/phases/running/workers/worker-cycle.js";
import { regressionCheckEffect } from "@server/core/validation/jobs/regression-check.js";
import { stackClassifyEffect } from "@server/core/validation/jobs/stack-classify.js";
import { steeringGateJobEffect } from "@server/core/validation/jobs/steering-gate.js";
import { steeringExplainJobEffect } from "@server/core/validation/jobs/steering-explain.js";
import { steeringUnverifiedSweepJobEffect } from "@server/core/validation/jobs/steering-unverified-sweep.js";
import { prScopeCheckJobEffect } from "@server/core/validation/jobs/pr-scope-check.js";
import { reportRunEffect } from "@server/core/validation/jobs/report-run.js";
import { validateSandboxEffect } from "./validate-sandbox.js";
import { boundarySyncEffect } from "@server/application/jobs/boundary-sync.js";
import { advisoryShadowReportEffect } from "@server/application/jobs/advisory-shadow-report.js";
import { advisoryCalibrationEffect } from "@server/application/jobs/advisory-calibration/index.js";
import { STEERING_BEHAVIOUR_REVIEW_JOB, steeringBehaviourReviewEffect } from "@server/application/jobs/steering-behaviour-review/index.js";
import { checkpointKnowledgeEffect } from "@server/core/knowledge-v2/checkpoint-feed/cli.js";
import { STATE_MIGRATION_MODE_ENV } from "@server/core/orchestrator-state/storage/store.js";
import { applyProcessEnvPatch } from "@server/infrastructure/agent-runtime/runtime/process-env";
import { fromPromise, fromSync, runPromise, type Rejected } from "@server/core/shared/run";
import { Data, Effect, Exit } from "effect";

/** The job name is not a server job. */
export class UnknownServerJobError extends Data.TaggedError("UnknownServerJobError")<{ readonly message: string }> {}

function jobOwnsStorageMigrations(command: string): boolean {
  return command === "tick" || command === "run-loop";
}

/** `try { body } finally { finalizer }`, where a failed finalizer fails the whole, as a throwing finally block did. */
const tryFinally = <A, E, E2>(body: Effect.Effect<A, E>, finalizer: Effect.Effect<unknown, E2>): Effect.Effect<A, E | E2> =>
  Effect.exit(body).pipe(
    Effect.flatMap((exit) => finalizer.pipe(Effect.andThen(Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause)))),
  );

// The node kernel writes through the melee kernel runtime's DB: flush it first.
const closeKernels = tryFinally(
  fromPromise(() => closeNodeKernel()),
  fromPromise(() => closeDefaultMeleeKernelRuntime()).pipe(Effect.andThen(Effect.sync(() => resetDefaultMeleeKernelRuntimeForTests()))),
);

export function main(argv = process.argv.slice(2)): Promise<void> {
  return runPromise(mainEffect(argv));
}

export const mainEffect = (argv: string[]) => Effect.gen(function* () {
  yield* fromSync(() => {
    loadLocalEnv();
    loadCodecaineEnv();
  });
  const offlineJob = argv[0];
  if (offlineJob === "advisory-calibration" || offlineJob === STEERING_BEHAVIOUR_REVIEW_JOB) {
    // Own grammars, no game or run state: advisory-calibration reads history only via
    // --source-root; steering-behaviour-review is offline and shadow-only (writes only --out).
    const offline = offlineJob === STEERING_BEHAVIOUR_REVIEW_JOB
      ? Effect.asVoid(steeringBehaviourReviewEffect(argv.slice(1)))
      : Effect.asVoid(advisoryCalibrationEffect(argv.slice(1)));
    yield* tryFinally<void, Effect.Error<typeof offline>, Rejected>(offline, closeKernels);
    return;
  }
  // checkpoint-knowledge takes a positional subcommand (e.g. `backfill`); lift it to a flag for parse().
  const lifted =
    argv[0] === "checkpoint-knowledge" && argv[1] !== undefined && !argv[1].startsWith("--")
      ? ["checkpoint-knowledge", "--subcommand", argv[1], ...argv.slice(2)]
      : argv;
  const { command, globals, args } = yield* fromSync(() => parse(lifted));
  if (globals.game) {
    const localEnvPath = globals.game.localEnvPath;
    yield* fromSync(() => loadLocalEnv({
      root: dirname(localEnvPath),
      filenames: [basename(localEnvPath)],
    }));
  }
  if (!(yield* remoteBuildsEnabledEffect)) yield* fromPromise(() => configureGlobalCompileJobserver());

  const restoreMigrationMode = applyProcessEnvPatch({
    [STATE_MIGRATION_MODE_ENV]: jobOwnsStorageMigrations(command) ? undefined : "verify",
  });

  const job = Effect.gen(function* () {
    if (command === "validate-sandbox") return yield* validateSandboxEffect(globals, args);
    if (command === "boundary-sync") return yield* boundarySyncEffect(globals, args);
    if (command === "advisory-shadow-report") return yield* advisoryShadowReportEffect(globals, args);
    if (command === "checkpoint-knowledge") return yield* checkpointKnowledgeEffect(globals, args, argv);
    if (command === "init-run") return yield* initRunEffect(globals, args);
    if (command === "prepare-epoch") return yield* prepareEpochEffect(globals, args);
    if (command === "set-desired-workers") return yield* setDesiredWorkersEffect(globals, args);
    if (command === "set-boundary-sync-hold") return yield* setBoundarySyncHoldEffect(globals, args);
    if (command === "tick") return yield* tickEffect(globals, args);
    if (command === "worker-task") return yield* workerTaskEffect(globals, args);
    if (command === "run-loop") return yield* runLoopEffect(globals, args);
    // checkpoint-run and save-point are the PR phase's jobs, called through their facades until the lead wires them.
    if (command === "checkpoint-run") return yield* fromPromise(() => checkpointRun(globals, args));
    if (command === "recover-claims") return yield* recoverClaimsEffect(globals, args);
    if (command === "resolve-integration") return yield* resolveIntegrationEffect(globals, args);
    if (command === "requeue-targets") return yield* requeueTargetsEffect(globals, args, argv);
    if (command === "report-run") return yield* reportRunEffect(globals, args);
    if (command === "save-point") return yield* fromPromise(() => savePoint(globals, args));
    if (command === "regression-check") return yield* regressionCheckEffect(globals, args);
    if (command === "stack-classify") return yield* stackClassifyEffect(globals, args);
    if (command === "steering-gate") return yield* steeringGateJobEffect(globals, args);
    if (command === "steering-explain") return yield* steeringExplainJobEffect(globals, args);
    if (command === "steering-unverified-sweep") return yield* steeringUnverifiedSweepJobEffect(globals, args);
    if (command === "pr-scope-check") return yield* prScopeCheckJobEffect(globals, args);
    // The kg jobs have no Effect forms yet.
    if (command === "kg-sources") return yield* fromPromise(() => kgSources());
    if (command === "kg-status") return yield* fromPromise(() => kgStatus(globals, args));
    if (command === "kg-import-agent-state") return yield* fromPromise(() => kgImportAgentState(args));
    if (command === "kg-maintain") return yield* fromPromise(() => kgMaintain(globals, args));
    if (command === "kg-rebuild-graph") return yield* fromPromise(() => kgRebuildGraph(globals, args));
    if (command === "kg-search") return yield* fromPromise(() => kgSearch(globals, args));
    if (command === "kg-smoke") return yield* fromPromise(() => kgSmoke(globals, args));
    if (command === "kg-file-card") return yield* fromPromise(() => kgFileCard(globals, args));
    if (command === "kg2-ingest") return yield* kg2IngestEffect(globals, args);
    if (command === "kg2-index") return yield* kg2IndexEffect(globals, args);
    if (command === "kg2-prioritize") return yield* kg2PrioritizeEffect(globals, args);
    if (command === "kg2-backfill") return yield* kg2BackfillEffect(globals, args);
    if (command === "kg2-renarrate") return yield* kg2RenarrateEffect(globals, args);
    if (command === "kg2-librarian") return yield* kg2LibrarianEffect(globals, args);
    if (command === "kg2-drift-scan") return yield* kg2DriftScanEffect(globals, args);
    if (command === "kg2-drift-reanchor") return yield* kg2DriftReanchorEffect(globals, args);
    if (command === "status") return yield* statusEffect(globals);
    return yield* new UnknownServerJobError({ message: `Unknown server job: ${command}` });
  });

  yield* tryFinally(
    job,
    Effect.sync(() => restoreMigrationMode()).pipe(Effect.andThen(closeKernels)),
  );

  if (command === "worker-task") {
    // The result JSON is written synchronously before workerTask returns. Exit now so remote-SDK
    // handles cannot delay the child exit that tells the host consumer to settle the job.
    return yield* Effect.sync(() => process.exit(0));
  }
});

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
