import { fromPromise, fromSync, runPromise, type Rejected } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export interface ValidationApiRouteDeps {
  json: JsonResponder;
  runReportNow: (body: JsonObject) => Promise<unknown>;
}

export function handleValidationApiRoute(req: Request, url: URL, deps: ValidationApiRouteDeps): Promise<Response | null> {
  return runPromise(handleValidationApiRouteEffect(req, url, deps));
}

export const handleValidationApiRouteEffect = (req: Request, url: URL, deps: ValidationApiRouteDeps): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (url.pathname !== "/api/report/run" || req.method !== "POST") return null;
  const body = yield* fromPromise(() => req.json().catch(() => ({})) as Promise<JsonObject>);
  const result = yield* fromPromise(() => deps.runReportNow(body));
  return yield* fromSync(() => deps.json(result));
});
