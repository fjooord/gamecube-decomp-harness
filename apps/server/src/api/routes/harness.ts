import type { StateStore } from "@server/core/harness-runtime/run-state";
import { getRunEffect } from "@server/core/harness-runtime/run-state/runs.js";
import { getHarnessState, getHarnessStateEffect, getHarnessTimeline, requestHarnessExecution, transitionHarnessStateEffect, type HarnessState } from "@server/core/harness-state/state.js";
import { getDispatchStateEffect } from "@server/core/harness-state/lease.js";
import { withLiveUpstreamDrift, type UpstreamDrift } from "@server/core/harness-state/upstream-drift.js";
import { runningProcessConfigurationConflicts } from "@server/core/harness-runtime/phases/running/process-command.js";
import { retireHarnessRunEffect } from "@server/core/harness-runtime/phases/running/retire-run.js";
import { fromPromise, fromSync, runPromise, tryCatch, type Rejected } from "@server/core/shared/run";
import { Data, Effect, Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
type JsonObject = typeof JsonObject.Type
/** The run the harness points at is not the one initialization returned, or not this game's. */
export class HarnessRunMismatchError extends Data.TaggedError("HarnessRunMismatchError")<{ readonly message: string }> {}

export interface HarnessControlDeps {
  openStore: (body: JsonObject) => StateStore;
  initializeRun: (body: JsonObject) => Promise<string>;
  startRun: (body: JsonObject) => Promise<Response>;
  resumeRun: (body: JsonObject) => unknown;
  processActive: (stateDir: string) => boolean;
  /** Local-ref observation of upstream drift for the status payload; no fetch, no state mutation. */
  observeUpstreamDrift?: (harness: HarnessState) => UpstreamDrift | null;
}
const starting = new Set<string>();
const runSettingKeys = ["maxWorkers", "sandboxProfile", "provider", "model", "thinkingLevel", "agentTimeoutSeconds", "dryRunAgents", "goalKind", "goalValue", "epochTargetCap", "workerConfigureCommand", "epochConfigureCommand"];
function runSettings(body: JsonObject): JsonObject {
  return Object.fromEntries(runSettingKeys.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
}
/** Settings that disagree with the attached Run's immutable snapshot; checked before any intent or lease. */
const runSettingConflicts = (store: StateStore, runId: string | null, body: JsonObject) => Effect.gen(function* () {
  const run = runId ? yield* getRunEffect(store, runId) : null;
  return run?.inputs ? runningProcessConfigurationConflicts(body, run.inputs, run.id) : [];
});
function conflictResponse(harness: HarnessState, conflicts: ReturnType<typeof runningProcessConfigurationConflicts>): Response {
  return Response.json({
    harness, outcome: "blocked",
    error: `Run settings conflict with the attached Run's immutable configuration: ${conflicts.map((conflict) => conflict.field).join(", ")}. Retire the Run to start one with new settings.`,
    blockers: conflicts.map((conflict) => conflict.blocker),
    conflicts: conflicts.map(({ blocker: _blocker, ...conflict }) => conflict),
  }, { status: 409 });
}

/** A failed harness command answers 409 with its message, as the catch blocks did. */
const conflict = (error: unknown): Effect.Effect<Response> =>
  Effect.sync(() => Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 }));

/** Open the caller's store, run `use`, and close the store after it, as each `finally` did. */
const withStore = <A, E>(deps: HarnessControlDeps, body: JsonObject, use: (store: StateStore) => Effect.Effect<A, E>) =>
  fromSync(() => deps.openStore(body)).pipe(
    Effect.flatMap((store) => use(store).pipe(Effect.ensuring(Effect.sync(() => store.db.close())))),
  );

/** Desired state persists before process work; retries reconcile the existing run. */
export function handleHarnessApiRoute(req: Request, url: URL, deps: HarnessControlDeps): Promise<Response | null> {
  return runPromise(handleHarnessApiRouteEffect(req, url, deps));
}

