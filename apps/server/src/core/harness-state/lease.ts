import { createHash, randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { now as currentTime, type StateStore } from "@server/core/orchestrator-state";
import {
  appendGameEvent,
  eventSpan,
  newSpanId,
  type JsonObject,
  type JsonValue,
  type GameEventInput,
} from "./events.js";
import type {
  Blocker,
  CancelDispatchRequestInput,
  DispatchLease,
  DispatchRecoveryResult,
  DispatchHandoffRequest,
  HeartbeatDispatchInput,
  InitializeDispatchStateInput,
  DispatchState,
  QueuedDispatchRequest,
  RecoverDispatchInput,
  ReleaseDispatchInput,
  ReleaseDispatchResult,
  RequestDispatchDecision,
  RequestDispatchInput,
  TransitionContext,
} from "./types.js";
import { Data, Effect, Result, Schema } from "effect"
import { type Rejected, runSync } from "@server/core/shared/run"
import { invariant } from "@server/core/shared/invariant"
import { fromResultSync, transact } from "./transact.js";

const DispatchStateRow = Schema.Struct({
  game_id: Schema.mutableKey(Schema.String),
  revision: Schema.mutableKey(Schema.Number),
  active_workflow_json: Schema.mutableKey(Schema.NullOr(Schema.String)),
  queued_requests_json: Schema.mutableKey(Schema.String),
  blockers_json: Schema.mutableKey(Schema.String),
  trace_id: Schema.mutableKey(Schema.String),
  caused_by_event_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  created_at: Schema.mutableKey(Schema.String),
  updated_at: Schema.mutableKey(Schema.String)
})
type DispatchStateRow = typeof DispatchStateRow.Type

type StatePatch = {
  activeWorkflow: DispatchLease | null;
  queuedRequests?: QueuedDispatchRequest[];
};

/** Dispatch heartbeats older than this require operator-confirmed recovery. */
export const STALE_DISPATCH_LEASE_MS = 15 * 60 * 1000;

/** The lease a caller holds is not the game's current dispatch lease. */
export class StaleLeaseError extends Data.TaggedError("StaleLeaseError")<{
  readonly message: string;
  readonly requestedLeaseId: string;
  readonly currentLeaseId: string | null;
}> {}

const staleLease = (requestedLeaseId: string, currentLeaseId: string | null) => new StaleLeaseError({
  message: currentLeaseId
    ? `Dispatch lease ${requestedLeaseId} is stale; current lease is ${currentLeaseId}`
    : `Dispatch lease ${requestedLeaseId} is stale; no dispatch lease is active`,
  requestedLeaseId,
  currentLeaseId,
});

/** The current dispatch lease is acquiring, blocked or releasing, so it cannot start new work. */
export class DispatchLeaseNotActiveError extends Data.TaggedError("DispatchLeaseNotActiveError")<{
  readonly message: string;
  readonly leaseId: string;
  readonly status: DispatchLease["status"];
}> {}

/** A dispatch command was refused: missing or ambiguous state, a mismatched game, workflow or handoff, or bad provenance. */
export class DispatchStateError extends Data.TaggedError("DispatchStateError")<{ readonly message: string; readonly cause?: unknown }> {}

const dispatchError = (message: string) => Result.fail(new DispatchStateError({ message }));

function parseJson<T>(value: string | null, fallback: T, label: string): Result.Result<T, DispatchStateError> {
  if (value === null || value.trim() === "") return Result.succeed(fallback);
  return Result.try({
    try: () => JSON.parse(value) as T,
    catch: (cause) => new DispatchStateError({ message: `Invalid ${label} JSON in dispatch_state`, cause }),
  });
}

const rowToDispatchState = (row: DispatchStateRow) => Result.gen(function* () {
  const state: DispatchState = {
    game_id: row.game_id,
    revision: Number(row.revision),
    active_workflow: yield* parseJson<DispatchLease | null>(row.active_workflow_json, null, "active_workflow"),
    queued_dispatch_requests: yield* parseJson<QueuedDispatchRequest[]>(row.queued_requests_json, [], "queued_requests"),
    blockers: yield* parseJson<Blocker[]>(row.blockers_json, [], "blockers"),
    trace_id: row.trace_id,
    caused_by_event_id: row.caused_by_event_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  return state;
});

function selectRows(db: Database, gameId?: string): DispatchStateRow[] {
  const rows = (gameId
    ? db.query("SELECT * FROM dispatch_state WHERE game_id = ?").all(gameId)
    : db.query("SELECT * FROM dispatch_state ORDER BY game_id ASC LIMIT 2").all()) as DispatchStateRow[];
  return rows;
}

/** The one game's dispatch state, or null when none is initialized; a SQLite failure throws. */
function readState(store: StateStore, gameId?: string): Result.Result<DispatchState | null, DispatchStateError> {
  const [row, ...more] = selectRows(store.db, gameId);
  if (row === undefined) return Result.succeed(null);
  if (!gameId && more.length > 0) {
    return dispatchError("Game id is required when a state database contains more than one game");
  }
  return rowToDispatchState(row);
}

const requireState = (store: StateStore, gameId?: string) => Result.gen(function* () {
  const state = yield* readState(store, gameId);
  if (!state) {
    return yield* dispatchError(gameId ? `Game state is not initialized for ${gameId}` : "Game state is not initialized");
  }
  return state;
});

export const getDispatchStateEffect = (store: StateStore, gameId?: string): Effect.Effect<DispatchState | null, DispatchStateError | Rejected> =>
  fromResultSync(() => readState(store, gameId));

export function getDispatchState(store: StateStore, gameId?: string): DispatchState | null {
  return runSync(getDispatchStateEffect(store, gameId));
}

export function initializeDispatchState(store: StateStore, input: InitializeDispatchStateInput): DispatchState {
  return runSync(initializeDispatchStateEffect(store, input));
}

export const initializeDispatchStateEffect = (store: StateStore, input: InitializeDispatchStateInput): Effect.Effect<DispatchState, DispatchStateError | Rejected> => fromResultSync(() => {
  const at = input.now ?? currentTime();
  store.db
    .query(
      `
        INSERT INTO dispatch_state (
          game_id, revision, active_workflow_json, queued_requests_json,
          blockers_json, trace_id, caused_by_event_id, created_at, updated_at
        )
        VALUES (?, 0, NULL, '[]', '[]', ?, NULL, ?, ?)
        ON CONFLICT(game_id) DO NOTHING
      `,
    )
    .run(input.gameId, input.traceId, at, at);
  return requireState(store, input.gameId);
});

export const initDispatchState = initializeDispatchState;

function leaseId(): string {
  return `lease-${randomBytes(16).toString("hex")}`;
}

function contextValues(state: DispatchState, context: TransitionContext, at: string, traceId: string) {
  return {
    correlationId: context.correlationId,
    ...eventSpan(context.spanId),
    occurredAt: at,
    gameId: state.game_id,
    traceId,
    actor: context.actor,
  } as const;
}

function appendEvent(
  store: StateStore,
  state: DispatchState,
  context: TransitionContext,
  at: string,
  traceId: string,
  event: Pick<GameEventInput, "eventType" | "subjectKind" | "subjectId" | "payload"> & {
    causationId?: string;
  },
) {
  return appendGameEvent(store.db, {
    ...contextValues(state, context, at, traceId),
    eventType: event.eventType,
    subjectKind: event.subjectKind,
    subjectId: event.subjectId,
    causationId: event.causationId ?? context.causationId ?? context.commandId,
    ...(event.payload === undefined ? {} : { payload: event.payload }),
  });
}

function updateRevision(
  store: StateStore,
  state: DispatchState,
  eventId: string,
  at: string,
  patch: StatePatch,
): Result.Result<DispatchState, DispatchStateError> {
  const result = store.db
    .query(
      `
        UPDATE dispatch_state
        SET revision = ?, active_workflow_json = ?, queued_requests_json = ?,
            caused_by_event_id = ?, updated_at = ?
        WHERE game_id = ? AND revision = ?
      `,
    )
    .run(
      state.revision + 1,
      patch.activeWorkflow === null ? null : JSON.stringify(patch.activeWorkflow),
      JSON.stringify(patch.queuedRequests ?? state.queued_dispatch_requests),
      eventId,
      at,
      state.game_id,
      state.revision,
    );
  // The revision was read in this same IMMEDIATE transaction, so the compare-and-set cannot miss.
  invariant(result.changes === 1, `Stale dispatch_state revision ${state.revision} for ${state.game_id}`);
  return requireState(store, state.game_id);
}

function assertGame(state: DispatchState, requestedGameId: string | undefined): Result.Result<void, DispatchStateError> {
  return requestedGameId && state.game_id !== requestedGameId
    ? dispatchError(`Game state ${state.game_id} does not match requested game ${requestedGameId}`)
    : Result.void;
}

function requestedPayload(input: RequestDispatchInput, holder: DispatchLease | null): JsonObject {
  return {
    requested_kind: input.kind,
    workflow_id: input.workflowId,
    current_lease_holder: holder
      ? { kind: holder.kind, workflow_id: holder.workflow_id, lease_id: holder.lease_id }
      : null,
    reason: input.reason,
  };
}

type DispatchRequestProvenance = Pick<
  QueuedDispatchRequest,
  "requested_by" | "request_command_id" | "request_root_span_id" | "request_event_id"
>;

const REQUEST_PROVENANCE_FIELDS = [
  "requested_by",
  "request_command_id",
  "request_root_span_id",
  "request_event_id",
] as const;

function requireRequestProvenance(
  request: Partial<DispatchRequestProvenance>,
  label: string,
): Result.Result<DispatchRequestProvenance, DispatchStateError> {
  for (const field of REQUEST_PROVENANCE_FIELDS) {
    const value = request[field];
    if (typeof value !== "string" || value.trim() === "") {
      return dispatchError(`${label} is missing accepted request provenance field ${field}`);
    }
  }
  return Result.succeed(request as DispatchRequestProvenance);
}

const assertDurableRequestProvenance = (
  store: StateStore,
  state: DispatchState,
  request: QueuedDispatchRequest,
) => Result.gen(function* () {
  const provenance = yield* requireRequestProvenance(request, `Queued dispatch ${request.kind}:${request.workflow_id}`);
  const row = store.db
    .query(
      `SELECT event_type, game_id, subject_kind, subject_id, correlation_id,
              actor, parent_span_id, payload_json
       FROM game_events WHERE event_id = ?`,
    )
    .get(provenance.request_event_id) as {
      event_type: string;
      game_id: string;
      subject_kind: string;
      subject_id: string;
      correlation_id: string;
      actor: string;
      parent_span_id: string | null;
      payload_json: string;
    } | null;
  if (!row) {
    return yield* dispatchError(
      `Queued dispatch ${request.kind}:${request.workflow_id} request event ${provenance.request_event_id} was not found`,
    );
  }
  const payload = yield* parseJson<JsonObject>(row.payload_json, {}, "dispatch request event payload");
  const mismatches = [
    row.event_type !== "game.dispatch_requested" ? "event_type" : null,
    row.game_id !== state.game_id ? "game_id" : null,
    row.subject_kind !== "game" || row.subject_id !== state.game_id ? "subject" : null,
    row.correlation_id !== request.workflow_id ? "correlation_id" : null,
    row.actor !== provenance.requested_by ? "actor" : null,
    row.parent_span_id !== provenance.request_root_span_id ? "request_root_span_id" : null,
    payload.requested_kind !== request.kind ? "requested_kind" : null,
    payload.workflow_id !== request.workflow_id ? "workflow_id" : null,
    payload.reason !== request.reason ? "reason" : null,
  ].filter((field): field is string => field !== null);
  if (mismatches.length > 0) {
    return yield* dispatchError(
      `Queued dispatch ${request.kind}:${request.workflow_id} request provenance does not match durable event ${provenance.request_event_id}: ${mismatches.join(", ")}`,
    );
  }
});

const matchingQueuedHandoff = (
  store: StateStore,
  state: DispatchState,
  handoff: DispatchHandoffRequest,
) => Result.gen(function* () {
  const queued = state.queued_dispatch_requests.find(
    (request) => request.kind === handoff.target_kind && request.workflow_id === handoff.target_workflow_id,
  );
  if (!queued) {
    return yield* dispatchError(`Dispatch handoff target ${handoff.target_kind}:${handoff.target_workflow_id} is not queued`);
  }
  const queuedProvenance = yield* requireRequestProvenance(
    queued,
    `Queued dispatch ${queued.kind}:${queued.workflow_id}`,
  );
  const handoffProvenance = yield* requireRequestProvenance(
    handoff,
    `Dispatch handoff ${handoff.target_kind}:${handoff.target_workflow_id}`,
  );
  const mismatches = [
    queued.reason !== handoff.reason ? "reason" : null,
    queued.requested_at !== handoff.requested_at ? "requested_at" : null,
    ...REQUEST_PROVENANCE_FIELDS.map((field) =>
      queuedProvenance[field] !== handoffProvenance[field] ? field : null
    ),
  ].filter((field): field is string => field !== null);
  if (mismatches.length > 0) {
    return yield* dispatchError(
      `Dispatch handoff ${handoff.target_kind}:${handoff.target_workflow_id} does not match its queued request: ${mismatches.join(", ")}`,
    );
  }
  yield* assertDurableRequestProvenance(store, state, queued);
  return queued;
});

function terminalPrDispatchTarget(db: Database, request: DispatchLease["requested_handoff"]): boolean {
  if (request?.target_kind !== "pr") return false;
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pr_campaigns'")
    .get();
  if (!table) return false;
  const campaign = db
    .query("SELECT status FROM pr_campaigns WHERE campaign_id = ?")
    .get(request.target_workflow_id) as { status: string } | null;
  return campaign?.status === "completed" || campaign?.status === "abandoned";
}

function workflowSubjectKind(kind: DispatchLease["kind"]): "run" | "pr_campaign" | "sync_workflow" {
  if (kind === "pr") return "pr_campaign";
  return kind === "sync" ? "sync_workflow" : "run";
}

function assertWorkflowCorrelation(context: TransitionContext, workflowId: string): Result.Result<void, DispatchStateError> {
  return context.correlationId !== workflowId
    ? dispatchError(`Dispatch correlation_id must equal workflow id ${workflowId}`)
    : Result.void;
}

const DurableWorkflowTraceRow = Schema.Struct({
  workflow_id: Schema.mutableKey(Schema.String),
  game_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  trace_id: Schema.mutableKey(Schema.NullOr(Schema.String))
})
type DurableWorkflowTraceRow = typeof DurableWorkflowTraceRow.Type

function durableWorkflowTrace(
  db: Database,
  state: DispatchState,
  kind: DispatchLease["kind"],
  workflowId: string,
): Result.Result<string, DispatchStateError> {
  // PR dispatch remains a dormant compatibility kind. Campaign persistence is
  // gone, so PR leases use the owning game's trace instead of requiring a
  // campaign row.
  if (kind === "pr") return Result.succeed(state.trace_id);
  const row = (kind === "run"
    ? db.query("SELECT id AS workflow_id, game_id, trace_id FROM runs WHERE id = ?").get(workflowId)
    : db.query("SELECT sync_id AS workflow_id, game_id, trace_id FROM sync_state WHERE sync_id = ?").get(workflowId)
  ) as DurableWorkflowTraceRow | null;
  const label = kind;
  if (!row) return dispatchError(`Durable ${label} workflow ${workflowId} was not found for dispatch`);
  if (row.workflow_id !== workflowId) {
    return dispatchError(`Durable ${label} workflow identity ${row.workflow_id} does not match dispatch workflow ${workflowId}`);
  }
  if (row.game_id !== state.game_id) {
    return dispatchError(
      `Durable ${label} workflow ${workflowId} belongs to game ${row.game_id ?? "(missing)"}, not ${state.game_id}`,
    );
  }
  if (typeof row.trace_id !== "string" || row.trace_id.trim() === "") {
    return dispatchError(`Durable ${label} workflow ${workflowId} is missing its dispatch trace_id`);
  }
  return Result.succeed(row.trace_id);
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`).join(",")}}`;
}

interface HandoffSnapshot {
  contentHash: string;
  contentJson: string;
  oldLeaseHolder: JsonObject;
  gameId: string;
  requestedHandoff: JsonObject;
  snapshotId: string;
  terminalHarnessRevision: number;
}

function handoffSnapshot(
  state: DispatchState,
  lease: DispatchLease,
  handoff: NonNullable<DispatchLease["requested_handoff"]>,
  requestedSnapshotId?: string,
): HandoffSnapshot {
  const oldLeaseHolder: JsonObject = {
    kind: lease.kind,
    workflow_id: lease.workflow_id,
    lease_id: lease.lease_id,
  };
  const requestedHandoff: JsonObject = {
    target_kind: handoff.target_kind,
    target_workflow_id: handoff.target_workflow_id,
    reason: handoff.reason,
    requested_at: handoff.requested_at,
    requested_by: handoff.requested_by,
    request_command_id: handoff.request_command_id,
    request_root_span_id: handoff.request_root_span_id,
    request_event_id: handoff.request_event_id,
  };
  const terminalHarnessRevision = state.revision + 1;
  const contentJson = canonicalJson({
    schema_version: 1,
    game_id: state.game_id,
    old_lease_holder: oldLeaseHolder,
    requested_handoff: requestedHandoff,
    terminal_game_revision: terminalHarnessRevision,
  });
  const contentHash = createHash("sha256").update(contentJson).digest("hex");
  return {
    contentHash,
    contentJson,
    oldLeaseHolder,
    gameId: state.game_id,
    requestedHandoff,
    snapshotId: requestedSnapshotId ?? `handoff-snapshot-${contentHash}`,
    terminalHarnessRevision,
  };
}

function insertHandoffSnapshot(
  store: StateStore,
  snapshot: HandoffSnapshot,
  releaseEventId: string,
  acquisitionEventId: string | null,
  createdAt: string,
): void {
  const inserted = store.db.query(`
    INSERT INTO dispatch_handoff_snapshots (
      snapshot_id, game_id, content_json, content_hash,
      old_lease_holder_json, requested_handoff_json, terminal_game_revision,
      release_event_id, acquisition_event_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    snapshot.snapshotId,
    snapshot.gameId,
    snapshot.contentJson,
    snapshot.contentHash,
    JSON.stringify(snapshot.oldLeaseHolder),
    JSON.stringify(snapshot.requestedHandoff),
    snapshot.terminalHarnessRevision,
    releaseEventId,
    acquisitionEventId,
    createdAt,
  );
  // A plain INSERT either adds its one row or throws on a constraint.
  invariant(inserted.changes === 1, `Dispatch handoff snapshot ${snapshot.snapshotId} was not persisted`);
}

export function requestDispatch(store: StateStore, input: RequestDispatchInput): RequestDispatchDecision {
  return runSync(requestDispatchEffect(store, input));
}

export const requestDispatchEffect = (store: StateStore, input: RequestDispatchInput): Effect.Effect<RequestDispatchDecision, DispatchStateError | Rejected> =>
  transact(store.db, () => Result.gen(function* () {
    yield* assertWorkflowCorrelation(input, input.workflowId);
    const context = { ...input, spanId: input.spanId ?? newSpanId() };
    let state = yield* requireState(store, input.gameId);
    yield* assertGame(state, input.gameId);
    const workflowTraceId = yield* durableWorkflowTrace(store.db, state, input.kind, input.workflowId);
    const at = input.now ?? currentTime();

    if (state.active_workflow) {
      const holder = state.active_workflow;
      yield* durableWorkflowTrace(store.db, state, holder.kind, holder.workflow_id);
      const existingQueued = state.queued_dispatch_requests.find(
        (request) => request.kind === input.kind && request.workflow_id === input.workflowId,
      );
      if (input.handoffOnQueue) {
        if (holder.kind !== "run" || holder.status !== "active") {
          return yield* dispatchError(`Dispatch handoff requires an active run lease; current holder is ${holder.kind}:${holder.status}`);
        }
        const existingHandoff = holder.requested_handoff;
        if (
          existingHandoff &&
          (existingHandoff.target_kind !== input.kind || existingHandoff.target_workflow_id !== input.workflowId)
        ) {
          return yield* dispatchError(
            `Dispatch handoff already targets ${existingHandoff.target_kind}:${existingHandoff.target_workflow_id}`,
          );
        }
        if (existingQueued) yield* assertDurableRequestProvenance(store, state, existingQueued);
      }
      const requested = appendEvent(store, state, context, at, workflowTraceId, {
        eventType: "game.dispatch_requested",
        subjectKind: "game",
        subjectId: state.game_id,
        payload: requestedPayload(input, holder),
      });
      const queuedRequest: QueuedDispatchRequest = existingQueued ?? {
        kind: input.kind,
        workflow_id: input.workflowId,
        reason: input.reason,
        requested_at: at,
        requested_by: input.actor,
        request_command_id: input.commandId,
        request_root_span_id: context.spanId,
        request_event_id: requested.eventId,
      };
      const queuedRequests = existingQueued
        ? state.queued_dispatch_requests
        : [
            ...state.queued_dispatch_requests,
            queuedRequest,
          ];
      const activeWorkflow = input.handoffOnQueue
        ? {
            ...holder,
            requested_handoff: {
              target_kind: queuedRequest.kind,
              target_workflow_id: queuedRequest.workflow_id,
              reason: queuedRequest.reason,
              requested_at: queuedRequest.requested_at,
              requested_by: queuedRequest.requested_by,
              request_command_id: queuedRequest.request_command_id,
              request_root_span_id: queuedRequest.request_root_span_id,
              request_event_id: queuedRequest.request_event_id,
            },
          }
        : holder;
      state = yield* updateRevision(store, state, requested.eventId, at, {
        activeWorkflow,
        queuedRequests,
      });
      const decision: RequestDispatchDecision = { queued: true, blockedBy: activeWorkflow, state };
      return decision;
    }

    const mintedLeaseId = leaseId();
    const queuedRequests = state.queued_dispatch_requests.filter(
      (request) => !(request.kind === input.kind && request.workflow_id === input.workflowId),
    );
    const acquiring: DispatchLease = {
      kind: input.kind,
      workflow_id: input.workflowId,
      lease_id: mintedLeaseId,
      status: "acquiring",
      acquired_at: at,
      heartbeat_at: at,
      blockers: [],
    };
    const requested = appendEvent(store, state, context, at, workflowTraceId, {
      eventType: "game.dispatch_requested",
      subjectKind: "game",
      subjectId: state.game_id,
      payload: requestedPayload(input, null),
    });
    state = yield* updateRevision(store, state, requested.eventId, at, { activeWorkflow: acquiring, queuedRequests });

    const active: DispatchLease = { ...acquiring, status: "active" };
    const acquired = appendEvent(store, state, context, at, workflowTraceId, {
      eventType: "game.dispatch_acquired",
      subjectKind: "game",
      subjectId: state.game_id,
      causationId: requested.eventId,
      payload: {
        kind: input.kind,
        workflow_id: input.workflowId,
        lease_id: mintedLeaseId,
        state_revision: state.revision + 1,
      },
    });
    state = yield* updateRevision(store, state, acquired.eventId, at, { activeWorkflow: active });
    const decision: RequestDispatchDecision = { queued: false, leaseId: mintedLeaseId, acquiredEventId: acquired.eventId, state };
    return decision;
  }));

const requireCurrentLease = (store: StateStore, requestedLeaseId: string, gameId?: string) => Result.gen(function* () {
  const state = yield* requireState(store, gameId);
  const lease = state.active_workflow;
  if (!lease || lease.lease_id !== requestedLeaseId) {
    return yield* Result.fail(staleLease(requestedLeaseId, lease?.lease_id ?? null));
  }
  return { state, lease };
});

/** The game's current dispatch lease when it is `leaseIdToRequire`; any other lease fails with StaleLeaseError. */
export const requireLeaseEffect = (store: StateStore, leaseIdToRequire: string, gameId?: string): Effect.Effect<DispatchLease, DispatchStateError | StaleLeaseError | Rejected> =>
  fromResultSync(() => requireCurrentLease(store, leaseIdToRequire, gameId)).pipe(Effect.map(({ lease }) => lease));

export function checkLease(store: StateStore, leaseIdToCheck: string, gameId?: string): DispatchLease {
  return runSync(requireLeaseEffect(store, leaseIdToCheck, gameId));
}

export function requireLease(store: StateStore, leaseIdToRequire: string, gameId?: string): DispatchLease {
  return runSync(requireLeaseEffect(store, leaseIdToRequire, gameId));
}

/** As requireLeaseEffect, and the lease must be active; otherwise it fails with DispatchLeaseNotActiveError. */
export const requireActiveLeaseEffect = (
  store: StateStore,
  leaseIdToRequire: string,
  gameId?: string,
): Effect.Effect<DispatchLease, DispatchStateError | StaleLeaseError | DispatchLeaseNotActiveError | Rejected> =>
  requireLeaseEffect(store, leaseIdToRequire, gameId).pipe(Effect.flatMap((lease) => lease.status === "active"
    ? Effect.succeed(lease)
    : Effect.fail(new DispatchLeaseNotActiveError({
      message: `Dispatch lease ${lease.lease_id} is ${lease.status}; new work requires an active dispatch lease`,
      leaseId: lease.lease_id,
      status: lease.status,
    }))));

export function requireActiveLease(store: StateStore, leaseIdToRequire: string, gameId?: string): DispatchLease {
  return runSync(requireActiveLeaseEffect(store, leaseIdToRequire, gameId));
}

export function heartbeatDispatch(store: StateStore, input: HeartbeatDispatchInput): DispatchLease {
  return runSync(heartbeatDispatchEffect(store, input));
}

export const heartbeatDispatchEffect = (store: StateStore, input: HeartbeatDispatchInput): Effect.Effect<DispatchLease, DispatchStateError | StaleLeaseError | Rejected> =>
  transact(store.db, () => Result.gen(function* () {
    const { state, lease } = yield* requireCurrentLease(store, input.leaseId, input.gameId);
    const heartbeat = { ...lease, heartbeat_at: input.now ?? currentTime() };
    // A heartbeat refresh is fenced liveness evidence, not an accepted workflow
    // transition. It intentionally leaves revision and caused_by_event_id alone.
    const result = store.db
      .query("UPDATE dispatch_state SET active_workflow_json = ?, updated_at = ? WHERE game_id = ? AND revision = ?")
      .run(JSON.stringify(heartbeat), heartbeat.heartbeat_at, state.game_id, state.revision);
    // The revision was read in this same IMMEDIATE transaction, so the compare-and-set cannot miss.
    invariant(result.changes === 1, `Stale dispatch_state revision ${state.revision} for ${state.game_id}`);
    return heartbeat;
  }));

/**
 * Removes a queued workflow that the operator cancelled before it acquired
 * authority. A run already stopping for that handoff settles without
 * promoting the cancelled target.
 */
export function cancelDispatchRequest(store: StateStore, input: CancelDispatchRequestInput): DispatchState {
  return runSync(cancelDispatchRequestEffect(store, input));
}

export const cancelDispatchRequestEffect = (store: StateStore, input: CancelDispatchRequestInput): Effect.Effect<DispatchState, DispatchStateError | Rejected> =>
  transact(store.db, () => Result.gen(function* () {
    yield* assertWorkflowCorrelation(input, input.workflowId);
    const context = { ...input, spanId: input.spanId ?? newSpanId() };
    const state = yield* requireState(store, input.gameId);
    yield* assertGame(state, input.gameId);
    const workflowTraceId = yield* durableWorkflowTrace(store.db, state, input.kind, input.workflowId);
    const queuedRequests = state.queued_dispatch_requests.filter(
      (request) => !(request.kind === input.kind && request.workflow_id === input.workflowId),
    );
    const handoffMatches = state.active_workflow?.requested_handoff?.target_kind === input.kind &&
      state.active_workflow.requested_handoff.target_workflow_id === input.workflowId;
    if (queuedRequests.length === state.queued_dispatch_requests.length && !handoffMatches) return state;
    const activeWorkflow = handoffMatches && state.active_workflow
      ? withoutHandoff(state.active_workflow)
      : state.active_workflow;
    const at = input.now ?? currentTime();
    const event = appendEvent(store, state, context, at, workflowTraceId, {
      eventType: "game.dispatch_request_cancelled",
      subjectKind: workflowSubjectKind(input.kind),
      subjectId: input.workflowId,
      payload: {
        kind: input.kind,
        workflow_id: input.workflowId,
        reason: input.reason,
        cleared_handoff: handoffMatches,
      },
    });
    return yield* updateRevision(store, state, event.eventId, at, { activeWorkflow, queuedRequests });
  }));

/** The lease with its requested handoff cleared. */
function withoutHandoff(lease: DispatchLease): DispatchLease {
  const { requested_handoff: _cleared, ...rest } = lease;
  return rest;
}

export function releaseDispatchDetailed(store: StateStore, input: ReleaseDispatchInput): ReleaseDispatchResult {
  return runSync(releaseDispatchDetailedEffect(store, input));
}

export const releaseDispatchDetailedEffect = (store: StateStore, input: ReleaseDispatchInput): Effect.Effect<ReleaseDispatchResult, DispatchStateError | StaleLeaseError | Rejected> =>
  transact(store.db, () => Result.gen(function* () {
    const context = { ...input, spanId: input.spanId ?? newSpanId() };
    let { state, lease } = yield* requireCurrentLease(store, input.leaseId, input.gameId);
    yield* assertWorkflowCorrelation(input, lease.workflow_id);
    const holderTraceId = yield* durableWorkflowTrace(store.db, state, lease.kind, lease.workflow_id);
    const at = input.now ?? currentTime();

    if (lease.blockers.length > 0) {
      if (lease.status === "blocked") return { state } satisfies ReleaseDispatchResult;
      const blocked: DispatchLease = { ...lease, status: "blocked" };
      const blockedEvent = appendEvent(store, state, context, at, holderTraceId, {
        eventType: "game.dispatch_blocked",
        subjectKind: workflowSubjectKind(lease.kind),
        subjectId: lease.workflow_id,
        payload: {
          lease_id: lease.lease_id,
          blocker_codes: lease.blockers.map((blocker) => blocker.code),
          source_identities: lease.blockers.map((blocker) => ({
            source_kind: blocker.source_kind,
            source_id: blocker.source_id,
          })),
          recovery_choices: ["settle_obligations", "recover_dispatch"],
        },
      });
      return { state: yield* updateRevision(store, state, blockedEvent.eventId, at, { activeWorkflow: blocked }) } satisfies ReleaseDispatchResult;
    }

    const requestedHandoff = lease.requested_handoff;
    const ignoredPrHandoff = requestedHandoff?.target_kind === "pr" ? requestedHandoff : null;
    const handoff = ignoredPrHandoff ? undefined : requestedHandoff;
    if (handoff) yield* matchingQueuedHandoff(store, state, handoff);
    const successorTraceId = handoff
      ? yield* durableWorkflowTrace(store.db, state, handoff.target_kind, handoff.target_workflow_id)
      : null;
    const handoffTargetTerminal = terminalPrDispatchTarget(store.db, handoff);
    const queuedAfterRelease = ignoredPrHandoff
      ? state.queued_dispatch_requests.filter(
          (request) => !(request.kind === "pr" && request.workflow_id === ignoredPrHandoff.target_workflow_id),
        )
      : handoffTargetTerminal && handoff
      ? state.queued_dispatch_requests.filter(
          (request) => !(request.kind === handoff.target_kind && request.workflow_id === handoff.target_workflow_id),
        )
      : state.queued_dispatch_requests;
    const snapshot = handoff ? handoffSnapshot(state, lease, handoff, input.handoffSnapshotId) : null;
    // `releasing` is the in-command release phase while evidence is appended.
    // It is not a separately accepted durable revision: the one durable release
    // transition below moves canonical state to null and is caused by the one
    // game.dispatch_released event in this transaction.
    lease = { ...lease, status: "releasing" };
    const released = appendEvent(store, state, context, at, holderTraceId, {
      eventType: "game.dispatch_released",
      subjectKind: "game",
      subjectId: state.game_id,
      payload: {
        old_lease_holder: snapshot?.oldLeaseHolder ?? {
          kind: lease.kind,
          workflow_id: lease.workflow_id,
          lease_id: lease.lease_id,
        },
        handoff_snapshot_id: snapshot?.snapshotId ?? null,
        handoff_snapshot_content_hash: snapshot?.contentHash ?? null,
        terminal_revision: snapshot?.terminalHarnessRevision ?? state.revision + 1,
        requested_handoff: snapshot?.requestedHandoff ?? (ignoredPrHandoff
          ? {
              target_kind: ignoredPrHandoff.target_kind,
              target_workflow_id: ignoredPrHandoff.target_workflow_id,
              reason: ignoredPrHandoff.reason,
              requested_at: ignoredPrHandoff.requested_at,
              requested_by: ignoredPrHandoff.requested_by,
              request_command_id: ignoredPrHandoff.request_command_id,
              request_root_span_id: ignoredPrHandoff.request_root_span_id,
              request_event_id: ignoredPrHandoff.request_event_id,
            }
          : null),
        handoff_result: ignoredPrHandoff
          ? "unsupported_target_released"
          : handoffTargetTerminal ? "terminal_target_cancelled" : handoff ? "promoted" : "none",
      },
    });
    state = yield* updateRevision(store, state, released.eventId, at, {
      activeWorkflow: null,
      queuedRequests: queuedAfterRelease,
    });

    if (!handoff || handoffTargetTerminal) {
      if (snapshot) insertHandoffSnapshot(store, snapshot, released.eventId, null, at);
      return { state, releasedEventId: released.eventId } satisfies ReleaseDispatchResult;
    }
    // Both are set above whenever a handoff is present.
    invariant(snapshot, "Dispatch handoff snapshot was not prepared");
    invariant(successorTraceId, "Dispatch handoff successor trace was not resolved");

    const handoffLeaseId = leaseId();
    const active: DispatchLease = {
      kind: handoff.target_kind,
      workflow_id: handoff.target_workflow_id,
      lease_id: handoffLeaseId,
      status: "active",
      acquired_at: at,
      heartbeat_at: at,
      blockers: [],
    };
    const queuedRequests = state.queued_dispatch_requests.filter(
      (request) => !(request.kind === handoff.target_kind && request.workflow_id === handoff.target_workflow_id),
    );
    const successorContext = {
      actor: handoff.requested_by,
      commandId: handoff.request_command_id,
      correlationId: handoff.target_workflow_id,
      causationId: released.eventId,
      spanId: handoff.request_root_span_id,
    };
    const acquired = appendEvent(
      store,
      state,
      successorContext,
      at,
      successorTraceId,
      {
        eventType: "game.dispatch_acquired",
        subjectKind: "game",
        subjectId: state.game_id,
        causationId: released.eventId,
        payload: {
          kind: handoff.target_kind,
          workflow_id: handoff.target_workflow_id,
          lease_id: handoffLeaseId,
          state_revision: state.revision + 1,
          handoff_from_lease_id: lease.lease_id,
          handoff_snapshot_id: snapshot.snapshotId,
          handoff_snapshot_content_hash: snapshot.contentHash,
          handoff_release_event_id: released.eventId,
        },
      },
    );
    state = yield* updateRevision(store, state, acquired.eventId, at, {
      activeWorkflow: active,
      queuedRequests,
    });
    insertHandoffSnapshot(store, snapshot, released.eventId, acquired.eventId, at);
    const result: ReleaseDispatchResult = {
      state,
      releasedEventId: released.eventId,
      acquiredEventId: acquired.eventId,
      successorActivation: {
        ...successorContext,
        causationId: acquired.eventId,
        kind: handoff.target_kind,
        workflowId: handoff.target_workflow_id,
        leaseId: handoffLeaseId,
      },
    };
    return result;
  }));

export function releaseDispatch(store: StateStore, input: ReleaseDispatchInput): DispatchState {
  return releaseDispatchDetailed(store, input).state;
}

export function recoverDispatch(store: StateStore, input: RecoverDispatchInput): DispatchRecoveryResult {
  return runSync(recoverDispatchEffect(store, input));
}

export const recoverDispatchEffect = (store: StateStore, input: RecoverDispatchInput): Effect.Effect<DispatchRecoveryResult, DispatchStateError | StaleLeaseError | Rejected> =>
  input.actor !== "operator"
    ? Effect.fail(new DispatchStateError({ message: "Dispatch recovery is operator-only" }))
    : transact(store.db, () => Result.gen(function* () {
    const context = { ...input, spanId: input.spanId ?? newSpanId() };
    const { state, lease } = yield* requireCurrentLease(store, input.leaseId, input.gameId);
    yield* assertWorkflowCorrelation(input, lease.workflow_id);
    const holderTraceId = yield* durableWorkflowTrace(store.db, state, lease.kind, lease.workflow_id);
    const at = input.now ?? currentTime();
    const released = appendEvent(store, state, context, at, holderTraceId, {
      eventType: "game.dispatch_released",
      subjectKind: "game",
      subjectId: state.game_id,
      payload: {
        old_lease_holder: { kind: lease.kind, workflow_id: lease.workflow_id, lease_id: lease.lease_id },
        handoff_snapshot_id: null,
        handoff_snapshot_content_hash: null,
        terminal_revision: state.revision + 1,
        recovery: true,
        recovery_reason: input.recoveryReason,
        cancelled_subject_ids: input.cancelledSubjectIds,
      },
    });
    const next = yield* updateRevision(store, state, released.eventId, at, { activeWorkflow: null });
    const result: DispatchRecoveryResult = { recovered: true, cancelledSubjectIds: [...input.cancelledSubjectIds], state: next };
    return result;
  }));
