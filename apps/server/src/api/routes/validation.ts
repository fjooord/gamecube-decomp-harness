import { Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export interface ValidationApiRouteDeps {
  json: JsonResponder;
  runReportNow: (body: JsonObject) => Promise<unknown>;
}

// TODO(port:A-FN): handleValidationApiRoute: it returns `deps.json(await deps.runReportNow(body))`, which may be a Promise
export async function handleValidationApiRoute(req: Request, url: URL, deps: ValidationApiRouteDeps): Promise<Response | null> {
  if (url.pathname !== "/api/report/run" || req.method !== "POST") return null;
  const body = (await req.json().catch(() => ({}))) as JsonObject;
  return deps.json(await deps.runReportNow(body));
}
