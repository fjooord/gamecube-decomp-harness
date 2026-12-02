import { Console, Data, Effect } from "effect";
import { resolveGameEffect } from "../../apps/server/src/core/game-registry/resolver.ts";
import { openStateEffect } from "../../apps/server/src/core/orchestrator-state/index.ts";
import { getHarnessStateEffect } from "../../apps/server/src/core/harness-state/state.ts";
import { activeSchedulerEpoch, closeSchedulerEpochEffect, schedulerEpochProgressEffect } from "../../apps/server/src/core/harness-runtime/run-state/epochs.ts";
import { fromSync, runPromise } from "../../apps/server/src/core/shared/run.ts";

// Close an active epoch whose targets were admitted against a head the harness has since left
// (an upstream sync adopted a new head). Resume reuses an active epoch as is, so it would dispatch
// the old selection. closeSchedulerEpoch cancels the epoch's queued, unclaimed worker jobs in the
// same transaction; the next admission starts a fresh epoch at the accepted head.
//
//   bun runbooks/source-fidelity/close-stale-epoch.ts --game sms --run <run id> --epoch <epoch id> [--dry-run]

/** The runbook refused: a missing argument, or a harness or epoch it must not close. */
class RunbookError extends Data.TaggedError("RunbookError")<{ readonly message: string }> {}

const argOf = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined; };
const gameId = argOf("--game") ?? "sms";
const runIdArg = argOf("--run");
const epochIdArg = argOf("--epoch");
const dryRun = process.argv.includes("--dry-run");

const main = Effect.gen(function* () {
  const runId = runIdArg;
  const epochId = epochIdArg;
  if (!runId || !epochId) return yield* new RunbookError({ message: "--run and --epoch are required" });
  const game = yield* resolveGameEffect({ gameId });
  const store = yield* openStateEffect(game.stateDir);
  yield* Effect.gen(function* () {
    const state = yield* getHarnessStateEffect(store.db, gameId);
    if (!state) return yield* new RunbookError({ message: `no harness state for ${gameId}` });
    if (state.execution.desired !== "paused" || state.execution.workflow !== "none") return yield* new RunbookError({ message: "harness must be paused with no workflow; aborting" });
    if ((yield* fromSync(() => activeSchedulerEpoch(store, runId)))?.id !== epochId) return yield* new RunbookError({ message: `epoch ${epochId} is not the active epoch of run ${runId}; aborting` });
    const progress = yield* schedulerEpochProgressEffect(store, epochId);
    yield* Console.log("progress:", progress);
    if (progress.claimed !== 0) return yield* new RunbookError({ message: `epoch has ${progress.claimed} claimed targets; settle them first` });
    if (dryRun) return yield* Console.log("dry run: no change");
    const result = yield* closeSchedulerEpochEffect(store, epochId, {
      status: "paused",
      boundaryStatus: "manual_discarded_stale_head",
      routingSummary: { trigger: "operator", reason: `admitted before the accepted head moved to ${state.source.head?.slice(0, 8)}`, admitted: progress.admitted },
    });
    yield* Console.log("closed:", result);
    yield* Console.log("active epoch now:", (yield* fromSync(() => activeSchedulerEpoch(store, runId)))?.id ?? null);
  }).pipe(Effect.ensuring(Effect.sync(() => store.db.close())));
});

runPromise(main).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
