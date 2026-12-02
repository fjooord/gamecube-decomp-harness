import type { ActionProjection } from "@server/application/dashboard/read-model";
import { isDesiredWorkerCount, MAX_DESIRED_WORKERS } from "@server/core/harness-runtime/run-state";
import { fromPromise, fromSync, Rejected, runPromise, tryCatch } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;
const RunActionId = Schema.Literals(["run.resume", "run.hard_stop", "run.cancel", "run.recover"])
type RunActionId = typeof RunActionId.Type

export interface RunsApiRouteDeps {
  cancelRun: (body: JsonObject) => unknown;
  forceReleaseLease: (body: JsonObject) => Promise<unknown> | unknown;
  hardStopRun: (body: JsonObject) => Promise<unknown>;
  json: JsonResponder;
  recoverRun: (body: JsonObject) => Promise<unknown>;
  resumeRun: (body: JsonObject) => unknown;
  runActionProjection: (body: JsonObject, actionId: RunActionId) => ActionProjection;
  setDesiredWorkers: (body: JsonObject) => unknown;
}

const requestBody = (req: Request): Effect.Effect<JsonObject, Rejected> =>
  fromPromise(() => req.json().catch(() => ({})) as Promise<JsonObject>);

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

function commandResponse(action: ActionProjection, result: unknown, error?: string): JsonObject {
  return {
    ...action,
    ...(error ? { error } : {}),
    result: result as JsonObject | null,
  };
}

const runCommand = (
  deps: RunsApiRouteDeps,
  body: JsonObject,
  actionId: RunActionId,
  execute: (body: JsonObject) => Promise<unknown> | unknown,
): Effect.Effect<Response, Rejected> => Effect.gen(function* () {
  const action = yield* fromSync(() => deps.runActionProjection(body, actionId));
  if (!action.enabled) return yield* fromSync(() => deps.json(commandResponse(action, null), { status: 409 }));
  if (action.confirmation_required && body.confirmed !== true) {
    return yield* fromSync(() => deps.json(commandResponse(action, null, `${actionId} requires operator confirmation`), { status: 409 }));
  }

  return yield* tryCatch(
    fromPromise(() => execute(body)).pipe(Effect.flatMap((result) => fromSync(() => deps.json(commandResponse(action, result))))),
    (error) => Effect.gen(function* () {
      // A command can lose a status or lease race after the initial projection.
      // Recompute so those failures use the same blocker decision as the UI.
      const latest = yield* fromSync(() => deps.runActionProjection(body, actionId));
      if (!latest.enabled) {
        return yield* fromSync(() => deps.json(
          commandResponse(latest, null, errorMessage(error)),
          { status: 409 },
        ));
      }
      return yield* new Rejected({ cause: error });
    }),
  );
});

/** Answer 409 with the error message when the command throws or rejects. */
const conflictOnError = (deps: RunsApiRouteDeps, command: Effect.Effect<Response, Rejected>): Effect.Effect<Response, Rejected> =>
  tryCatch(command, (error) => fromSync(() => deps.json({ error: errorMessage(error) }, { status: 409 })));

export function handleRunsApiRoute(req: Request, url: URL, deps: RunsApiRouteDeps): Promise<Response | null> {
  return runPromise(handleRunsApiRouteEffect(req, url, deps));
}

export const handleRunsApiRouteEffect = (req: Request, url: URL, deps: RunsApiRouteDeps): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (req.method !== "POST") return null;
  if (url.pathname === "/api/run/force-release-lease") {
    const body = yield* requestBody(req);
    if (typeof body.gameId !== "string" || !body.gameId.trim()) {
      return yield* fromSync(() => deps.json({ error: "run.force_release_lease requires gameId" }, { status: 400 }));
    }
    if (body.confirmed !== true) {
      return yield* fromSync(() => deps.json({ error: "run.force_release_lease requires operator confirmation" }, { status: 409 }));
    }
    return yield* conflictOnError(deps, fromPromise(() => deps.forceReleaseLease(body)).pipe(Effect.flatMap((result) => fromSync(() => deps.json(result)))));
  }
  if (url.pathname === "/api/run/desired-workers") {
    const body = yield* requestBody(req);
    if (typeof body.gameId !== "string" || !body.gameId.trim()) {
      return yield* fromSync(() => deps.json({ error: "run.desired_workers requires gameId" }, { status: 400 }));
    }
    if (!isDesiredWorkerCount(body.workers)) {
      return yield* fromSync(() => deps.json({ error: `workers must be an integer from 1 to ${MAX_DESIRED_WORKERS}` }, { status: 400 }));
    }
    return yield* conflictOnError(deps, fromSync(() => deps.json(deps.setDesiredWorkers(body))));
  }
  if (url.pathname === "/api/run/resume") {
    const body = yield* requestBody(req);
    return yield* runCommand(deps, body, "run.resume", deps.resumeRun);
  }
  if (url.pathname === "/api/run/hard-stop") {
    const body = yield* requestBody(req);
    return yield* runCommand(deps, body, "run.hard_stop", deps.hardStopRun);
  }
  if (url.pathname === "/api/run/cancel") {
    const body = yield* requestBody(req);
    return yield* runCommand(deps, body, "run.cancel", deps.cancelRun);
  }
  if (url.pathname === "/api/run/recover") {
    const body = yield* requestBody(req);
    return yield* runCommand(deps, body, "run.recover", deps.recoverRun);
  }
  return null;
});
