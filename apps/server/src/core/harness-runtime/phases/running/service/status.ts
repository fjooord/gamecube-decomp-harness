import { gameToSummary } from "@server/core/game-registry";
import { statusSnapshot } from "@server/core/harness-runtime/run-state";
import { openStateEffect } from "@server/core/orchestrator-state";
import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { fromSync, runPromise } from "@server/core/shared/run";
import { Console, Effect } from "effect";

export async function status(globals: GlobalArgs): Promise<void> {
  return runPromise(statusEffect(globals));
}

export const statusEffect = (globals: GlobalArgs) =>
  Effect.acquireUseRelease(openStateEffect(globals.stateDir), (store) => Effect.gen(function* () {
    const snapshot = yield* fromSync(() => statusSnapshot(store));
    const game = globals.game ? gameToSummary(globals.game) : undefined;
    yield* Console.log(JSON.stringify(game ? { game, gameWarnings: globals.game?.warnings ?? [], ...snapshot } : snapshot, null, 2));
  }), (store) => Effect.sync(() => store.db.close()));