export const handleHarnessApiRouteEffect = (req: Request, url: URL, deps: HarnessControlDeps): Effect.Effect<Response | null, Rejected> => Effect.gen(function* () {
  if (req.method === "GET" && ["/api/harness", "/api/harness/timeline"].includes(url.pathname)) {
    const gameId = url.searchParams.get("gameId")?.trim();
    const after = Number(url.searchParams.get("after") ?? 0);
    if (!gameId || !Number.isSafeInteger(after) || after < 0) return Response.json({ error: "gameId and a nonnegative after cursor are required" }, { status: 400 });
    return yield* tryCatch(withStore(deps, { gameId }, (store) => Effect.gen(function* () {
      const harness = yield* getHarnessStateEffect(store.db, gameId);
      if (!harness) return Response.json({ error: "Harness is not initialized" }, { status: 404 });
      const observe = deps.observeUpstreamDrift;
      const live = observe ? withLiveUpstreamDrift(harness, yield* fromSync(() => observe(harness))) : harness;
      const timeline = yield* fromSync(() => getHarnessTimeline(store.db, gameId, { after, limit: 100 }));
      return Response.json({ harness: live, timeline });
    })), conflict);
  }
  if (req.method === "POST" && url.pathname === "/api/harness/retire-run") return yield* retireRunRoute(req, deps);
  if (req.method !== "POST" || !["/api/harness/run", "/api/harness/pause"].includes(url.pathname)) return null;
  const body = yield* fromPromise(() => req.json().catch(() => null) as Promise<JsonObject | null>);
  if (!body || typeof body.gameId !== "string" || !body.gameId.trim() || typeof body.commandId !== "string" || !body.commandId.trim() || !Number.isInteger(body.expectedRevision) || Number(body.expectedRevision) < 0) {
    return Response.json({ error: "gameId, commandId, and expectedRevision are required" }, { status: 400 });
  }
  const gameId = body.gameId;
  const commandId = body.commandId;
  const desired = url.pathname.endsWith("/pause") ? "paused" : "run";
  // The store closes before the reconcile opens its own, and a reconcile answer is not caught here, as before.
  const outcome = yield* tryCatch(withStore(deps, body, (store) => Effect.gen(function* () {
    const before = yield* getHarnessStateEffect(store.db, gameId);
    if (!before) return Response.json({ error: "Initial Sync must initialize this game first" }, { status: 409 });
    if (desired === "run") {
      const conflicts = yield* runSettingConflicts(store, before.history.run_id, body);
      if (conflicts.length) return conflictResponse(before, conflicts);
    }
    yield* fromSync(() => requestHarnessExecution(store.db, {
      gameId, commandId, expectedRevision: Number(body.expectedRevision), desired,
      ...(desired === "run" ? { boundary: { evidence: { requested_run_settings: runSettings(body) } } } : {}),
    }));
    if (desired === "paused") {
      const harness = yield* fromSync(() => getHarnessState(store.db, gameId));
      const active = yield* fromSync(() => deps.processActive(store.stateDir));
      return Response.json({ harness, outcome: active ? "draining" : "paused" }, { status: 202 });
    }
    return "reconcile" as const;
  })), conflict);
  if (outcome === "reconcile") return yield* reconcileDesiredHarnessRunEffect(body, deps);
  return outcome;
});

/** Reconcile persisted intent after readiness, Sync completion, or server restart. */
export function reconcileDesiredHarnessRun(body: JsonObject, deps: HarnessControlDeps): Promise<Response> {
  return runPromise(reconcileDesiredHarnessRunEffect(body, deps));
}

