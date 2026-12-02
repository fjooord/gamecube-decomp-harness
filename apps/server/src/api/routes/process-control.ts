import type { ActionProjection } from "@server/application/dashboard/read-model";
import { fromPromise, fromSync, runPromise, type Rejected } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export interface ProcessControlApiRouteDeps {
  json: JsonResponder;
  processStatus: (stateDir?: string, game?: unknown) => unknown;
  requestPaths: (url: URL, options: { useDefaultGame?: boolean }) => { game?: unknown; stateDir: string };
  runActionProjection: (body: JsonObject, actionId: "run.start") => ActionProjection;
  startManagedProcess: (body: JsonObject) => Promise<Response>;
  stopManaged: (body: JsonObject) => Promise<unknown>;
}

const requestBody = (req: Request): Effect.Effect<JsonObject, Rejected> =>
  fromPromise(() => req.json().catch(() => ({})) as Promise<JsonObject>);

function commandResponse(action: ActionProjection, result: unknown): JsonObject {
  return { ...action, result: result as JsonObject | null };
}

function blockersFromResult(result: unknown): ActionProjection["blocked_by"] | null {
  if (!result || typeof result !== "object") return null;
  const blockedBy = (result as JsonObject).blocked_by;
  return Array.isArray(blockedBy) ? blockedBy as ActionProjection["blocked_by"] : null;
}

const startRun = (body: JsonObject, deps: ProcessControlApiRouteDeps) => Effect.gen(function* () {
  const action = yield* fromSync(() => deps.runActionProjection(body, "run.start"));
  if (!action.enabled) return yield* fromSync(() => deps.json(commandResponse(action, null), { status: 409 }));

  const response = yield* fromPromise(() => deps.startManagedProcess(body));
  const result: unknown = yield* fromPromise(() => response.json().catch(() => null));
  if (!response.ok) {
    const latest = yield* fromSync(() => deps.runActionProjection(body, "run.start"));
    const conflicts = blockersFromResult(result);
    const rejected = conflicts && conflicts.length > 0
      ? { ...action, enabled: false, blocked_by: conflicts }
      : (latest.enabled ? action : latest);
    return yield* fromSync(() => deps.json(commandResponse(rejected, result), { status: response.status }));
  }
  return yield* fromSync(() => deps.json(commandResponse(action, result), { status: response.status }));
});

export function handleProcessControlApiRoute(req: Request, url: URL, deps: ProcessControlApiRouteDeps): Promise<Response | null> {
  return runPromise(handleProcessControlApiRouteEffect(req, url, deps));
}

export const handleProcessControlApiRouteEffect = (req: Request, url: URL, deps: ProcessControlApiRouteDeps): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (url.pathname === "/api/process") {
    const paths = yield* fromSync(() => deps.requestPaths(url, { useDefaultGame: true }));
    return yield* fromSync(() => deps.json(deps.processStatus(paths.stateDir, paths.game)));
  }
  if (req.method !== "POST") return null;
  if (url.pathname === "/api/process/start") return yield* startRun(yield* requestBody(req), deps);
  if (url.pathname === "/api/process/stop") {
    const body = yield* requestBody(req);
    const stopped = yield* fromPromise(() => deps.stopManaged(body));
    return yield* fromSync(() => deps.json(stopped));
  }
  return null;
});
