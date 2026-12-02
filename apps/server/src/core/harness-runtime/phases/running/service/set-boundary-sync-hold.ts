import { randomUUID } from "node:crypto";
import { getHarnessStateEffect } from "@server/core/harness-state/state.js";
import { setRunBoundarySyncHoldLiveEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { openStateEffect } from "@server/core/orchestrator-state";
import { stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { runPromise } from "@server/core/shared/run";
import { Console, Data, Effect } from "effect";

/** The set-boundary-sync-hold command line is invalid or names no run. */
export class SetBoundarySyncHoldError extends Data.TaggedError("SetBoundarySyncHoldError")<{ readonly message: string }> {}

/**
 * `set-boundary-sync-hold --game <id> [--run <id>] --hold on|off`: when on, the next
 * epoch boundary records its save point, then parks the harness paused before Sync.
 * Clear it and resume the harness to run the held Sync.
 */
export async function setBoundarySyncHold(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(setBoundarySyncHoldEffect(globals, args));
}

export const setBoundarySyncHoldEffect = (globals: GlobalArgs, args: Map<string, string | true>) => Effect.gen(function* () {
  const value = stringArg(args, "--hold", "").trim().toLowerCase();
  if (value !== "on" && value !== "off") return yield* new SetBoundarySyncHoldError({ message: "--hold must be on or off" });
  yield* Effect.acquireUseRelease(openStateEffect(globals.stateDir), (store) => Effect.gen(function* () {
    const currentRunId = globals.gameId ? (yield* getHarnessStateEffect(store.db, globals.gameId))?.history.run_id : undefined;
    const runId = stringArg(args, "--run", stringArg(args, "--run-id", currentRunId ?? ""));
    if (!runId) return yield* new SetBoundarySyncHoldError({ message: "set-boundary-sync-hold needs --game <id> with a current Run, or --run <id>" });
    const { previousHold, run } = yield* setRunBoundarySyncHoldLiveEffect(store, runId, value === "on", {
      commandId: `command-cli-boundary-sync-hold-${randomUUID()}`,
    });
    const boundarySyncHold = run.inputs?.configuration_snapshot.boundary_sync_hold === true;
    yield* Console.log(JSON.stringify({ runId, status: run.status, previousBoundarySyncHold: previousHold, boundarySyncHold }, null, 2));
  }), (store) => Effect.sync(() => store.db.close()));
});
