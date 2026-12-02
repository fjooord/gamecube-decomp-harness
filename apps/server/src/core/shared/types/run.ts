import { Schema } from "effect"

export const RunStatus = Schema.Literals(["draft", "ready", "active", "paused", "completed", "failed", "cancelled"])
export type RunStatus = typeof RunStatus.Type

export const RunSchedulerCondition = Schema.Literals(["idle", "planning", "dispatching", "waiting", "boundary", "blocked"])
export type RunSchedulerCondition = typeof RunSchedulerCondition.Type

export const RunInputs = Schema.Struct({
  base_revision: Schema.mutableKey(Schema.String),
  policy_revision: Schema.mutableKey(Schema.String),
  starting_knowledge_revision: Schema.mutableKey(Schema.String),
  configuration_snapshot: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))
})
export type RunInputs = typeof RunInputs.Type

export const RunBlocker = Schema.Struct({
  code: Schema.mutableKey(Schema.String),
  message: Schema.mutableKey(Schema.String),
  source_kind: Schema.mutableKey(Schema.String),
  source_id: Schema.mutableKey(Schema.String),
  recoverable: Schema.mutableKey(Schema.Boolean)
})
export type RunBlocker = typeof RunBlocker.Type

export const RunGameMetadata = Schema.Struct({
  gameId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  gameKind: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  repoRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  stateDir: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  graphDbPath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  descriptorPath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  localOverridePath: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type RunGameMetadata = typeof RunGameMetadata.Type

export const RunRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  gameId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  goalKind: Schema.mutableKey(Schema.String),
  goalValue: Schema.mutableKey(Schema.Number),
  desiredWorkers: Schema.mutableKey(Schema.Number),
  status: Schema.mutableKey(RunStatus),
  revision: Schema.mutableKey(Schema.Number),
  traceId: Schema.mutableKey(Schema.String),
  causedByEventId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  blockers: Schema.mutableKey(Schema.mutable(Schema.Array(RunBlocker))),
  headRevision: Schema.mutableKey(Schema.NullOr(Schema.String)),
  inputs: Schema.mutableKey(Schema.NullOr(RunInputs)),
  stopRequest: Schema.mutableKey(Schema.NullOr(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))),
  terminalReason: Schema.mutableKey(Schema.NullOr(Schema.String)),
  schedulerCondition: Schema.mutableKey(Schema.NullOr(RunSchedulerCondition)),
  createdAt: Schema.mutableKey(Schema.String),
  game: Schema.mutableKey(Schema.optionalKey(RunGameMetadata))
})
export type RunRecord = typeof RunRecord.Type
