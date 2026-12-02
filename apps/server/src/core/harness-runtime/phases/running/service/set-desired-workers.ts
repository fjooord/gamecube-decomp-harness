import { randomUUID } from "node:crypto";
import { getHarnessStateEffect } from "@server/core/harness-state/state.js";
import { isDesiredWorkerCount, MAX_DESIRED_WORKERS } from "@server/core/harness-runtime/run-state";
import { setRunDesiredWorkersLiveEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { openStateEffect } from "@server/core/orchestrator-state";
import { stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { runPromise } from "@server/core/shared/run";
import { Console, Data, Effect } from "effect";

/** The set-desired-workers command line is invalid or names no run. */
export class SetDesiredWorkersError extends Data.TaggedError("SetDesiredWorkersError")<{ readonly message: string }> {}

/**
 * `set-desired-workers --game <id> [--run <id>] --workers <n>`: the live worker-count
 * control as its own process. The run defaults to the game's current Run; a live
 * run-loop applies the new count on its next iteration.
 */
export async function setDesiredWorkers(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(setDesiredWorkersEffect(globals, args));
}

export const setDesiredWorkersEffect = (globals: GlobalArgs, args: Map<string, string | true>) => Effect.gen(function* () {
  const workers = Number(stringArg(args, "--workers", ""));
  if (!isDesiredWorkerCount(workers)) {
    return yield* new SetDesiredWorkersError({ message: `--workers must be an integer from 1 to ${MAX_DESIRED_WORKERS}` });
  }
  yield* Effect.acquireUseRelease(openStateEffect(globals.stateDir), (store) => Effect.gen(function* () {
    const currentRunId = globals.gameId ? (yield* getHarnessStateEffect(store.db, globals.gameId))?.history.run_id : undefined;
    const runId = stringArg(args, "--run", stringArg(args, "--run-id", currentRunId ?? ""));
    if (!runId) return yield* new SetDesiredWorkersError({ message: "set-desired-workers needs --game <id> with a current Run, or --run <id>" });
    const { previousDesiredWorkers, run } = yield* setRunDesiredWorkersLiveEffect(store, runId, workers, {
      commandId: `command-cli-desired-workers-${randomUUID()}`,
    });
    yield* Console.log(JSON.stringify({ runId, status: run.status, previousDesiredWorkers, desiredWorkers: run.desiredWorkers }, null, 2));
  }), (store) => Effect.sync(() => store.db.close()));
});
