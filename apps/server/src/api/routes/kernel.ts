import { fromPromise, fromSync, runPromise, type Rejected } from "@server/core/shared/run";
import { Effect, Schema } from "effect"

type JsonResponder = (data: unknown, init?: ResponseInit) => Response;

export const KernelWorkerTraceRequest = Schema.Struct({
  claimId: Schema.mutableKey(Schema.String),
  epochId: Schema.mutableKey(Schema.String),
  gameId: Schema.mutableKey(Schema.String),
  runId: Schema.mutableKey(Schema.String),
  sessionId: Schema.mutableKey(Schema.String)
})
export type KernelWorkerTraceRequest = typeof KernelWorkerTraceRequest.Type

export interface KernelApiRouteDeps {
  json: JsonResponder;
  kernelReadApiResponse: (req: Request) => Promise<Response>;
  kernelRuntimeRequired: boolean;
  kernelStatus: () => Promise<{ configured?: boolean; error?: unknown } & Record<string, unknown>>;
  kernelTraceJson?: (data: unknown) => Response;
  kernelWorkerTrace: (input: KernelWorkerTraceRequest) => Promise<unknown | null>;
}

export function handleKernelApiRoute(url: URL, deps: KernelApiRouteDeps): Promise<Response | null> {
  return runPromise(handleKernelApiRouteEffect(url, deps));
}

export const handleKernelApiRouteEffect = (url: URL, deps: KernelApiRouteDeps): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (url.pathname === "/api/kernel/status") {
    const status = yield* fromPromise(() => deps.kernelStatus());
    const unavailable = status.configured === false || Boolean(status.error);
    return yield* fromSync(() => deps.json(status, { status: unavailable && deps.kernelRuntimeRequired ? 503 : 200 }));
  }
  if (url.pathname !== "/api/kernel/worker-trace") return null;

  const input = {
    claimId: url.searchParams.get("claimId")?.trim() ?? "",
    epochId: url.searchParams.get("epochId")?.trim() ?? "",
    gameId: url.searchParams.get("gameId")?.trim() ?? "",
    runId: url.searchParams.get("runId")?.trim() ?? "",
    sessionId: url.searchParams.get("sessionId")?.trim() ?? "",
  };
  const missing = Object.entries(input).find(([, value]) => !value)?.[0];
  if (missing) return yield* fromSync(() => deps.json({ error: `Worker trace requires ${missing}` }, { status: 400 }));
  const payload = { trace: yield* fromPromise(() => deps.kernelWorkerTrace(input)) };
  const traceJson = deps.kernelTraceJson;
  return yield* fromSync(() => traceJson ? traceJson(payload) : deps.json(payload));
});

export function handleKernelReadRoute(req: Request, url: URL, deps: Pick<KernelApiRouteDeps, "kernelReadApiResponse">): Promise<Response | null> {
  return runPromise(handleKernelReadRouteEffect(req, url, deps));
}

export const handleKernelReadRouteEffect = (req: Request, url: URL, deps: Pick<KernelApiRouteDeps, "kernelReadApiResponse">): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (url.pathname !== "/kernel" && !url.pathname.startsWith("/kernel/")) return null;
  return yield* fromPromise(() => deps.kernelReadApiResponse(req));
});
