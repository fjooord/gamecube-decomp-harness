import { Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export interface HandoffApiRouteDeps {
  checkpointRun: (body: JsonObject) => Promise<unknown>;
  createSavePoint: (body: JsonObject) => Promise<unknown>;
  json: JsonResponder;
}

// TODO(port:A-FN): requestBody: convertible: no await or throw in try, no runner in reach, no returned Promise
async function requestBody(req: Request): Promise<JsonObject> {
  return (await req.json().catch(() => ({}))) as JsonObject;
}

// TODO(port:A-FN): handleHandoffApiRoute: it returns `deps.json(await deps.checkpointRun(await body...`, which may be a Promise
export async function handleHandoffApiRoute(req: Request, url: URL, deps: HandoffApiRouteDeps): Promise<Response | null> {
  if (req.method !== "POST") return null;
  const body = () => requestBody(req);
  if (url.pathname === "/api/run/checkpoint") return deps.json(await deps.checkpointRun(await body()));
  if (url.pathname === "/api/save-point") return deps.json(await deps.createSavePoint(await body()));
  return null;
}
