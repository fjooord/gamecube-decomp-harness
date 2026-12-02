import { assertSandboxAdmissionEffect } from "@server/core/harness-state/sandbox-admission.js";
import { getHarnessStateEffect } from "@server/core/harness-state/state.js";
import { getRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { openStateEffect } from "@server/core/orchestrator-state";
import { stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { runPromise } from "@server/core/shared/run";
import { Console, Data, Effect } from "effect";
import { ensureSchedulerEpochFromBoardEffect, readinessForAdmissionEffect, schedulerEpochConfigFromArgs } from "../scheduler/tick.js";

/** Epoch preparation was refused: no game, no initialized Run record, or a checkout that is not accepted and idle. */
export class PrepareEpochError extends Data.TaggedError("PrepareEpochError")<{ readonly message: string }> {}

/** Seed the accepted report's queue while leaving execution paused. Never dispatch workers. */
export async function prepareEpoch(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(prepareEpochEffect(globals, args));
}

export const prepareEpochEffect = (globals: GlobalArgs, args: Map<string, string | true>) => Effect.gen(function* () {
  const game = globals.game;
  if (!game) return yield* new PrepareEpochError({ message: "prepare-epoch requires --game <id>" });
  yield* Effect.acquireUseRelease(openStateEffect(globals.stateDir), (store) => Effect.gen(function* () {
    const harness = yield* getHarnessStateEffect(store.db, game.gameId);
    const runId = stringArg(args, "--run-id", harness?.history.run_id ?? "");
    const run = runId ? yield* getRunEffect(store, runId) : null;
    if (!harness || !run || run.gameId !== game.gameId || harness.history.run_id !== runId) {
      return yield* new PrepareEpochError({ message: "Initialize this game's Run record before preparing its epoch" });
    }
    if (!["ready", "paused"].includes(run.status) || run.headRevision !== harness.source.head || globals.repoRoot !== harness.source.worktree) {
      return yield* new PrepareEpochError({ message: "Epoch preparation requires the accepted checkout and an idle Run record" });
    }
    yield* assertSandboxAdmissionEffect(store, {
      game,
      gameId: game.gameId,
      ...(globals.sandboxProfile === undefined ? {} : { profile: globals.sandboxProfile }),
    });
    // Readiness at the accepted head; blocked-only prints the parked result and creates no epoch.
    const readiness = yield* readinessForAdmissionEffect({ globals, store, runId, rev: harness.source.head });
    const result = yield* ensureSchedulerEpochFromBoardEffect({
      prepareOnly: true, store, runId, globals,
      graphDbPath: game.graphDbPath,
      config: schedulerEpochConfigFromArgs(globals, args, { workerPoolSize: run.desiredWorkers }),
      ...(readiness ? { readiness } : {}),
    });
    const execution = (yield* getHarnessStateEffect(store.db, game.gameId))?.execution;
    yield* Console.log(JSON.stringify({ runId, ...result, execution }, null, 2));
  }), (store) => Effect.sync(() => store.db.close()));
});
