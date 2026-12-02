import {
  KERNEL_TRACE_READ_PATHS,
  type KernelTraceSessionDetail,
  type KernelTraceSessionListResponse,
} from "@codecaine-ai/agent-kernel-viewer-core";
import type { AgentViewerDefinition } from "@codecaine-ai/agent-kernel-viewer-ui/effect";
import type { BoundaryStepDetail } from "./boundary-step-detail-types";
import type {
  Dashboard,
  FormState,
  JsonObject,
  GameEventQueryPage,
  GameEventReconstructionPage,
  RunDetails,
  StandardsPayload,
  UiConfig,
  WorkerStateTrace,
} from "./api-types";
import type { EvidenceReviewDecisionBody, EvidenceReviewDecisionResult, EvidenceReviewStatusFilter, EvidenceReviewsPayload } from "./api-types";
import { Data, Effect, Schema } from "effect"
import { fromPromise, type Rejected, runPromise } from "./run";

export const KernelAgentGroup = Schema.Literals(["running", "knowledge", "pr"])
export type KernelAgentGroup = typeof KernelAgentGroup.Type

// KernelAgentDefinition stays a TypeScript type: it uses the imported type AgentViewerDefinition.
export interface KernelAgentDefinition extends AgentViewerDefinition {
  group: KernelAgentGroup;
  renderedTools: string | null;
}

/** Which `previous_attempt` variant the worker sample renders (steering-gated games). */
export const KernelPreviousAttemptVariant = Schema.Literals(["rollback", "unverified_match", "none"])
export type KernelPreviousAttemptVariant = typeof KernelPreviousAttemptVariant.Type

/** Which `compiler_delta` variant the worker sample's steering_probe renders (enforced steering gate). */
export const KernelCompilerDeltaVariant = Schema.Literals(["present", "unavailable", "absent"])
export type KernelCompilerDeltaVariant = typeof KernelCompilerDeltaVariant.Type

// KernelAgentsPayload stays a TypeScript type: it uses KernelAgentDefinition, which stays a TypeScript type.
export interface KernelAgentsPayload {
  generatedAt: string;
  source: "sample";
  /** The selected game's steering gate the worker sample was rendered for. */
  steeringGate?: "off" | "shadow" | "enforce";
  /** The `previous_attempt` variant the server rendered (echo of the `previous_attempt` query, default `rollback`). */
  previousAttempt?: KernelPreviousAttemptVariant;
  /** The `compiler_delta` variant the server rendered (echo of the `compiler_delta` query, default `present`). */
  compilerDelta?: KernelCompilerDeltaVariant;
  agents: KernelAgentDefinition[];
  warnings: string[];
}

// KernelStatusPayload stays a TypeScript type: it uses the imported type JsonObject.
export interface KernelStatusPayload extends JsonObject {
  configured: boolean;
  enabled: boolean;
  required: boolean;
  databaseUrl: string | null;
  kernelId?: string | null;
  piSessionsDir?: string | null;
  readApiPrefix?: string | null;
  error?: string;
}

/** The API answered with an error status. `message` is the server's `error` text, else the status text. */
export class ApiError extends Data.TaggedError("ApiError")<{ readonly message: string }> {}

/** A game event request the client refuses before it is sent. */
export class GameEventRequestError extends Data.TaggedError("GameEventRequestError")<{ readonly message: string }> {}

/** A game event page whose cursor or identity does not follow from the request. */
export class GameEventPageError extends Data.TaggedError("GameEventPageError")<{ readonly message: string }> {}

/**
 * GET (or send `options`) and read the JSON body. The body stays the caller's
 * declared type, unchecked, as before the port: a decode here would make the
 * UI stricter than the server contract it reads today.
 */
export const fetchJsonEffect = <T>(url: string, options?: RequestInit): Effect.Effect<T, ApiError | Rejected> =>
  Effect.gen(function* () {
    const response = yield* fromPromise(() => fetch(url, options));
    const data = (yield* fromPromise(() => response.json())) as JsonObject;
    if (!response.ok) return yield* new ApiError({ message: String(data.error || response.statusText) });
    return data as T;
  });

