import { createRunCheckpoint, shipsInPr } from "@server/core/harness-runtime/phases/pr/checkpoint";
import { getLatestRun, getRun, openState } from "@server/core/harness-runtime/run-state";
import { booleanArg, stringArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { fromSync, runPromise } from "@server/core/shared/run";
import { Console, Data, Effect } from "effect";

function compactItem(item: {
  disposition: string;
  exactMatch: boolean;
  patchPath: string;
  workerCheckpointId: string;
  workerStateId: string;
  lifecycleStatus: string;
  validationStatus: string;
  sourcePath: string;
  symbol: string;
  unit: string;
}): Record<string, unknown> {
  return {
    disposition: item.disposition,
    exactMatch: item.exactMatch,
    workerCheckpointId: item.workerCheckpointId || null,
    workerStateId: item.workerStateId,
    lifecycleStatus: item.lifecycleStatus,
    validationStatus: item.validationStatus || null,
    symbol: item.symbol,
    unit: item.unit,
    sourcePath: item.sourcePath,
    patchPath: item.patchPath || null,
  };
}

/** The checkpoint command found no run to checkpoint. */
export class CheckpointRunError extends Data.TaggedError("CheckpointRunError")<{ readonly message: string }> {}

export async function checkpointRun(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(checkpointRunEffect(globals, args));
}

export const checkpointRunEffect = (globals: GlobalArgs, args: Map<string, string | true>) => Effect.acquireUseRelease(
  fromSync(() => openState(globals.stateDir)),
  (store) => Effect.gen(function* () {
    const latest = yield* fromSync(() => getLatestRun(store));
    const runId = stringArg(args, "--run-id", latest?.id ?? "");
    if (!runId) return yield* new CheckpointRunError({ message: "No run found. Run init-run first." });
    const run = yield* fromSync(() => getRun(store, runId));
    if (!run) return yield* new CheckpointRunError({ message: `Run not found: ${runId}` });
    const artifactDir = stringArg(args, "--artifact-dir", "");
    const reworkSymbols = stringArg(args, "--rework-symbols", "")
      .split(",")
      .map((symbol) => symbol.trim())
      .filter(Boolean);
    const minGainPoints = globals.game?.pr.improvementMinGainPoints;
    const minMatchedBytes = globals.game?.pr.improvementMinMatchedBytes;
    const result = yield* fromSync(() => createRunCheckpoint(store, runId, {
      allowActiveClaims: booleanArg(args, "--allow-active-claims"),
      ...(artifactDir ? { artifactDir } : {}),
      improvementPromotion: {
        ...(minGainPoints !== undefined ? { minGainPoints } : {}),
        ...(minMatchedBytes !== undefined ? { minMatchedBytes } : {}),
      },
      reworkSymbols,
      ...(globals.game ? { gameId: globals.game.gameId, steeringGate: globals.game.matching?.steeringGate ?? "off" } : {}),
      title: stringArg(args, "--title", "Run checkpoint"),
    }));
    yield* Console.log(
      JSON.stringify(
        {
          checkpoint: result.checkpoint,
          counts: result.counts,
          prCandidates: result.items.filter((item) => item.disposition === "pr_candidate").map(compactItem),
          improvementCandidates: result.items.filter((item) => item.disposition === "improvement_candidate").map(compactItem),
          carryForwardCount: result.items.filter((item) => !shipsInPr(item.disposition)).length,
        },
        null,
        2,
      ),
    );
  }),
  (store) => Effect.sync(() => store.db.close()),
);
