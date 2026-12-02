import type { ActionProjection } from "@server/application/dashboard/read-model";
import { fromPromise, fromSync, Rejected, runPromise, tryCatch } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

// KnowledgeActionProjection stays a TypeScript type: it intersects `Omit<ActionProjection, "action_id" | "subject_kind" | "confirmation_required">`, which is not a struct of this file.
export type KnowledgeActionProjection = Omit<ActionProjection, "action_id" | "subject_kind" | "confirmation_required"> & {
  action_id: "knowledge.process";
  subject_kind: "game";
  confirmation_required: false;
};

export interface KnowledgeApiRouteDeps {
  action: (body: JsonObject) => KnowledgeActionProjection;
  applyStandardEdit: (edit: unknown, game: unknown) => unknown;
  json: JsonResponder;
  loadStandardsPayload: (game: unknown) => unknown;
  triggerBackgroundKnowledgeProcess: (paths: { game?: unknown; stateDir: string }, body: JsonObject) => Promise<unknown>;
  requestPaths: (url: URL, options: { useDefaultGame?: boolean }) => { game?: unknown; stateDir: string };
}

function commandResponse(action: KnowledgeActionProjection, result: unknown, error?: string): JsonObject {
  return {
    ...action,
    ...(error ? { error } : {}),
    result: result as JsonObject | null,
  };
}

const requestBody = (req: Request): Effect.Effect<JsonObject, Rejected> =>
  fromPromise(() => req.json().catch(() => ({})) as Promise<JsonObject>);

export function handleKnowledgeApiRoute(req: Request, url: URL, deps: KnowledgeApiRouteDeps): Promise<Response | null> {
  return runPromise(handleKnowledgeApiRouteEffect(req, url, deps));
}

export const handleKnowledgeApiRouteEffect = (req: Request, url: URL, deps: KnowledgeApiRouteDeps): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (url.pathname === "/api/knowledge/process") {
    if (req.method !== "POST") return yield* fromSync(() => deps.json({ error: "method not allowed" }, { status: 405 }));
    const body = yield* requestBody(req);
    const action = yield* fromSync(() => deps.action(body));
    if (!action.enabled) return yield* fromSync(() => deps.json(commandResponse(action, null), { status: 409 }));

    const paths = yield* fromSync(() => deps.requestPaths(url, { useDefaultGame: true }));
    return yield* tryCatch(
      fromPromise(() => deps.triggerBackgroundKnowledgeProcess(paths, body))
        .pipe(Effect.flatMap((result) => fromSync(() => deps.json(commandResponse(action, result))))),
      (error) => Effect.gen(function* () {
        // Queue state can change between projection and claim. Recompute the projection so a
        // lease, retry backoff, or drained queue is returned as the blocker.
        const latest = yield* fromSync(() => deps.action(body));
        if (!latest.enabled) {
          return yield* fromSync(() => deps.json(
            commandResponse(latest, null, error instanceof Error ? error.message : String(error)),
            { status: 409 },
          ));
        }
        return yield* new Rejected({ cause: error });
      }),
    );
  }

  if (url.pathname !== "/api/standards") return null;
  const paths = yield* fromSync(() => deps.requestPaths(url, { useDefaultGame: true }));
  if (req.method === "POST") {
    const body = yield* requestBody(req);
    return yield* fromSync(() => deps.json(deps.applyStandardEdit((body.edit ?? {}) as unknown, paths.game ?? null)));
  }
  return yield* fromSync(() => deps.json(deps.loadStandardsPayload(paths.game ?? null)));
});