export function fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
  return runPromise(fetchJsonEffect<T>(url, options));
}

export function dashboardParams(form: Pick<FormState, "gameId" | "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">): URLSearchParams {
  const params = new URLSearchParams();
  if (form.gameId) params.set("gameId", form.gameId);
  if (form.usePathOverrides) {
    params.set("usePathOverrides", "true");
    params.set("repoRoot", form.repoRoot);
    params.set("stateDir", form.stateDir);
    params.set("graphDbPath", form.graphDbPath);
  }
  return params;
}

export function formBody(form: FormState, dashboard: Dashboard | null): JsonObject {
  const run = (dashboard?.status?.run || {}) as JsonObject;
  const body: JsonObject = {
    ...form,
    runId: String(run.id || ""),
  };
  if (!form.usePathOverrides) {
    delete body.repoRoot;
    delete body.stateDir;
    delete body.graphDbPath;
  }
  return body;
}

export function loadConfig(gameId?: string): Promise<UiConfig> {
  return fetchJson<UiConfig>(gameId ? `/api/config?gameId=${encodeURIComponent(gameId)}` : "/api/config");
}

export function fetchDashboard(form: Pick<FormState, "gameId" | "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">): Promise<Dashboard> {
  return fetchJson<Dashboard>(`/api/dashboard?${dashboardParams(form)}`);
}


export const GAME_EVENT_PAGE_SIZE = 50;
export const GAME_EVENT_RECONSTRUCTION_PAGE_SIZE = 50;
const MAX_GAME_EVENT_PAGE_SIZE = 200;

export const GameEventPageRequest = Schema.Struct({
  afterSequence: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  limit: Schema.mutableKey(Schema.optionalKey(Schema.Number))
})
export type GameEventPageRequest = typeof GameEventPageRequest.Type

// GameEventContext stays a TypeScript type: it uses the generic type `Pick<FormState, "gameId">`.
type GameEventContext = Pick<FormState, "gameId">;

const gameEventParams = (form: GameEventContext): Effect.Effect<URLSearchParams, GameEventRequestError> =>
  Effect.gen(function* () {
    const gameId = form.gameId.trim();
    if (!gameId) return yield* new GameEventRequestError({ message: "Game event requests require a gameId" });
    return new URLSearchParams({ gameId });
  });

const validatedGameEventPageRequest = (
  request: GameEventPageRequest,
  defaultLimit: number,
): Effect.Effect<{ afterSequence: number | null; limit: number }, GameEventRequestError> =>
  Effect.gen(function* () {
    const afterSequence = request.afterSequence ?? null;
    const limit = request.limit ?? defaultLimit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_GAME_EVENT_PAGE_SIZE) {
      return yield* new GameEventRequestError({
        message: `Game event page limit must be an integer between 1 and ${MAX_GAME_EVENT_PAGE_SIZE}`,
      });
    }
    if (afterSequence !== null && (!Number.isSafeInteger(afterSequence) || afterSequence < 0)) {
      return yield* new GameEventRequestError({ message: "Game event afterSequence must be a non-negative safe integer" });
    }
    return { afterSequence, limit };
  });

const validateGameEventPageCursor = (
  page: Pick<GameEventQueryPage, "events" | "has_more" | "next_after_sequence">,
  afterSequence: number | null,
): Effect.Effect<void, GameEventPageError> =>
  Effect.gen(function* () {
    const cursor = page.next_after_sequence;
    if (!page.has_more) {
      if (cursor !== null) {
        return yield* new GameEventPageError({ message: "Game event pagination returned a cursor without more events" });
      }
      return;
    }
    const lastSequence = page.events.at(-1)?.sequence;
    if (
      cursor === null ||
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      lastSequence !== cursor ||
      (afterSequence !== null && cursor <= afterSequence)
    ) {
      return yield* new GameEventPageError({ message: "Game event pagination did not provide an advancing next_after_sequence" });
    }
  });

