import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Blocker } from "./types.js";
import { Data, Effect, Result, Schema } from "effect"
import { fromSync, type Rejected, runSync } from "@server/core/shared/run"
import { invariant } from "@server/core/shared/invariant"
import { fromResultSync, transact } from "./transact.js";

/** A harness state command was refused: a blank field, a reused command id, a revision conflict or a closed gate. */
export class HarnessStateError extends Data.TaggedError("HarnessStateError")<{ readonly message: string }> {}

const stateError = (message: string) => Result.fail(new HarnessStateError({ message }));

export const ReadinessStatus = Schema.Literals(["pending", "ready", "blocked"])
export type ReadinessStatus = typeof ReadinessStatus.Type
/** Non-blocking operator information (upstream drift, ...); never gates admission. */
export const HarnessNotice = Schema.Struct({
  code: Schema.mutableKey(Schema.String),
  message: Schema.mutableKey(Schema.String),
  source_kind: Schema.mutableKey(Schema.String),
  source_id: Schema.mutableKey(Schema.String),
  observed_at: Schema.mutableKey(Schema.String),
  detail: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))
})
export type HarnessNotice = typeof HarnessNotice.Type
export interface HarnessState {
  identity: { game_id: string; harness_id: string; revision: number };
  source: { worktree: string; head: string | null; upstream_revision: string | null; configuration_revision: string };
  execution: { desired: "run" | "paused"; workflow: "sync" | "run" | "none"; status: "initializing" | "active" | "idle" | "paused" | "blocked"; blockers: Blocker[] };
  readiness: { build: ReadinessStatus; sources: ReadinessStatus; sandbox: ReadinessStatus; evidence: ReadinessStatus };
  history: { run_id: string | null; epoch_id: string | null; sync_id: string | null; timeline_cursor: number; save_point_id: string | null };
  notices: HarnessNotice[];
}
export const HarnessBoundary = Schema.Struct({
  eventId: Schema.mutableKey(Schema.String),
  kind: Schema.mutableKey(Schema.Literals(["sandbox_validated", "initial_sync_accepted", "epoch_completed", "sync_completed", "remote_application", "epoch_prepared", "epoch_admitted", "pause_requested", "resumed", "recovered", "failed", "save_point", "upstream_drift", "operator", "legacy"])),
  outcome: Schema.mutableKey(Schema.String),
  runId: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  epochId: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  syncId: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  source: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))),
  evidence: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))),
  recovery: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))))
})
export type HarnessBoundary = typeof HarnessBoundary.Type
export const HarnessTimelineEntry = Schema.Struct({
  ...HarnessBoundary.fields,
  identity: Schema.mutableKey(Schema.Struct({ game_id: Schema.mutableKey(Schema.String), harness_id: Schema.mutableKey(Schema.String), event_id: Schema.mutableKey(Schema.String), order: Schema.mutableKey(Schema.Number), occurred_at: Schema.mutableKey(Schema.String), command_id: Schema.mutableKey(Schema.String) }))
})
export type HarnessTimelineEntry = typeof HarnessTimelineEntry.Type
export const InitializeHarnessStateInput = Schema.Struct({
  gameId: Schema.mutableKey(Schema.String),
  harnessId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  worktree: Schema.mutableKey(Schema.String),
  configurationRevision: Schema.mutableKey(Schema.String),
  commandId: Schema.mutableKey(Schema.String),
  now: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type InitializeHarnessStateInput = typeof InitializeHarnessStateInput.Type
export interface TransitionHarnessStateInput {
  gameId: string; expectedRevision: number; commandId: string; now?: string;
  patch: { source?: Partial<HarnessState["source"]>; execution?: Partial<HarnessState["execution"]>; readiness?: Partial<HarnessState["readiness"]>; history?: Partial<Omit<HarnessState["history"], "timeline_cursor">>; notices?: HarnessNotice[] };
  boundary?: HarnessBoundary;
}
function required(value: string, field: string): Result.Result<string, HarnessStateError> {
  return value?.trim() ? Result.succeed(value) : stateError(`${field} is required`);
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
}
function requestIdentity(input: object): string {
  const { now: _now, ...request } = input as Record<string, unknown>;
  return canonical(request);
}
const replay = (db: Database, gameId: string, commandId: string, request: string) => Result.gen(function* () {
  yield* required(gameId, "gameId"); yield* required(commandId, "commandId");
  const row = db.query("SELECT request_json, result_json FROM harness_commands WHERE game_id = ? AND command_id = ?").get(gameId, commandId) as { request_json: string; result_json: string } | null;
  if (!row) return null;
  if (row.request_json !== request) return yield* stateError(`Harness command ${commandId} was reused with different input`);
  const result: HarnessState = JSON.parse(row.result_json);
  return result;
});
function remember(db: Database, gameId: string, commandId: string, request: string, result: HarnessState): void {
  db.query("INSERT INTO harness_commands VALUES (?, ?, ?, ?)").run(gameId, commandId, request, JSON.stringify(result));
}
/** The harness state row of a game, or null; a SQLite failure throws. */
const readHarnessState = (db: Database, gameId: string) => Result.gen(function* () {
  yield* required(gameId, "gameId");
  const row = db.query("SELECT state_json FROM harness_state WHERE game_id = ?").get(gameId) as { state_json: string } | null;
  if (!row) return null;
  const state = JSON.parse(row.state_json) as HarnessState;
  // Rows written before notices existed read back with an empty list.
  if (!Array.isArray(state.notices)) state.notices = [];
  return state;
});
export const getHarnessStateEffect = (db: Database, gameId: string): Effect.Effect<HarnessState | null, HarnessStateError | Rejected> =>
  fromResultSync(() => readHarnessState(db, gameId));
export function getHarnessState(db: Database, gameId: string): HarnessState | null {
  return runSync(getHarnessStateEffect(db, gameId));
}
export const initializeHarnessStateEffect = (db: Database, input: InitializeHarnessStateInput): Effect.Effect<HarnessState, HarnessStateError | Rejected> =>
  transact(db, () => Result.gen(function* () {
    const request = requestIdentity(input);
    const previous = yield* replay(db, input.gameId, input.commandId, request);
    if (previous) return previous;
    if (yield* readHarnessState(db, input.gameId)) return yield* stateError(`Harness already initialized for ${input.gameId}`);
    const state: HarnessState = {
      identity: { game_id: input.gameId, harness_id: yield* required(input.harnessId ?? randomUUID(), "harnessId"), revision: 0 },
      source: { worktree: yield* required(input.worktree, "worktree"), head: null, upstream_revision: null, configuration_revision: yield* required(input.configurationRevision, "configurationRevision") },
      execution: { desired: "paused", workflow: "none", status: "initializing", blockers: [] },
      readiness: { build: "pending", sources: "pending", sandbox: "pending", evidence: "pending" },
      history: { run_id: null, epoch_id: null, sync_id: null, timeline_cursor: 0, save_point_id: null },
      notices: [],
    };
    const now = input.now ?? new Date().toISOString();
    db.query("INSERT INTO harness_state VALUES (?, ?, ?, ?, ?, ?)").run(input.gameId, state.identity.harness_id, 0, JSON.stringify(state), now, now);
    remember(db, input.gameId, input.commandId, request, state);
    return state;
  }));
export function initializeHarnessState(db: Database, input: InitializeHarnessStateInput): HarnessState {
  return runSync(initializeHarnessStateEffect(db, input));
}
export const transitionHarnessStateEffect = (db: Database, input: TransitionHarnessStateInput): Effect.Effect<HarnessState, HarnessStateError | Rejected> =>
  transact(db, () => Result.gen(function* () {
    const request = requestIdentity(input);
    const previous = yield* replay(db, input.gameId, input.commandId, request);
    if (previous) return previous;
    const state = yield* readHarnessState(db, input.gameId);
    if (!state) return yield* stateError(`Harness is not initialized for ${input.gameId}`);
    if (state.identity.revision !== input.expectedRevision) return yield* stateError(`Harness revision conflict: expected ${input.expectedRevision}, found ${state.identity.revision}`);
    const wasActiveRun = state.execution.workflow === "run" && state.execution.status === "active";
    const priorHead = state.source.head;
    const priorUpstream = state.source.upstream_revision;
    const priorConfiguration = state.source.configuration_revision;
    if (input.patch.source) state.source = { ...state.source, ...input.patch.source };
    if (state.source.head !== priorHead || state.source.configuration_revision !== priorConfiguration) {
      state.readiness.build = "pending";
      state.readiness.evidence = "pending";
      if (state.source.configuration_revision !== priorConfiguration) {
        state.readiness.sandbox = "pending";
        state.readiness.sources = "pending";
      }
    }
    // A drift notice describes the prior accepted upstream; a new one retires it.
    if (state.source.upstream_revision !== priorUpstream) state.notices = state.notices.filter(notice => notice.code !== "upstream_drift");
    if (input.patch.execution) state.execution = { ...state.execution, ...input.patch.execution };
    if (input.patch.readiness) state.readiness = { ...state.readiness, ...input.patch.readiness };
    if (input.patch.history) state.history = { ...state.history, ...input.patch.history };
    if (input.patch.notices) state.notices = input.patch.notices.map(notice => ({ ...notice }));
    yield* required(state.source.worktree, "worktree"); yield* required(state.source.configuration_revision, "configuration_revision");
    const admittingRun = (!wasActiveRun && state.execution.workflow === "run" && state.execution.status === "active") || input.boundary?.kind === "epoch_admitted";
    if (admittingRun &&
      (!state.source.head || Object.values(state.readiness).some(value => value !== "ready") || state.execution.blockers.length > 0 || state.execution.desired !== "run")) {
      return yield* stateError("Run admission requires accepted head, ready gates, no blockers, and desired run");
    }
    const now = input.now ?? new Date().toISOString();
    if (input.boundary) {
      yield* required(input.boundary.eventId, "eventId"); yield* required(input.boundary.outcome, "outcome");
      const boundary = { ...input.boundary, source: { prior_head: priorHead, resulting_head: state.source.head, prior_upstream: priorUpstream, accepted_upstream: state.source.upstream_revision, configuration: state.source.configuration_revision, ...input.boundary.source } };
      const inserted = db.query("INSERT INTO harness_timeline_entries(game_id, harness_id, event_id, command_id, kind, occurred_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(input.gameId, state.identity.harness_id, boundary.eventId, input.commandId, boundary.kind, now, JSON.stringify(boundary));
      state.history.timeline_cursor = Number(inserted.lastInsertRowid);
    }
    state.identity.revision += 1;
    const result = db.query("UPDATE harness_state SET revision = ?, state_json = ?, updated_at = ? WHERE game_id = ? AND revision = ?")
      .run(state.identity.revision, JSON.stringify(state), now, input.gameId, input.expectedRevision);
    // The revision was read in this same IMMEDIATE transaction, so the compare-and-set cannot miss.
    invariant(result.changes === 1, "Harness revision conflict");
    remember(db, input.gameId, input.commandId, request, state);
    return state;
  }));
export function transitionHarnessState(db: Database, input: TransitionHarnessStateInput): HarnessState {
  return runSync(transitionHarnessStateEffect(db, input));
}
/** Run/pause intent as POST /api/harness/run|pause persists it; `execution` lands in the same transition. */
export function requestHarnessExecution(db: Database, input: {
  gameId: string; commandId: string; expectedRevision: number; desired: HarnessState["execution"]["desired"];
  execution?: Omit<Partial<HarnessState["execution"]>, "desired">; boundary?: Pick<HarnessBoundary, "runId" | "epochId" | "evidence">;
}): HarnessState {
  return transitionHarnessState(db, {
    gameId: input.gameId, commandId: input.commandId, expectedRevision: input.expectedRevision,
    patch: { execution: { ...input.execution, desired: input.desired } },
    boundary: { eventId: `harness-${input.desired}-${input.commandId}`, kind: input.desired === "paused" ? "pause_requested" : "resumed", outcome: "requested", ...input.boundary },
  });
}
export function getHarnessTimeline(db: Database, gameId: string, options: { after?: number; before?: number; order?: "asc" | "desc"; limit?: number } = {}): HarnessTimelineEntry[] {
  return runSync(Effect.fromResult(required(gameId, "gameId")).pipe(Effect.flatMap(() => fromSync(() => {
    const rows = db.query(`SELECT * FROM harness_timeline_entries WHERE game_id = ? AND id > ? AND id < ? ORDER BY id ${options.order === "desc" ? "DESC" : "ASC"} LIMIT ?`)
      .all(gameId, options.after ?? 0, options.before ?? Number.MAX_SAFE_INTEGER, Math.min(500, Math.max(1, Math.trunc(options.limit ?? 50)))) as Array<{ id: number; game_id: string; harness_id: string; event_id: string; command_id: string; occurred_at: string; payload_json: string }>;
    return rows.map((row): HarnessTimelineEntry => ({ ...JSON.parse(row.payload_json), identity: { game_id: row.game_id, harness_id: row.harness_id, event_id: row.event_id, order: row.id, occurred_at: row.occurred_at, command_id: row.command_id } }));
  }))));
}
