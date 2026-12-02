import type { Database } from "bun:sqlite";
import { casRunEnvelope, now as currentTime, type StateStore } from "../orchestrator-state/index.js";
import { appendGameEvent, eventSpan, newSpanId, type JsonObject, type EventActor } from "./events.js";
import { quietGit } from "../harness-runtime/phases/pr/pr-sync.js";
import { getHarnessState, transitionHarnessState } from "./state.js";
import { Data, type Effect, Result, Schema } from "effect"
import { type Rejected, runSync } from "@server/core/shared/run"
import { invariant } from "@server/core/shared/invariant"
import { fromResultSync, transact } from "./transact.js";

export interface RecordEpochCompletedInput {
  gameId?: string;
  epochId: string;
  runId: string;
  integrationCommit: string;
  commandId: string;
  correlationId: string;
  causationId?: string;
  spanId?: string;
  occurredAt?: string;
  actor: EventActor;
  scoreDelta?: number | null;
  payload?: JsonObject;
}
export interface EpochIntegrationEntry {
  id: number;
  harnessId: string;
  epochId: string;
  occurredAt: string;
  payload: JsonObject;
  caused_by_event_id: string;
}
const EpochBoundaryRunRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  game_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  game_repo_root: Schema.mutableKey(Schema.NullOr(Schema.String)),
  revision: Schema.mutableKey(Schema.Number),
  trace_id: Schema.mutableKey(Schema.NullOr(Schema.String))
})
type EpochBoundaryRunRow = typeof EpochBoundaryRunRow.Type
/** An epoch cannot be accepted: no transaction, a missing field, a mismatched run, game, epoch or commit. */
export class EpochIntegrationError extends Data.TaggedError("EpochIntegrationError")<{ readonly message: string }> {}

const epochError = (message: string) => Result.fail(new EpochIntegrationError({ message }));

function requiredText(value: string, label: string): Result.Result<string, EpochIntegrationError> {
  const text = value.trim();
  return text ? Result.succeed(text) : epochError(`${label} is required`);
}
function verifyRunCommitExists(run: EpochBoundaryRunRow, commitSha: string): Result.Result<void, EpochIntegrationError> {
  if (!run.game_repo_root?.trim()) return epochError(`Run ${run.id} has no repository for commit verification`);
  if (quietGit(run.game_repo_root, ["cat-file", "-e", `${commitSha}^{commit}`]).exitCode !== 0)
    return epochError(`Epoch integration commit ${commitSha} does not exist in the repository for run ${run.id}`);
  return Result.void;
}

/**
 * The body of an epoch acceptance, run in the caller's open transaction. Every
 * typed failure is returned before the first write; a failure after a write is
 * a throw, so the transaction rolls back.
 */