export const fetchGameEventsEffect = (
  form: GameEventContext,
  request: GameEventPageRequest = {},
): Effect.Effect<GameEventQueryPage, GameEventRequestError | GameEventPageError | ApiError | Rejected> =>
  Effect.gen(function* () {
    const { afterSequence, limit } = yield* validatedGameEventPageRequest(
      request,
      GAME_EVENT_PAGE_SIZE,
    );
    const params = yield* gameEventParams(form);
    params.set("limit", String(limit));
    if (afterSequence !== null) params.set("after_sequence", String(afterSequence));
    const page = yield* fetchJsonEffect<GameEventQueryPage>(`/api/events?${params}`);
    yield* validateGameEventPageCursor(page, afterSequence);
    return page;
  });

export function fetchGameEvents(
  form: GameEventContext,
  request: GameEventPageRequest = {},
): Promise<GameEventQueryPage> {
  return runPromise(fetchGameEventsEffect(form, request));
}

export const fetchGameEventReconstructionEffect = (
  form: GameEventContext,
  correlationId: string,
  request: GameEventPageRequest = {},
): Effect.Effect<GameEventReconstructionPage, GameEventRequestError | GameEventPageError | ApiError | Rejected> =>
  Effect.gen(function* () {
    const requestedCorrelationId = correlationId.trim();
    if (!requestedCorrelationId) {
      return yield* new GameEventRequestError({ message: "Game event reconstruction requires a correlationId" });
    }
    const { afterSequence, limit } = yield* validatedGameEventPageRequest(
      request,
      GAME_EVENT_RECONSTRUCTION_PAGE_SIZE,
    );
    const params = yield* gameEventParams(form);
    params.set("correlation_id", requestedCorrelationId);
    params.set("limit", String(limit));
    if (afterSequence !== null) params.set("after_sequence", String(afterSequence));
    const page = yield* fetchJsonEffect<GameEventReconstructionPage>(
      `/api/events/reconstruct?${params}`,
    );
    yield* validateGameEventPageCursor(page, afterSequence);
    if (
      page.game_id !== form.gameId.trim() ||
      page.correlation_id !== requestedCorrelationId
    ) {
      return yield* new GameEventPageError({ message: "Game event reconstruction returned mismatched game or correlation identity" });
    }
    return page;
  });

export function fetchGameEventReconstruction(
  form: GameEventContext,
  correlationId: string,
  request: GameEventPageRequest = {},
): Promise<GameEventReconstructionPage> {
  return runPromise(fetchGameEventReconstructionEffect(form, correlationId, request));
}

export function fetchRunDetails(form: Pick<FormState, "gameId" | "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">, runId: string): Promise<RunDetails> {
  return fetchJson<RunDetails>(`/api/run/details?${new URLSearchParams({ ...Object.fromEntries(dashboardParams(form)), runId })}`);
}

export function fetchWorkerStateTrace(
  form: Pick<FormState, "gameId" | "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">,
  runId: string,
  workerStateId: string,
): Promise<WorkerStateTrace> {
  return fetchJson<WorkerStateTrace>(`/api/run/worker-state-trace?${new URLSearchParams({ ...Object.fromEntries(dashboardParams(form)), runId, workerStateId })}`);
}

export function fetchBoundaryStepDetail(
  form: Pick<FormState, "gameId" | "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">,
  runId: string,
  epochId: string,
  attempt: number,
  step: string,
): Promise<BoundaryStepDetail> {
  return fetchJson<BoundaryStepDetail>(`/api/run/boundary-step-detail?${new URLSearchParams({
    ...Object.fromEntries(dashboardParams(form)),
    runId,
    epochId,
    attempt: String(attempt),
    step,
  })}`);
}

