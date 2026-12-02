import { Schema } from "effect"

export const AttemptKind = Schema.Literals(["worker_run", "qa_repair"])
export type AttemptKind = typeof AttemptKind.Type
export const AttemptOutcome = Schema.Literals(["failed", "partial", "success"])
export type AttemptOutcome = typeof AttemptOutcome.Type

export const AttemptWorkerStateRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  target_key: Schema.mutableKey(Schema.String),
  started_at: Schema.mutableKey(Schema.NullOr(Schema.String)),
  ended_at: Schema.mutableKey(Schema.NullOr(Schema.String)),
  baseline_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  best_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  exact: Schema.mutableKey(Schema.Union([Schema.Number, Schema.Boolean]))
})
export type AttemptWorkerStateRow = typeof AttemptWorkerStateRow.Type

export const AttemptCheckpointRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  worker_state_id: Schema.mutableKey(Schema.String),
  attempt_index: Schema.mutableKey(Schema.Number),
  validation_time: Schema.mutableKey(Schema.String),
  old_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  new_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  delta: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  exact_match: Schema.mutableKey(Schema.Union([Schema.Number, Schema.Boolean])),
  improved_over_baseline: Schema.mutableKey(Schema.Union([Schema.Number, Schema.Boolean]))
})
export type AttemptCheckpointRow = typeof AttemptCheckpointRow.Type

export const AttemptCheckpointOutcome = Schema.Struct({
  checkpoint_id: Schema.mutableKey(Schema.String),
  attempt_index: Schema.mutableKey(Schema.Number),
  outcome: Schema.mutableKey(AttemptOutcome),
  at: Schema.mutableKey(Schema.String),
  old_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  new_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  delta: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
export type AttemptCheckpointOutcome = typeof AttemptCheckpointOutcome.Type

export const AttemptRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  kind: Schema.mutableKey(AttemptKind),
  provenance: Schema.mutableKey(Schema.Literal("observed")),
  worker_state_id: Schema.mutableKey(Schema.String),
  target: Schema.mutableKey(Schema.String),
  before_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  after_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  exact: Schema.mutableKey(Schema.Boolean),
  outcomes: Schema.mutableKey(Schema.mutable(Schema.Array(AttemptCheckpointOutcome))),
  started_at: Schema.mutableKey(Schema.NullOr(Schema.String)),
  ended_at: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type AttemptRecord = typeof AttemptRecord.Type

export const AttemptRecordOptions = Schema.Struct({
  kind: Schema.mutableKey(Schema.optionalKey(AttemptKind))
})
export type AttemptRecordOptions = typeof AttemptRecordOptions.Type

// TODO(port:S-ALIAS) AttemptCheckpointsByWorkerId stays a TypeScript type: it uses the generic type `ReadonlyMap<string, readonly AttemptCheckpointRow[]>`.
export type AttemptCheckpointsByWorkerId =
  | ReadonlyMap<string, readonly AttemptCheckpointRow[]>
  | Readonly<Record<string, readonly AttemptCheckpointRow[]>>;

// TODO(port:S-ALIAS) AttemptCheckpointSource stays a TypeScript type: it uses AttemptCheckpointsByWorkerId, which stays a TypeScript type.
type AttemptCheckpointSource = AttemptCheckpointsByWorkerId | readonly AttemptCheckpointRow[];

function isCheckpointList(checkpoints: AttemptCheckpointSource): checkpoints is readonly AttemptCheckpointRow[] {
  return Array.isArray(checkpoints);
}

function isCheckpointMap(
  checkpoints: AttemptCheckpointsByWorkerId,
): checkpoints is ReadonlyMap<string, readonly AttemptCheckpointRow[]> {
  return typeof (checkpoints as ReadonlyMap<string, readonly AttemptCheckpointRow[]>).get === "function";
}

function checkpointOutcome(checkpoint: AttemptCheckpointRow): AttemptOutcome {
  if (checkpoint.exact_match) return "success";
  if (checkpoint.improved_over_baseline || (typeof checkpoint.delta === "number" && checkpoint.delta > 0)) return "partial";
  return "failed";
}

function compareCheckpoints(left: AttemptCheckpointRow, right: AttemptCheckpointRow): number {
  const attemptOrder = left.attempt_index - right.attempt_index;
  if (attemptOrder !== 0) return attemptOrder;
  if (left.validation_time < right.validation_time) return -1;
  if (left.validation_time > right.validation_time) return 1;
  return 0;
}

export function buildAttemptRecord(
  worker: AttemptWorkerStateRow,
  checkpoints: readonly AttemptCheckpointRow[],
  options: AttemptRecordOptions = {},
): AttemptRecord {
  const outcomes = checkpoints
    .filter((checkpoint) => checkpoint.worker_state_id === worker.id)
    .sort(compareCheckpoints)
    .map((checkpoint): AttemptCheckpointOutcome => ({
      checkpoint_id: checkpoint.id,
      attempt_index: checkpoint.attempt_index,
      outcome: checkpointOutcome(checkpoint),
      at: checkpoint.validation_time,
      old_score: checkpoint.old_score,
      new_score: checkpoint.new_score,
      delta: checkpoint.delta,
    }));

  return {
    id: `attempt:${worker.id}`,
    kind: options.kind ?? "worker_run",
    provenance: "observed",
    worker_state_id: worker.id,
    target: worker.target_key,
    before_score: worker.baseline_score,
    after_score: worker.best_score,
    exact: Boolean(worker.exact),
    outcomes,
    started_at: worker.started_at,
    ended_at: worker.ended_at,
  };
}

export function buildAttemptRecords(
  workers: readonly AttemptWorkerStateRow[],
  checkpoints: AttemptCheckpointSource,
  options: AttemptRecordOptions = {},
): AttemptRecord[] {
  if (isCheckpointList(checkpoints)) {
    const grouped = new Map<string, AttemptCheckpointRow[]>();
    for (const checkpoint of checkpoints) {
      const workerCheckpoints = grouped.get(checkpoint.worker_state_id) ?? [];
      workerCheckpoints.push(checkpoint);
      grouped.set(checkpoint.worker_state_id, workerCheckpoints);
    }
    return workers.map((worker) => buildAttemptRecord(worker, grouped.get(worker.id) ?? [], options));
  }

  if (isCheckpointMap(checkpoints)) {
    return workers.map((worker) => buildAttemptRecord(worker, checkpoints.get(worker.id) ?? [], options));
  }

  return workers.map((worker) => buildAttemptRecord(worker, checkpoints[worker.id] ?? [], options));
}
