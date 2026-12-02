import { fromPromise, fromSync, runPromise, type Rejected } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export interface HandoffApiRouteDeps {
  checkpointRun: (body: JsonObject) => Promise<unknown>;
  createSavePoint: (body: JsonObject) => Promise<unknown>;
  json: JsonResponder;
}

const requestBody = (req: Request): Effect.Effect<JsonObject, Rejected> =>
  fromPromise(() => req.json().catch(() => ({})) as Promise<JsonObject>);

export function handleHandoffApiRoute(req: Request, url: URL, deps: HandoffApiRouteDeps): Promise<Response | null> {
  return runPromise(handleHandoffApiRouteEffect(req, url, deps));
}

export const handleHandoffApiRouteEffect = (req: Request, url: URL, deps: HandoffApiRouteDeps): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (req.method !== "POST") return null;
  if (url.pathname === "/api/run/checkpoint") {
    const body = yield* requestBody(req);
    const result = yield* fromPromise(() => deps.checkpointRun(body));
    return yield* fromSync(() => deps.json(result));
  }
  if (url.pathname === "/api/save-point") {
    const body = yield* requestBody(req);
    const result = yield* fromPromise(() => deps.createSavePoint(body));
    return yield* fromSync(() => deps.json(result));
  }
  return null;
});
