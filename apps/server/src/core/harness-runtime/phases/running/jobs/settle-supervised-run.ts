import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { hardStopRunEffect, settleStoppedRunEffect } from "@server/core/harness-runtime/phases/running/run-control.js";
import { activeClaimsForRun, type StateStore } from "@server/core/harness-runtime/run-state";
import { getLatestRunEffect, getRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { createSyncRuntime } from "@server/core/harness-runtime/phases/sync/runtime.js";
import { resolveGameEffect } from "@server/core/game-registry/resolver.js";
import { stringArg, syncMergePolicyArg, type GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import { getDispatchStateEffect } from "@server/core/harness-state";
import { packageRoot, sourceRoot } from "@server/core/knowledge";
import { openStateEffect } from "@server/core/orchestrator-state";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import { runCommand } from "@server/infrastructure/shell/run-command.js";
import { Data, Effect } from "effect";
import { recoverActiveClaimsEffect } from "./recover-claims.js";

/** Exit settlement could not finish: a sync it acquired has no game, or a successor sync asked for what it must not. */
export class SettleRunOnExitError extends Data.TaggedError("SettleRunOnExitError")<{ readonly message: string }> {}

const settleError = (message: string) => new SettleRunOnExitError({ message });

const IN_FLIGHT_WORKER_JOB_STATUSES = new Set(["claimed", "running"]);

const recoverOrphanedRunLoopClaims = (params: {
  globals: GlobalArgs;
  leaseId: string;
  repoRoot: string;
  runId: string;
  store: StateStore;
}) =>
  Effect.gen(function* () {
    for (const claim of yield* fromSync(() => activeClaimsForRun(params.store, params.runId))) {
      const jobs = yield* fromSync(() => params.store.db
        .query(
          `SELECT status
           FROM jobs
           WHERE kind = 'worker'
             AND run_id = ?
             AND json_extract(payload_json, '$.target_claim_id') = ?
             AND json_extract(payload_json, '$.worker_id') = ?
           ORDER BY updated_at DESC, job_id DESC`,
        )
        .all(params.runId, claim.claimId, claim.workerId) as Array<{ status: string }>);
      if (jobs.some((job) => IN_FLIGHT_WORKER_JOB_STATUSES.has(job.status))) continue;
      const jobStatus = jobs[0]?.status ?? "absent";
      yield* recoverActiveClaimsEffect({
        force: true,
        globals: params.globals,
        leaseId: params.leaseId,
        claimIdFilter: claim.claimId,
        workerIdFilter: claim.workerId,
        processIntegrations: false,
        reason: `run-loop exit: orphaned active claim (worker job ${jobStatus})`,
        repoRoot: params.repoRoot,
        runId: params.runId,
        store: params.store,
      });
    }
  });

/** What `settleRunOnExit` reads. */
export interface SettleRunOnExitParams {
  globals: GlobalArgs;
  args: Map<string, string | true>;
  leaseId: string | null;
  stoppedReason: string;
}

export async function settleRunOnExit(params: SettleRunOnExitParams): Promise<void> {
  return runPromise(settleRunOnExitEffect(params));
}

/** Settles the run the loop held, and returns the sync it had acquired, if any. */
const settleHeldRun = (params: SettleRunOnExitParams, leaseId: string) =>
  Effect.acquireUseRelease(
    openStateEffect(params.globals.stateDir),
    (store) =>
      Effect.gen(function* () {
        const { globals, args, stoppedReason } = params;
        const runId = stringArg(args, "--run-id", "") || (yield* getLatestRunEffect(store))?.id;
        const run = runId ? yield* getRunEffect(store, runId) : null;
        if (run?.status !== "active" && run?.status !== "paused") return null;
        const unexpectedExit = stoppedReason === "database_closed" || stoppedReason === "error";
        if (unexpectedExit) {
          yield* hardStopRunEffect({
            commandId: `command-run-loop-emergency-settled-${randomUUID()}`,
            confirmed: true,
            globals,
            processIntegrations: false,
            reason: `run-loop emergency settlement after ${stoppedReason}`,
            repoRoot: run.game?.repoRoot ?? globals.repoRoot,
            runId: run.id,
            store,
          });
        } else {
          yield* recoverOrphanedRunLoopClaims({
            globals,
            leaseId,
            repoRoot: run.game?.repoRoot ?? globals.repoRoot,
            runId: run.id,
            store,
          });
          yield* settleStoppedRunEffect({
            actor: "guardian",
            commandId: `command-run-loop-settled-${randomUUID()}`,
            leaseId,
            reason: `run-loop settled after ${stoppedReason}`,
            runId: run.id,
            store,
          });
        }
        const active = run.gameId ? (yield* getDispatchStateEffect(store, run.gameId))?.active_workflow : null;
        return active?.kind === "sync" && active.status === "active" ? active.workflow_id : null;
      }),
    (store) => Effect.sync(() => store.db.close()),
  );

export const settleRunOnExitEffect = (params: SettleRunOnExitParams) =>
  Effect.gen(function* () {
    const { globals, args, leaseId } = params;
    const acquiredSyncId = leaseId ? yield* settleHeldRun(params, leaseId) : null;
    if (!acquiredSyncId) return;
    const gameId = globals.game?.gameId ?? globals.gameId;
    if (!gameId) return yield* settleError(`Acquired sync ${acquiredSyncId} without a game id`);
    const controlGame = globals.game
      ? yield* resolveGameEffect({
          orchestratorRoot: globals.game.orchestratorRoot,
          gameId: globals.game.gameId,
        })
      : null;
    const paths = {
      graphDbPath: controlGame?.graphDbPath ?? globals.graphDbPath ?? resolve(globals.stateDir, "knowledge-graph.sqlite"),
      game: controlGame,
      repoRoot: controlGame?.repoRoot ?? globals.repoRoot,
      stateDir: globals.stateDir,
    };
    const syncRuntime = yield* fromSync(() => createSyncRuntime({
      packageRoot: packageRoot(),
      mergePolicy: syncMergePolicyArg(args),
      resolveDashboardGame: () => paths,
      runGit: (repoRoot, gitArgs, options = {}) =>
        runCommand(repoRoot, ["git", ...gitArgs]).then((result) =>
          options.check !== false && result.exitCode !== 0
            ? Promise.reject(settleError(`${options.failureHint ?? `git ${gitArgs.join(" ")} failed`}: ${result.stderr || result.stdout}`))
            : result,
        ),
      stopManaged: () => Promise.reject(settleError("A successor sync cannot request another run stop during exit settlement")),
      sourceRoot,
    }));
    yield* fromPromise(() => syncRuntime.advance(paths, {}, acquiredSyncId));
  });
