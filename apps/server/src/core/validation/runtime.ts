import { compactReportRunResult } from "@server/core/validation/report/summary";
import { forceReportRunEffect, recordReportRunDashboardArtifactsEffect, reportRunOptionsForGame } from "@server/core/validation/report";
import { getLatestRun, getRun, openState } from "@server/core/harness-runtime/run-state";
import type { GameRuntimeContext, GameSummary, ResolvedGame } from "@server/core/game-registry";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import { Effect, Schema } from "effect"
import { fromSync, runPromise } from "@server/core/shared/run";

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type

export interface ValidationRuntime {
  runReportNow: (body: JsonObject) => Promise<JsonObject>;
}

export interface ValidationRuntimeDeps {
  gameToSummary: (game: ResolvedGame) => GameSummary;
  resolveDashboardGame: (input: JsonObject, options?: { useDefaultGame?: boolean }) => GameRuntimeContext;
}

function boolValue(value: unknown): boolean {
  return value === true || value === "true";
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function createValidationRuntime(deps: ValidationRuntimeDeps): ValidationRuntime {
  // core/harness-runtime (a later slice) owns the run state: its store and run reads are reached through fromSync.
  const runReportNowEffect = (body: JsonObject) => Effect.gen(function* () {
    const paths = yield* fromSync(() => deps.resolveDashboardGame(body, { useDefaultGame: true }));
    const repoRoot = paths.repoRoot;
    const resetBaseline = boolValue(body.resetBaseline);
    uiLog("ui", `report-run${resetBaseline ? " --reset-baseline" : ""} started`);
    const result = yield* forceReportRunEffect(repoRoot, { ...reportRunOptionsForGame(paths.game), resetBaseline });
    const published = yield* Effect.acquireUseRelease(
      fromSync(() => openState(paths.stateDir)),
      (store) => Effect.gen(function* () {
        const requestedRunId = stringValue(body.runId);
        const run = yield* fromSync(() => requestedRunId ? getRun(store, requestedRunId) : getLatestRun(store));
        return yield* recordReportRunDashboardArtifactsEffect(store, {
          result,
          repoRoot: paths.repoRoot,
          runId: run?.id ?? null,
          gameId: paths.game?.gameId ?? null,
          steeringGate: paths.game?.matching?.steeringGate ?? null,
          boardKey: resetBaseline ? "baseline" : "current",
          trustedReportKey: "current",
        });
      }),
      (store) => Effect.sync(() => store.db.close()),
    );
    uiLog("ui", `report-run${resetBaseline ? " --reset-baseline" : ""} complete`);
    // `summary` is the published completion summary; with steering holds `reportSummary`
    // keeps the report's own and `unverifiedMeasures` the separate "100% but unverified" figures.
    const response: JsonObject = {
      game: paths.game ? deps.gameToSummary(paths.game) : null,
      ...compactReportRunResult(published),
      ...(published.reportSummary ? { reportSummary: published.reportSummary } : {}),
      ...(published.unverifiedMeasures ? { unverifiedMeasures: published.unverifiedMeasures } : {}),
    };
    return response;
  });

  return { runReportNow: (body) => runPromise(runReportNowEffect(body)) };
}
