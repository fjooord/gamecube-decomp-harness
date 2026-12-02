import { fromPromise, fromSync, runPromise, tryCatch, type Rejected } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

/** The statuses `GET /api/evidence-reviews?status=` accepts (`all` = every status). */
export const EvidenceReviewStatusFilter = Schema.Literals(["open", "approving", "approved", "rejected", "all"])
export type EvidenceReviewStatusFilter = typeof EvidenceReviewStatusFilter.Type

/**
 * Evidence-review requests (worker-compiler-loop plan 3.1):
 *
 * - `GET /api/evidence-reviews?gameId=&status=open|approving|approved|rejected|all` (default `open`)
 *   -> `{ gameId, reviews }`.
 * - `POST /api/evidence-reviews/decision` `{ gameId, id, revision, decision: "approved"|"rejected", note, decidedBy? }`
 *   (`revision`: the request revision the operator saw; a request changed since then is refused with 409)
 *   -> `{ review, approval, requeue }`. An approval writes the site-bound approval the
 *   steering gate reads and puts the target back on the board; nothing is accepted by it.
 *
 * Errors carry `{ error }` with the status `decide` throws (`status` on the error: 400, 404 or 409).
 */
export interface EvidenceReviewsApiRouteDeps {
  json: JsonResponder;
  listReviews: (params: { url: URL; gameId: string; status: EvidenceReviewStatusFilter }) => unknown;
  decideReview: (body: { gameId: string; id: string; revision: number; decision: "approved" | "rejected"; note: string; decidedBy: string | null; raw: JsonObject }) => Promise<unknown>;
}

function errorStatus(error: unknown): number {
  const status = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  return status === 400 || status === 404 || status === 409 ? status : 500;
}

function isStatusFilter(value: string): value is EvidenceReviewStatusFilter {
  return value === "open" || value === "approving" || value === "approved" || value === "rejected" || value === "all";
}

const errorResponse = (deps: EvidenceReviewsApiRouteDeps) => (error: unknown) =>
  fromSync(() => deps.json({ error: error instanceof Error ? error.message : String(error) }, { status: errorStatus(error) }));

export function handleEvidenceReviewsApiRoute(req: Request, url: URL, deps: EvidenceReviewsApiRouteDeps): Promise<Response | null> {
  return runPromise(handleEvidenceReviewsApiRouteEffect(req, url, deps));
}

export const handleEvidenceReviewsApiRouteEffect = (req: Request, url: URL, deps: EvidenceReviewsApiRouteDeps): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (url.pathname === "/api/evidence-reviews" && req.method === "GET") {
    const gameId = url.searchParams.get("gameId")?.trim() ?? "";
    if (!gameId) return yield* fromSync(() => deps.json({ error: "gameId is required" }, { status: 400 }));
    const status = url.searchParams.get("status")?.trim() || "open";
    if (!isStatusFilter(status)) return yield* fromSync(() => deps.json({ error: `unknown status: ${status}` }, { status: 400 }));
    return yield* tryCatch(
      fromSync(() => deps.json({ gameId, reviews: deps.listReviews({ url, gameId, status }) })),
      errorResponse(deps),
    );
  }
  if (url.pathname === "/api/evidence-reviews/decision" && req.method === "POST") {
    const body = yield* fromPromise(() => req.json().catch(() => ({})) as Promise<JsonObject>);
    const gameId = typeof body.gameId === "string" ? body.gameId.trim() : "";
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!gameId || !id) return yield* fromSync(() => deps.json({ error: "gameId and id are required" }, { status: 400 }));
    const decision = body.decision;
    if (decision !== "approved" && decision !== "rejected") {
      return yield* fromSync(() => deps.json({ error: "decision must be approved or rejected" }, { status: 400 }));
    }
    if (!Number.isInteger(body.revision)) return yield* fromSync(() => deps.json({ error: "revision (the request revision you decided on) is required" }, { status: 400 }));
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (!note) return yield* fromSync(() => deps.json({ error: "a decision needs a note" }, { status: 400 }));
    const decidedBy = typeof body.decidedBy === "string" && body.decidedBy.trim() ? body.decidedBy.trim() : null;
    return yield* tryCatch(
      fromPromise(() => deps.decideReview({ gameId, id, revision: body.revision as number, decision, note, decidedBy, raw: body }))
        .pipe(Effect.flatMap((result) => fromSync(() => deps.json(result)))),
      errorResponse(deps),
    );
  }
  return null;
});
