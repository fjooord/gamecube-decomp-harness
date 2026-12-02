import type {
  SyncActionId,
  SyncActionProjection,
} from "@server/core/harness-runtime/phases/sync/runtime.js";
import { fromPromise, fromSync, Rejected, runPromise, tryCatch } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export interface SyncApiRouteDeps {
  action: (body: JsonObject, actionId: SyncActionId) => SyncActionProjection;
  cancel: (body: JsonObject) => Promise<unknown>;
  json: JsonResponder;
  publish: (body: JsonObject) => Promise<unknown>;
  recover: (body: JsonObject) => Promise<unknown>;
  resolveConflict: (body: JsonObject) => Promise<unknown>;
  start: (body: JsonObject) => Promise<unknown>;
}

const requestBody = (req: Request): Effect.Effect<JsonObject, Rejected> =>
  fromPromise(() => req.json().catch(() => ({})) as Promise<JsonObject>);

function commandResponse(action: SyncActionProjection, result: unknown, error?: string): JsonObject {
  return {
    ...action,
    ...(error ? { error } : {}),
    result: result as JsonObject | null,
  };
}

function routeAction(pathname: string): SyncActionId | null {
  if (pathname === "/api/sync/start") return "sync.start";
  if (pathname === "/api/sync/resolve-conflict") return "sync.resolve_conflict";
  if (pathname === "/api/sync/publish") return "sync.publish";
  if (pathname === "/api/sync/cancel") return "sync.cancel";
  if (pathname === "/api/sync/recover") return "sync.recover";
  return null;
}

export function handleSyncApiRoute(
  req: Request,
  url: URL,
  deps: SyncApiRouteDeps,
): Promise<Response | null> {
  return runPromise(handleSyncApiRouteEffect(req, url, deps));
}

export const handleSyncApiRouteEffect = (
  req: Request,
  url: URL,
  deps: SyncApiRouteDeps,
): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (req.method !== "POST") return null;
  const actionId = routeAction(url.pathname);
  if (!actionId) return null;
  const body = yield* requestBody(req);
  const action = yield* fromSync(() => deps.action(body, actionId));
  if (!action.enabled) return yield* fromSync(() => deps.json(commandResponse(action, null), { status: 409 }));
  if (action.confirmation_required && body.confirmed !== true) {
    return yield* fromSync(() => deps.json(
      commandResponse(action, null, `${actionId} requires operator confirmation`),
      { status: 409 },
    ));
  }

  const execute = actionId === "sync.start"
    ? deps.start
    : actionId === "sync.resolve_conflict"
      ? deps.resolveConflict
      : actionId === "sync.publish"
        ? deps.publish
        : actionId === "sync.cancel"
          ? deps.cancel
          : deps.recover;
  return yield* tryCatch(
    Effect.gen(function* () {
      const result = yield* fromPromise(() => execute(body));
      const sync = result && typeof result === "object"
        ? ((result as JsonObject).sync ?? result) as JsonObject
        : null;
      if (sync?.status === "blocked") {
        const latest = yield* fromSync(() => deps.action(body, actionId));
        return yield* fromSync(() => deps.json(commandResponse(latest, result), { status: 409 }));
      }
      return yield* fromSync(() => deps.json(commandResponse(action, result)));
    }),
    (error) => Effect.gen(function* () {
      const latest = yield* fromSync(() => deps.action(body, actionId));
      if (!latest.enabled) {
        return yield* fromSync(() => deps.json(
          commandResponse(latest, null, error instanceof Error ? error.message : String(error)),
          { status: 409 },
        ));
      }
      return yield* new Rejected({ cause: error });
    }),
  );
});
