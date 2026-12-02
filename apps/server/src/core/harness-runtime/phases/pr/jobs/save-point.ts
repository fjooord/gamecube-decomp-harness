import { randomUUID } from "node:crypto";
import { getHarnessState } from "@server/core/harness-state/state.js";
import { openState } from "@server/core/orchestrator-state";
import { captureHarnessSavePointEffect, recordHarnessSavePointFailureEffect } from "./harness-save-point.js";
import { listSavePointsEffect, type SavePointTrigger } from "../state";
import { booleanArg, numberArg, stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { fromSync, runPromise } from "@server/core/shared/run";
import { Console, Data, Effect } from "effect";

/** The save-point command was refused: a bad --trigger, no harness, or no report paths. */
export class SavePointCommandError extends Data.TaggedError("SavePointCommandError")<{ readonly message: string }> {}

const SAVE_POINT_TRIGGERS: SavePointTrigger[] = ["manual", "init", "pause", "checkpoint", "qa", "ship", "sync", "fresh", "epoch", "baseline", "epoch_finish", "pr_sync"];
const parseTrigger = (value: string) =>
  (SAVE_POINT_TRIGGERS as string[]).includes(value)
    ? Effect.succeed(value as SavePointTrigger)
    : Effect.fail(new SavePointCommandError({ message: `--trigger must be one of: ${SAVE_POINT_TRIGGERS.join(", ")}` }));

export async function savePoint(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(savePointEffect(globals, args));
}

export const savePointEffect = (globals: GlobalArgs, args: Map<string, string | true>) => Effect.acquireUseRelease(
  fromSync(() => openState(globals.stateDir)),
  (store) => Effect.gen(function* () {
    if (booleanArg(args, "--list")) {
      const limit = Math.max(1, Math.floor(numberArg(args, "--limit", 50)));
      const savePoints = yield* listSavePointsEffect(store, limit);
      yield* Console.log(JSON.stringify({ savePoints }, null, 2));
      return;
    }

    const triggerKind = yield* parseTrigger(stringArg(args, "--trigger", "manual"));
    const label = stringArg(args, "--label", "") || null;
    const commandId = stringArg(args, "--command-id", `command-save-point-${randomUUID()}`);
    const selectedGameId = globals.game?.gameId ?? globals.gameId;
    if (selectedGameId && (yield* fromSync(() => getHarnessState(store.db, selectedGameId)))) {
      const reportPath = globals.game?.validation.reportPath;
      const reportChangesPath = globals.game?.validation.reportChangesPath;
      if (!reportPath || !reportChangesPath) {
        const message = "Harness save-point capture requires the game's configured report paths";
        yield* recordHarnessSavePointFailureEffect(store, { gameId: selectedGameId, commandId, message });
        return yield* new SavePointCommandError({ message });
      }
      const result = yield* captureHarnessSavePointEffect(store, {
        gameId: selectedGameId, commandId, triggerKind, label,
        reportPath,
        reportChangesPath,
        baseRef: stringArg(args, "--base-ref", globals.game?.baseRef ?? "origin/master"),
      }, globals.game ? { steeringGate: globals.game.matching?.steeringGate ?? "off" } : {});
      yield* Console.log(JSON.stringify(result, null, 2));
      return;
    }
    return yield* new SavePointCommandError({ message: `No harness for ${selectedGameId ?? "selected game"}` });
  }),
  (store) => Effect.sync(() => store.db.close()),
);