export const reconcileDesiredHarnessRunEffect = (requestBody: JsonObject, deps: HarnessControlDeps): Effect.Effect<Response> => Effect.suspend(() => {
  let store: StateStore | undefined;
  let startKey: string | null = null;
  let body = requestBody;
  const gameId = String(body.gameId);
  return tryCatch(Effect.gen(function* () {
    const opened = yield* fromSync(() => deps.openStore(body));
    store = opened;
    const initial = yield* getHarnessStateEffect(opened.db, gameId);
    if (!initial) return Response.json({ outcome: "uninitialized" });
    const read = () => getHarnessState(opened.db, gameId)!;
    if (initial.execution.desired !== "run") return Response.json({ harness: initial, outcome: "paused" });
    const intent = yield* fromSync(() => opened.db.query("SELECT command_id, payload_json FROM harness_timeline_entries WHERE game_id = ? AND kind = 'resumed' ORDER BY id DESC LIMIT 1").get(gameId) as { command_id: string; payload_json: string } | null);
    const persistedSettings = intent ? yield* fromSync(() => JSON.parse(intent.payload_json).evidence?.requested_run_settings ?? {}) : {};
    body = { ...runSettings(persistedSettings), ...body, commandId: body.commandId ?? `reconcile:${initial.identity.harness_id}:${initial.identity.revision}` };
    const blockers = yield* fromSync(() => {
      const found = [...read().execution.blockers, ...Object.entries(read().readiness).filter(([, value]) => value !== "ready").map(([gate, value]) => ({ code: "harness_not_ready", message: `${gate} is ${value}` }))];
      if (!read().source.head) found.push({ code: "harness_head_missing", message: "Initial Sync has not accepted a head" });
      if (read().execution.status === "blocked") found.push({ code: "harness_blocked", message: "Recovery must clear the blocked harness status" });
      return found;
    });
    if (blockers.length) return Response.json({ harness: yield* fromSync(read), outcome: "blocked", blockers }, { status: 202 });
    const lease = yield* getDispatchStateEffect(opened, gameId);
    if ((yield* fromSync(read)).execution.workflow === "sync" || lease?.active_workflow?.kind === "sync" || lease?.queued_dispatch_requests.some((request) => request.kind === "sync")) {
      return Response.json({ harness: yield* fromSync(read), outcome: "waiting_for_sync" }, { status: 202 });
    }
    if (yield* fromSync(() => deps.processActive(opened.stateDir))) return Response.json({ harness: yield* fromSync(read), outcome: "already_running" });
    const key = `${opened.stateDir}:${gameId}`;
    if (starting.has(key)) return Response.json({ harness: yield* fromSync(read), outcome: "starting" }, { status: 202 });
    startKey = key;
    starting.add(key);
    let runId = (yield* fromSync(read)).history.run_id;
    const attachedRunId = runId;
    if (!runId) {
      const initializeBody = { ...body, commandId: `${intent?.command_id ?? body.commandId}:initialize` };
      const initialized = yield* fromPromise(() => deps.initializeRun(initializeBody));
      runId = initialized;
      const current = yield* fromSync(read);
      if (current.history.run_id && current.history.run_id !== initialized) return yield* new HarnessRunMismatchError({ message: "Run initialization returned a different harness run" });
      if (!current.history.run_id) yield* transitionHarnessStateEffect(opened.db, { gameId, expectedRevision: current.identity.revision, commandId: `${body.commandId}:attach-run`, patch: { history: { run_id: initialized } } });
    }
    // A pause can arrive while the CLI prepares the immutable run inputs.
    if ((yield* fromSync(read)).execution.desired === "paused") return Response.json({ harness: yield* fromSync(read), outcome: "paused" }, { status: 202 });
    const current = yield* fromSync(read);
    const currentLease = yield* getDispatchStateEffect(opened, gameId);
    if (current.execution.status === "blocked" || current.execution.blockers.length || !current.source.head || Object.values(current.readiness).some((gate) => gate !== "ready")) {
      return Response.json({ harness: current, outcome: "blocked" }, { status: 202 });
    }
    if (current.execution.workflow === "sync" || currentLease?.active_workflow?.kind === "sync" || currentLease?.queued_dispatch_requests.some((request) => request.kind === "sync")) {
      return Response.json({ harness: current, outcome: "waiting_for_sync" }, { status: 202 });
    }
    const run = yield* getRunEffect(opened, runId);
    if (!run || run.gameId !== gameId) return yield* new HarnessRunMismatchError({ message: "The harness run does not belong to this game" });
    if (!["ready", "active", "paused"].includes(run.status)) return Response.json({ harness: yield* fromSync(read), outcome: "recovery_required" }, { status: 202 });
    // An existing Run keeps its immutable settings; refuse before resume takes the lease.
    const conflicts = yield* runSettingConflicts(opened, attachedRunId, body);
    if (conflicts.length) return conflictResponse(yield* fromSync(read), conflicts);
    const runBody = { ...body, runId, commandId: `${body.commandId}:start` };
    if (run.status === "paused") yield* fromPromise(() => deps.resumeRun(runBody));
    const response = yield* fromPromise(() => deps.startRun(runBody));
    const process: unknown = yield* fromPromise(() => response.json().catch(() => null));
    return Response.json({ harness: yield* fromSync(read), outcome: response.ok ? "running" : "blocked", process }, { status: response.status });
  }), conflict).pipe(Effect.ensuring(Effect.sync(() => {
    if (startKey) starting.delete(startKey);
    store?.db.close();
  })));
});

/** Operator command: detach a settled Run so the next Run request creates a fresh one. */
const retireRunRoute = (req: Request, deps: HarnessControlDeps): Effect.Effect<Response, Rejected> => Effect.gen(function* () {
  const body = yield* fromPromise(() => req.json().catch(() => null) as Promise<JsonObject | null>);
  if (!body || typeof body.gameId !== "string" || !body.gameId.trim() || typeof body.commandId !== "string" || !body.commandId.trim()
    || !Number.isInteger(body.expectedRevision) || typeof body.runId !== "string" || !body.runId.trim() || typeof body.reason !== "string" || !body.reason.trim()) {
    return Response.json({ error: "gameId, commandId, expectedRevision, runId, and reason are required" }, { status: 400 });
  }
  if (body.confirmed !== true) return Response.json({ error: "harness.retire_run requires operator confirmation" }, { status: 409 });
  const { gameId, runId, commandId, reason } = body;
  return yield* tryCatch(withStore(deps, body, (store) => Effect.gen(function* () {
    const processActive = yield* fromSync(() => deps.processActive(store.stateDir));
    const result = yield* retireHarnessRunEffect({
      store, gameId, runId, expectedRevision: Number(body.expectedRevision),
      commandId, reason, processActive,
    });
    return Response.json({ harness: result.harness, run: result.run, outcome: "retired" });
  })), conflict);
});
