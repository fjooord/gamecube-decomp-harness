import { forceReportRunEffect, recordReportRunDashboardArtifactsEffect, reportRunOptionsForGame } from "@server/core/validation/report";
import { getLatestRun } from "@server/core/harness-runtime/run-state";
import { openStateEffect } from "@server/core/orchestrator-state";
import { booleanArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { Console, Effect } from "effect";
import { fromSync, runPromise } from "@server/core/shared/run";

export const reportRunEffect = Effect.fn("reportRun")(function* (globals: GlobalArgs, args: Map<string, string | true>) {
  const resetBaseline = booleanArg(args, "--reset-baseline");
  const result = yield* forceReportRunEffect(globals.repoRoot, { ...reportRunOptionsForGame(globals.game), resetBaseline });
  const published = yield* Effect.acquireUseRelease(
    openStateEffect(globals.stateDir),
    (store) => Effect.gen(function* () {
      // core/harness-runtime (a later slice) reads the latest run.
      const run = yield* fromSync(() => getLatestRun(store));
      return yield* recordReportRunDashboardArtifactsEffect(store, {
        result,
        repoRoot: globals.repoRoot,
        runId: run?.id ?? null,
        gameId: globals.game?.gameId ?? globals.gameId ?? null,
        steeringGate: globals.game?.matching?.steeringGate ?? null,
        boardKey: resetBaseline ? "baseline" : "current",
        trustedReportKey: "current",
      });
    }),
    (store) => Effect.sync(() => store.db.close()),
  );
  // `summary` is the published completion summary; with steering holds `reportSummary`
  // keeps the report's own and `unverifiedMeasures` the separate "100% but unverified" figures.
  // The printed JSON object is the job's CLI output.
  yield* Console.log(
    JSON.stringify(
      {
        ...published,
        steps: published.steps.map((step) => ({
          name: step.name,
          command: step.command,
          exitCode: step.exitCode,
        })),
      },
      null,
      2,
    ),
  );
});

export function reportRun(globals: GlobalArgs, args: Map<string, string | true>): Promise<void> {
  return runPromise(reportRunEffect(globals, args));
}