export function postJson<T>(url: string, body: JsonObject): Promise<T> {
  return fetchJson<T>(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function fetchStandards(form: Pick<FormState, "gameId" | "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">): Promise<StandardsPayload> {
  return fetchJson<StandardsPayload>(`/api/standards?${dashboardParams(form)}`);
}

export function fetchKernelStatus(): Promise<KernelStatusPayload> {
  return fetchJson<KernelStatusPayload>("/api/kernel/status");
}

export function fetchKernelAgents(
  form: Pick<FormState, "gameId" | "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">,
  options?: { target?: string; previousAttempt?: KernelPreviousAttemptVariant; compilerDelta?: KernelCompilerDeltaVariant },
): Promise<KernelAgentsPayload> {
  const params = dashboardParams(form);
  if (options?.target) params.set("target", options.target);
  if (options?.previousAttempt) params.set("previous_attempt", options.previousAttempt);
  if (options?.compilerDelta) params.set("compiler_delta", options.compilerDelta);
  return fetchJson<KernelAgentsPayload>(`/api/kernel/agents?${params}`);
}

export function fetchKernelTraceSessions(): Promise<KernelTraceSessionListResponse> {
  return fetchJson<KernelTraceSessionListResponse>(KERNEL_TRACE_READ_PATHS.listTraceSessions);
}

export function fetchKernelTraceSessionDetail(traceSessionId: string): Promise<KernelTraceSessionDetail> {
  return fetchJson<KernelTraceSessionDetail>(KERNEL_TRACE_READ_PATHS.traceSessionDetail(traceSessionId));
}

export function fetchKernelContainerTrace(containerId: string): Promise<KernelTraceSessionDetail> {
  return fetchJson<KernelTraceSessionDetail>(KERNEL_TRACE_READ_PATHS.containerTrace(containerId));
}

export const KernelWorkerTraceIdentity = Schema.Struct({
  claimId: Schema.mutableKey(Schema.String),
  epochId: Schema.mutableKey(Schema.String),
  gameId: Schema.mutableKey(Schema.String),
  runId: Schema.mutableKey(Schema.String),
  sessionId: Schema.mutableKey(Schema.String)
})
export type KernelWorkerTraceIdentity = typeof KernelWorkerTraceIdentity.Type

const kernelWorkerTraceRequests = new Map<string, Promise<KernelTraceSessionDetail | null>>();

export function fetchKernelWorkerTrace(identity: KernelWorkerTraceIdentity): Promise<KernelTraceSessionDetail | null> {
  const params = new URLSearchParams({
    claimId: identity.claimId,
    epochId: identity.epochId,
    gameId: identity.gameId,
    runId: identity.runId,
    sessionId: identity.sessionId,
  });
  const key = params.toString();
  const pending = kernelWorkerTraceRequests.get(key);
  if (pending) return pending;

  // The request leaves the map when it settles either way; the fetch settles after the map holds it.
  const request = runPromise(
    fetchJsonEffect<{ trace: KernelTraceSessionDetail | null }>(`/api/kernel/worker-trace?${params}`).pipe(
      Effect.map((response) => response.trace),
      Effect.ensuring(Effect.sync(() => kernelWorkerTraceRequests.delete(key))),
    ),
  );
  kernelWorkerTraceRequests.set(key, request);
  return request;
}

export function saveStandard(form: Pick<FormState, "gameId" | "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">, edit: JsonObject): Promise<{ ok: boolean; errors?: string[]; savedId?: string }> {
  return postJson(`/api/standards?${dashboardParams(form)}`, { edit });
}

export function fetchEvidenceReviews(
  form: Pick<FormState, "gameId" | "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">,
  status: EvidenceReviewStatusFilter = "open",
): Promise<EvidenceReviewsPayload> {
  const params = dashboardParams(form);
  params.set("status", status);
  return fetchJson<EvidenceReviewsPayload>(`/api/evidence-reviews?${params}`);
}

/** The decision body plus the active path overrides, so override mode decides in the same state dir the list came from. */
export function evidenceReviewDecisionPayload(
  form: Pick<FormState, "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">,
  body: EvidenceReviewDecisionBody,
): JsonObject {
  const overrides = form.usePathOverrides
    ? { usePathOverrides: true, repoRoot: form.repoRoot, stateDir: form.stateDir, graphDbPath: form.graphDbPath }
    : {};
  return { ...body, ...overrides };
}

export function postEvidenceReviewDecision(
  form: Pick<FormState, "usePathOverrides" | "repoRoot" | "stateDir" | "graphDbPath">,
  body: EvidenceReviewDecisionBody,
): Promise<EvidenceReviewDecisionResult> {
  return postJson<EvidenceReviewDecisionResult>("/api/evidence-reviews/decision", evidenceReviewDecisionPayload(form, body));
}
