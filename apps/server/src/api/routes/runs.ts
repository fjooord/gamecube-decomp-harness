import type { ActionProjection } from "@server/application/dashboard/read-model";
import { isDesiredWorkerCount, MAX_DESIRED_WORKERS } from "@server/core/harness-runtime/run-state";
import { Schema } from "effect"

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

// TODO(port:A-FN): requestBody: convertible: no await or throw in try, no runner in reach, no returned Promise
async function requestBody(req: Request): Promise<JsonObject> {
  return (await req.json().catch(() => ({}))) as JsonObject;
}

function commandResponse(action: ActionProjection, result: unknown, error?: string): JsonObject {
  return {
    ...action,
    ...(error ? { error } : {}),
    result: result as JsonObject | null,
  };
}

// TODO(port:A-FN): runCommand: it returns `deps.json(commandResponse(action, null), { st...`, which may be a Promise
async function runCommand(
  deps: RunsApiRouteDeps,
  body: JsonObject,
  actionId: RunActionId,
  execute: (body: JsonObject) => Promise<unknown> | unknown,
): Promise<Response> {
  const action = deps.runActionProjection(body, actionId);
  if (!action.enabled) return deps.json(commandResponse(action, null), { status: 409 });
  if (action.confirmation_required && body.confirmed !== true) {
    return deps.json(commandResponse(action, null, `${actionId} requires operator confirmation`), { status: 409 });
  }

  try {
    return deps.json(commandResponse(action, await execute(body)));
  } catch (error) {
    // A command can lose a status or lease race after the initial projection.
    // Recompute so those failures use the same blocker decision as the UI.
    const latest = deps.runActionProjection(body, actionId);
    if (!latest.enabled) {
      return deps.json(
        commandResponse(latest, null, error instanceof Error ? error.message : String(error)),
        { status: 409 },
      );
    }
    throw error;
  }
}

// TODO(port:A-FN): handleRunsApiRoute: it returns `deps.json({ error: "run.force_release_lease r...`, which may be a Promise
export async function handleRunsApiRoute(req: Request, url: URL, deps: RunsApiRouteDeps): Promise<Response | null> {
  if (req.method !== "POST") return null;
  if (url.pathname === "/api/run/force-release-lease") {
    const body = await requestBody(req);
    if (typeof body.gameId !== "string" || !body.gameId.trim()) {
      return deps.json({ error: "run.force_release_lease requires gameId" }, { status: 400 });
    }
    if (body.confirmed !== true) {
      return deps.json({ error: "run.force_release_lease requires operator confirmation" }, { status: 409 });
    }
    try {
      return deps.json(await deps.forceReleaseLease(body));
    } catch (error) {
      return deps.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 });
    }
  }
  if (url.pathname === "/api/run/desired-workers") {
    const body = await requestBody(req);
    if (typeof body.gameId !== "string" || !body.gameId.trim()) {
      return deps.json({ error: "run.desired_workers requires gameId" }, { status: 400 });
    }
    if (!isDesiredWorkerCount(body.workers)) {
      return deps.json({ error: `workers must be an integer from 1 to ${MAX_DESIRED_WORKERS}` }, { status: 400 });
    }
    try {
      return deps.json(deps.setDesiredWorkers(body));
    } catch (error) {
      return deps.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 });
    }
  }
  if (url.pathname === "/api/run/resume") {
    const body = await requestBody(req);
    return runCommand(deps, body, "run.resume", deps.resumeRun);
  }
  if (url.pathname === "/api/run/hard-stop") {
    const body = await requestBody(req);
    return runCommand(deps, body, "run.hard_stop", deps.hardStopRun);
  }
  if (url.pathname === "/api/run/cancel") {
    const body = await requestBody(req);
    return runCommand(deps, body, "run.cancel", deps.cancelRun);
  }
  if (url.pathname === "/api/run/recover") {
    const body = await requestBody(req);
    return runCommand(deps, body, "run.recover", deps.recoverRun);
  }
  return null;
}
