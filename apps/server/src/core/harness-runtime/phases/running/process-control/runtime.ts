import { randomUUID } from "node:crypto";
import { newSpanId, releaseDispatchDetailedEffect } from "@server/core/harness-state";
import { immediateTransactionEffect, openStateEffect, type StateStore } from "@server/core/orchestrator-state";
import { reconcilePendingIntegrations } from "@server/core/harness-state";
import {
  buildRunningProcessCommandEffect,
  runningProcessConfigurationConflictsEffect,
  type RunningProcessCommandPlan,
} from "@server/core/harness-runtime/phases/running/process-command";
import { type ManagedProcessController } from "@server/infrastructure/process-control/managed-process-controller";
import { uiLog } from "@server/infrastructure/logging/ui-log";
import {
  getLatestRunEffect,
  getRunEffect,
  setRunDesiredWorkersEffect,
  updateRunStatusEffect,
} from "@server/core/harness-runtime/run-state/runs.js";
import { activateRunEffect, reconcileRunLeaseStateEffect } from "@server/core/harness-runtime/phases/running/run-control.js";
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run";
import type { GameSummary, ResolvedGame } from "@server/core/game-registry";
import type { RunRecord } from "@server/core/shared/types";
import { Data, Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export const CliResult = Schema.Struct({
  exitCode: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  stdout: Schema.mutableKey(Schema.String),
  stderr: Schema.mutableKey(Schema.String)
})
export type CliResult = typeof CliResult.Type

// ProcessControlGameContext stays a TypeScript type: it uses the imported type ResolvedGame.
export interface ProcessControlGameContext {
  graphDbPath: string;
  game: ResolvedGame | null;
  repoRoot: string;
  stateDir: string;
  usePathOverrides: boolean;
}

export interface ProcessControlRuntimeDeps {
  json: JsonResponder;
  processController: ManagedProcessController;
  processStatus: (stateDir?: string, game?: ResolvedGame | null) => JsonObject;
  gameToSummary: (game: ResolvedGame) => GameSummary;
  resolveDashboardGame: (input: JsonObject, options: { useDefaultGame?: boolean }) => ProcessControlGameContext;
  runCli: (command: string[]) => Promise<CliResult>;
  serverJobPath: string;
}

// RunningProcessCommandWithGame stays a TypeScript type: it uses the imported type RunningProcessCommandPlan.
export interface RunningProcessCommandWithGame extends RunningProcessCommandPlan {
  game: ResolvedGame | null;
  run: RunRecord | null;
}

/** A managed process command cannot be built: the run is missing or has no immutable inputs. */
export class ProcessControlError extends Data.TaggedError("ProcessControlError")<{ readonly message: string }> {}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** Opens the state store for one step and closes it after, as try/finally did. */
const withStore = <A, E>(stateDir: string, use: (store: StateStore) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(openStateEffect(stateDir), use, (store) => Effect.sync(() => store.db.close()));

const latestRunId = (stateDir: string) =>
  withStore(stateDir, (store) => getLatestRunEffect(store).pipe(Effect.map((run) => run?.id ?? "")));

const loadRun = (stateDir: string, runId: string) =>
  runId ? withStore(stateDir, (store) => getRunEffect(store, runId)) : Effect.succeed(null);

function serverJobPrefix(paths: ProcessControlGameContext, serverJobPath: string): string[] {
  const command = ["bun", serverJobPath];
  if (paths.game) command.push("--game", paths.game.gameId);
  command.push("--repo-root", paths.repoRoot, "--state-dir", paths.stateDir);
  return command;
}

const commandFromBody = (body: JsonObject, deps: ProcessControlRuntimeDeps) => Effect.gen(function* () {
  const paths = yield* fromSync(() => deps.resolveDashboardGame(body, { useDefaultGame: true }));
  const { graphDbPath, game, repoRoot, stateDir } = paths;
  const runId = stringValue(body.runId) || (yield* latestRunId(stateDir));
  const run = yield* loadRun(stateDir, runId);
  const effectiveRepoRoot = paths.usePathOverrides ? repoRoot : (run?.game?.repoRoot ?? repoRoot);
  const effectiveStateDir = paths.usePathOverrides ? stateDir : (run?.game?.stateDir ?? stateDir);
  const effectiveGraphDbPath = paths.usePathOverrides ? graphDbPath : (run?.game?.graphDbPath ?? graphDbPath);
  if (!run?.inputs) {
    return yield* new ProcessControlError({ message: run ? `Run ${run.id} has no immutable inputs` : `Run not found: ${runId}` });
  }
  const plan = yield* buildRunningProcessCommandEffect({
    body,
    graphDbPath: effectiveGraphDbPath,
    noRefillBatch: run.goalKind === "never_run_sweep",
    game,
    repoRoot: effectiveRepoRoot,
    runId,
    runInputs: run.inputs,
    serverJobPath: deps.serverJobPath,
    stateDir: effectiveStateDir,
  });
  const withGame: RunningProcessCommandWithGame = { ...plan, game, run };
  return withGame;
});

export const stopManagedEffect = (deps: ProcessControlRuntimeDeps, body: JsonObject) => Effect.gen(function* () {
  const paths = yield* fromSync(() => deps.resolveDashboardGame(body, { useDefaultGame: true }));
  const { stateDir } = paths;
  const runId = stringValue(body.runId) || (yield* latestRunId(stateDir));
  const name = paths.game?.processName ?? stringValue(body.processName, "melee-live");
  const recoveryCommand =
    runId && body.recoverClaims !== false
      ? [
          ...serverJobPrefix(paths, deps.serverJobPath),
          "recover-claims",
          "--run-id",
          runId,
          "--force",
          "--reason",
          "ui stop requested",
        ]
      : null;
  return yield* fromPromise(() => deps.processController.stop({
    name,
    game: paths.game,
    recoverClaims: body.recoverClaims !== false,
    recoveryCommand,
    runCommand: (command) => deps.runCli(command),
    stateDir,
  }));
});

type HeldLease = { leaseId: string; gameId: string };
type Activation = { kind: "refused"; response: Response } | { kind: "activated"; lease: HeldLease };

export const startManagedProcessEffect = (deps: ProcessControlRuntimeDeps, body: JsonObject) => Effect.gen(function* () {
  const respond = (data: () => unknown, init?: ResponseInit) => fromSync(() => deps.json(data(), init));
  const paths = yield* fromSync(() => deps.resolveDashboardGame(body, { useDefaultGame: true }));
  const requestedRunId = stringValue(body.runId) || (yield* latestRunId(paths.stateDir));
  const requestedRun = yield* loadRun(paths.stateDir, requestedRunId);
  if (!requestedRunId) {
    return yield* respond(() => ({ error: "No run found. Initialize a run before starting workers.", process: deps.processStatus(paths.stateDir, paths.game) }), { status: 409 });
  }
  if (!requestedRun?.inputs) {
    return yield* respond(() => ({ error: requestedRun ? `Run ${requestedRun.id} has no immutable inputs.` : `Run not found: ${requestedRunId}`, process: deps.processStatus(paths.stateDir, paths.game) }), { status: 409 });
  }
  const conflicts = yield* runningProcessConfigurationConflictsEffect(body, requestedRun.inputs, requestedRun.id);
  const [firstConflict] = conflicts;
  if (firstConflict) {
    return yield* respond(
      () => ({
        error: `Process start options conflict with immutable run configuration: ${conflicts.map((conflict) => conflict.field).join(", ")}`,
        blocker: firstConflict.blocker,
        blocked_by: conflicts.map((conflict) => conflict.blocker),
        conflicts: conflicts.map(({ blocker: _blocker, ...conflict }) => conflict),
        run: requestedRun,
        process: deps.processStatus(paths.stateDir, paths.game),
      }),
      { status: 409 },
    );
  }

  const { command, name, stateDir, game, run, runId } = yield* commandFromBody(body, deps);
  if ((yield* fromSync(() => deps.processController.hasActiveProcess(stateDir))).active) {
    return yield* respond(() => ({ error: "process already running", process: deps.processStatus(stateDir, game) }), { status: 409 });
  }
  const startCommandId = stringValue(body.commandId, `command-run-start-${randomUUID()}`);
  const startCorrelationId = runId;
  const startSpanId = newSpanId();
  const held: { lease: HeldLease | null; activatedRun: boolean; spawnCausationId: string } = {
    lease: null,
    activatedRun: false,
    spawnCausationId: startCommandId,
  };
  const refuse = (data: () => unknown) => respond(data, { status: 409 }).pipe(
    Effect.map((response): Activation => ({ kind: "refused", response })),
  );
  const activate = withStore(stateDir, (store) => Effect.gen(function* () {
    // Resolve any commit-without-lineage crash window before this start
    // can acquire dispatch authority or spawn another scheduler process.
    yield* fromSync(() => reconcilePendingIntegrations(store));
    const beforeReconciliation = (yield* getRunEffect(store, runId)) ?? run;
    if (beforeReconciliation) {
      const repair = yield* reconcileRunLeaseStateEffect({
        actor: "guardian",
        commandId: `command-run-startup-reconcile-${randomUUID()}`,
        reason: "startup repaired run status and dispatch lease disagreement",
        runId,
        store,
      });
      if (repair) yield* Effect.sync(() => uiLog("stderr", repair.message));
    }
    let currentRun = (yield* getRunEffect(store, runId)) ?? run;
    if (currentRun && currentRun.status !== "ready" && currentRun.status !== "active") {
      const notReady = currentRun;
      return yield* refuse(() => ({ error: `Run ${notReady.id} is ${notReady.status}; it must be ready or active before starting workers.`, run: notReady, process: deps.processStatus(stateDir, game) }));
    }
    if (!currentRun) {
      return yield* refuse(() => ({ error: `Run not found: ${runId}`, process: deps.processStatus(stateDir, game) }));
    }

    const stagedDesiredWorkers = currentRun.inputs?.configuration_snapshot.desired_workers;
    if (typeof stagedDesiredWorkers === "number" && Number.isInteger(stagedDesiredWorkers) && stagedDesiredWorkers > 0) {
      currentRun = yield* setRunDesiredWorkersEffect(store, runId, stagedDesiredWorkers, "operator", {
        causationId: currentRun.causedByEventId ?? startCommandId,
        commandId: startCommandId,
        spanId: startSpanId,
      });
    }

    const gameId = game?.gameId ?? currentRun.game?.gameId ?? stringValue(body.gameId).trim();
    if (!gameId) {
      return yield* refuse(() => ({ error: `Run ${runId} has no game id; dispatch authority cannot be acquired.`, process: deps.processStatus(stateDir, game) }));
    }
    const activation = yield* activateRunEffect({
      actor: "operator",
      commandId: startCommandId,
      gameId,
      reason: stringValue(body.reason, "start managed run process"),
      runId,
      spanId: startSpanId,
      store,
    });
    const lease: HeldLease = { leaseId: activation.leaseId, gameId };
    held.lease = lease;
    held.activatedRun = true;
    held.spawnCausationId = currentRun.status === "active"
      ? startCommandId
      : (activation.run.causedByEventId ?? startCommandId);
    const activatedId = currentRun.id;
    yield* Effect.sync(() => uiLog("ui", `run ${activatedId} activated under dispatch lease ${lease.leaseId}`));
    const activated: Activation = { kind: "activated", lease };
    return activated;
  }));
  const spawn = Effect.gen(function* () {
    const activation = yield* activate;
    if (activation.kind === "refused") return activation;
    command.push("--lease-id", activation.lease.leaseId);
    yield* fromSync(() => deps.processController.spawn({ command, name, game, stateDir }));
    return activation;
  });
  // A failed spawn fails the run it activated and releases the lease it took,
  // then fails with the original error (a cleanup failure replaces it, as a
  // throw from the catch block did).
  const releaseAfterFailure = Effect.gen(function* () {
    const lease = held.lease;
    if (!lease) return;
    yield* withStore(stateDir, (store) => immediateTransactionEffect(store.db, Effect.gen(function* () {
      let releaseCausationId = held.spawnCausationId;
      if (held.activatedRun) {
        const activeRun = yield* getRunEffect(store, runId);
        if (activeRun?.status === "active") {
          const failedRun = yield* updateRunStatusEffect(store, runId, "failed", "operator", {
            causationId: held.spawnCausationId,
            commandId: startCommandId,
            spanId: startSpanId,
          });
          releaseCausationId = failedRun.causedByEventId ?? held.spawnCausationId;
        }
      }
      yield* releaseDispatchDetailedEffect(store, {
        leaseId: lease.leaseId,
        gameId: lease.gameId,
        actor: "operator",
        causationId: releaseCausationId,
        commandId: startCommandId,
        correlationId: startCorrelationId,
        spanId: startSpanId,
      });
    })));
  });
  const outcome = yield* spawn.pipe(
    Effect.catchCause((cause) => releaseAfterFailure.pipe(Effect.andThen(Effect.failCause(cause)))),
  );
  if (outcome.kind === "refused") return outcome.response;
  const startedLease = outcome.lease;
  return yield* respond(() => ({ started: true, leaseId: startedLease.leaseId, game: game ? deps.gameToSummary(game) : null, command, process: deps.processStatus(stateDir, game) }));
});

export function createProcessControlRuntime(deps: ProcessControlRuntimeDeps): {
  startManagedProcess: (body: JsonObject) => Promise<Response>;
  stopManaged: (body: JsonObject) => Promise<JsonObject>;
} {
  return {
    stopManaged: (body) => runPromise(stopManagedEffect(deps, body)),
    startManagedProcess: (body) => runPromise(startManagedProcessEffect(deps, body)),
  };
}
