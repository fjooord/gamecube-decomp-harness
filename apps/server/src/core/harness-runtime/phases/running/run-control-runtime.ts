import type { GlobalArgs } from "@server/core/game-registry/runtime-options.js";
import type { ResolvedGame } from "@server/core/game-registry";
import {
  DEFAULT_PI_MODEL,
  DEFAULT_PI_PROVIDER,
  DEFAULT_PI_THINKING_LEVEL,
} from "@server/core/game-registry/runtime-defaults.js";
import { openStateEffect, type StateStore } from "@server/core/orchestrator-state";
import { getRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { fromPromise, fromSync, runPromise, runSync } from "@server/core/shared/run";
import {
  cancelRunEffect,
  forceReleaseDispatchLeaseEffect,
  hardStopRunEffect,
  recoverRunEffect,
  runControlConfirmationRequired,
} from "./run-control.js";
import { Data, Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type

// RunControlGameContext stays a TypeScript type: it uses the imported type ResolvedGame.
export interface RunControlGameContext {
  graphDbPath: string;
  game: ResolvedGame | null;
  repoRoot: string;
  stateDir: string;
}

export interface RunControlRuntimeDeps {
  hasActiveLeaseProcess: (stateDir: string, leaseId: string) => { active: boolean };
  hasActiveProcess: (stateDir: string) => { active: boolean };
  resolveDashboardGame: (
    input: JsonObject,
    options: { useDefaultGame?: boolean },
  ) => RunControlGameContext;
  stopManaged: (body: JsonObject) => Promise<JsonObject>;
}

/** A run control request is malformed: a missing game id, a mismatched game or correlation id, or an unknown run. */
export class RunControlRequestError extends Data.TaggedError("RunControlRequestError")<{ readonly message: string }> {}

const requestError = (message: string) => new RunControlRequestError({ message });

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/** Opens the state store for one action and closes it after, as try/finally did. */
const withStore = <A, E>(stateDir: string, use: (store: StateStore) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(openStateEffect(stateDir), use, (store) => Effect.sync(() => store.db.close()));

const runIdFromBody = (body: JsonObject, stateDir: string) => {
  const explicit = stringValue(body.runId);
  if (explicit) return Effect.succeed(explicit);
  return withStore(stateDir, (store) => fromSync(() => {
    const latest = store.db.query("SELECT id FROM runs ORDER BY created_at DESC LIMIT 1").get() as
      | { id: string }
      | null;
    return latest?.id ?? "";
  }));
};

function globalsFor(paths: RunControlGameContext): GlobalArgs {
  return {
    dryRunAgents: false,
    graphDbPath: paths.graphDbPath,
    model: DEFAULT_PI_MODEL,
    ...(paths.game ? { game: paths.game, gameId: paths.game.gameId } : {}),
    provider: DEFAULT_PI_PROVIDER,
    repoRoot: paths.repoRoot,
    stateDir: paths.stateDir,
    thinkingLevel: DEFAULT_PI_THINKING_LEVEL,
  };
}

const requireConfirmed = (body: JsonObject, action: string) =>
  body.confirmed === true ? Effect.void : Effect.fail(runControlConfirmationRequired(action));

const assertWorkflowCorrelation = (body: JsonObject, runId: string): Effect.Effect<void, RunControlRequestError> => {
  const supplied = stringValue(body.correlationId, stringValue(body.correlation_id));
  return supplied && supplied !== runId
    ? Effect.fail(requestError(`Run action correlation_id must equal run id ${runId}`))
    : Effect.void;
};

const currentStatus = (paths: RunControlGameContext, runId: string) =>
  withStore(paths.stateDir, (store) => Effect.gen(function* () {
    const run = yield* getRunEffect(store, runId);
    if (!run) return yield* requestError(`Run not found: ${runId}`);
    return run.status;
  }));

/** The request's commandId, or no key when it is absent or blank. */
const commandIdOf = (body: JsonObject): { commandId?: string } => {
  const commandId = stringValue(body.commandId);
  return commandId ? { commandId } : {};
};

export const forceReleaseLeaseEffect = (deps: RunControlRuntimeDeps, body: JsonObject) => Effect.gen(function* () {
  yield* requireConfirmed(body, "run.force_release_lease");
  const gameId = stringValue(body.gameId);
  if (!gameId) return yield* requestError("run.force_release_lease requires gameId");
  const paths = yield* fromSync(() => deps.resolveDashboardGame(body, { useDefaultGame: false }));
  if (paths.game?.gameId && paths.game.gameId !== gameId) {
    return yield* requestError(`Resolved game ${paths.game.gameId} does not match ${gameId}`);
  }
  const released: JsonObject = yield* withStore(paths.stateDir, (store) => forceReleaseDispatchLeaseEffect({
    ...commandIdOf(body),
    confirmed: true,
    gameId,
    hasActiveLeaseProcess: deps.hasActiveLeaseProcess,
    reason: stringValue(body.reason, "operator force-released dead dispatch lease"),
    stateDir: paths.stateDir,
    store,
  }));
  return released;
});

export const cancelEffect = (deps: RunControlRuntimeDeps, body: JsonObject) => Effect.gen(function* () {
  const paths = yield* fromSync(() => deps.resolveDashboardGame(body, { useDefaultGame: true }));
  const runId = yield* runIdFromBody(body, paths.stateDir);
  yield* assertWorkflowCorrelation(body, runId);
  const run = yield* withStore(paths.stateDir, (store) => cancelRunEffect({
    ...commandIdOf(body),
    confirmed: body.confirmed === true,
    reason: stringValue(body.reason, "operator cancelled run"),
    runId,
    store,
  }));
  const cancelled: JsonObject = { cancelled: true, run };
  return cancelled;
});

export const hardStopEffect = (deps: RunControlRuntimeDeps, body: JsonObject) => Effect.gen(function* () {
  yield* requireConfirmed(body, "run.hard_stop");
  const paths = yield* fromSync(() => deps.resolveDashboardGame(body, { useDefaultGame: true }));
  const runId = yield* runIdFromBody(body, paths.stateDir);
  yield* assertWorkflowCorrelation(body, runId);
  const process = (yield* fromSync(() => deps.hasActiveProcess(paths.stateDir).active))
    ? yield* fromPromise(() => deps.stopManaged({ ...body, recoverClaims: false, runId }))
    : { stopped: false, reason: "not_running" };
  const result = yield* withStore(paths.stateDir, (store) => hardStopRunEffect({
    ...commandIdOf(body),
    confirmed: true,
    globals: globalsFor(paths),
    reason: stringValue(body.reason, "operator hard-stopped run"),
    runId,
    store,
  }));
  const stopped: JsonObject = { hardStopped: true, process, ...result };
  return stopped;
});

export const recoverEffect = (deps: RunControlRuntimeDeps, body: JsonObject) => Effect.gen(function* () {
  yield* requireConfirmed(body, "run.recover");
  const paths = yield* fromSync(() => deps.resolveDashboardGame(body, { useDefaultGame: true }));
  const runId = yield* runIdFromBody(body, paths.stateDir);
  yield* assertWorkflowCorrelation(body, runId);
  const status = yield* currentStatus(paths, runId);
  const process = status === "failed" && (yield* fromSync(() => deps.hasActiveProcess(paths.stateDir).active))
    ? yield* fromPromise(() => deps.stopManaged({ ...body, recoverClaims: false, runId }))
    : null;
  const result = yield* withStore(paths.stateDir, (store) => recoverRunEffect({
    ...commandIdOf(body),
    confirmed: true,
    globals: globalsFor(paths),
    hasActiveProcess: deps.hasActiveProcess,
    reason: stringValue(body.reason, "operator recovered run"),
    runId,
    store,
  }));
  const recovered: JsonObject = { recovered: true, process, ...result };
  return recovered;
});

export function createRunControlRuntime(deps: RunControlRuntimeDeps): {
  cancel: (body: JsonObject) => JsonObject;
  forceReleaseLease: (body: JsonObject) => JsonObject;
  hardStop: (body: JsonObject) => Promise<JsonObject>;
  recover: (body: JsonObject) => Promise<JsonObject>;
} {
  return {
    forceReleaseLease: (body) => runSync(forceReleaseLeaseEffect(deps, body)),
    cancel: (body) => runSync(cancelEffect(deps, body)),
    hardStop: (body) => runPromise(hardStopEffect(deps, body)),
    recover: (body) => runPromise(recoverEffect(deps, body)),
  };
}