const acceptEpoch = (db: Database, input: RecordEpochCompletedInput) => Result.gen(function* () {
  if (!db.inTransaction) return yield* epochError("Epoch acceptance requires an active transaction");
  for (const field of ["runId", "epochId", "integrationCommit", "commandId"] as const) yield* requiredText(input[field], field);
  const run = db.query("SELECT id, game_id, game_repo_root, revision, trace_id FROM runs WHERE id = ?")
    .get(input.runId) as EpochBoundaryRunRow | null;
  if (!run?.game_id) return yield* epochError(`Run ${input.runId} has no game owner`);
  const harness = getHarnessState(db, run.game_id);
  if (!harness) return yield* epochError(`Harness is not initialized for ${run.game_id}`);
  if (input.gameId && input.gameId !== run.game_id) return yield* epochError(`Run ${run.id} does not belong to requested game ${input.gameId}`);
  if (input.correlationId !== run.id) return yield* epochError(`Event correlation_id must equal workflow identity ${run.id}`);
  const existing = db.query(`SELECT id, occurred_at, event_id, payload_json FROM harness_timeline_entries
    WHERE game_id = ? AND kind = 'epoch_completed' AND json_extract(payload_json, '$.epochId') = ?`)
    .get(run.game_id, input.epochId) as { id: number; occurred_at: string; event_id: string; payload_json: string } | null;
  const payload: JsonObject = { ...(input.payload ?? {}), epoch_id: input.epochId,
    integration_commit: input.integrationCommit, score_delta: input.scoreDelta ?? null, new_head: input.integrationCommit };
  if (existing) {
    const prior = JSON.parse(existing.payload_json);
    if (prior.runId !== run.id || prior.source?.resulting_head !== input.integrationCommit) {
      return yield* epochError(`Epoch ${input.epochId} already accepted with different run or integration commit`);
    }
    db.query("DELETE FROM pending_integrations WHERE run_id = ? AND epoch_id = ?").run(run.id, input.epochId);
    const replayed: EpochIntegrationEntry = { id: existing.id, harnessId: harness.identity.harness_id,
      epochId: input.epochId, occurredAt: existing.occurred_at, payload: prior.evidence, caused_by_event_id: existing.event_id };
    return replayed;
  }
  if (harness.history.run_id !== run.id) return yield* epochError(`Harness does not name active run ${run.id}`);
  const epoch = db.query("SELECT run_id FROM epochs WHERE id = ?").get(input.epochId) as { run_id: string } | null;
  if (!epoch || epoch.run_id !== run.id) return yield* epochError(`Epoch ${input.epochId} does not belong to run ${run.id}`);
  yield* verifyRunCommitExists(run, input.integrationCommit);
  const causationId = input.causationId ?? (yield* requiredText(input.commandId, "commandId"));
  const traceId = yield* requiredText(run.trace_id ?? "", `Run ${run.id} trace_id`);
  const occurredAt = input.occurredAt ?? currentTime();
  const event = appendGameEvent(db, {
    actor: input.actor, causationId,
    correlationId: run.id, occurredAt, gameId: run.game_id,
    ...eventSpan(input.spanId ?? newSpanId()), traceId,
    eventType: "run.epoch_integrated", subjectKind: "run", subjectId: run.id, payload,
  });
  const accepted = transitionHarnessState(db, {
    gameId: run.game_id, expectedRevision: harness.identity.revision, commandId: input.commandId, now: occurredAt,
    patch: { source: { head: input.integrationCommit }, history: { run_id: run.id, epoch_id: input.epochId } },
    boundary: { eventId: event.eventId, kind: "epoch_completed", outcome: "accepted", runId: run.id,
      epochId: input.epochId, evidence: payload },
  });
  // The run revision was read in this same transaction, so the compare-and-set cannot miss.
  invariant(casRunEnvelope(db, { eventId: event.eventId, expectedRevision: Number(run.revision),
    headRevision: input.integrationCommit, runId: run.id }), `Stale run revision ${run.revision} for ${run.id}`);
  db.query("DELETE FROM pending_integrations WHERE run_id = ? AND epoch_id = ?").run(run.id, input.epochId);
  const entry: EpochIntegrationEntry = { id: accepted.history.timeline_cursor, harnessId: harness.identity.harness_id,
    epochId: input.epochId, occurredAt: occurredAt, payload, caused_by_event_id: event.eventId };
  return entry;
});

export const recordEpochCompletedInTransactionEffect = (db: Database, input: RecordEpochCompletedInput): Effect.Effect<EpochIntegrationEntry, EpochIntegrationError | Rejected> =>
  fromResultSync(() => acceptEpoch(db, input));

export function recordEpochCompletedInTransaction(db: Database, input: RecordEpochCompletedInput): EpochIntegrationEntry {
  return runSync(recordEpochCompletedInTransactionEffect(db, input));
}

export const recordEpochCompletedEffect = (store: StateStore, input: RecordEpochCompletedInput): Effect.Effect<EpochIntegrationEntry, EpochIntegrationError | Rejected> =>
  transact(store.db, () => acceptEpoch(store.db, input));

export function recordEpochCompleted(store: StateStore, input: RecordEpochCompletedInput): EpochIntegrationEntry {
  return runSync(recordEpochCompletedEffect(store, input));
}
