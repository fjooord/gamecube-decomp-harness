import { Schema } from "effect"

export const BoundaryStepDetailEvent = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  event_type: Schema.mutableKey(Schema.String),
  created_at: Schema.mutableKey(Schema.String),
  payload: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))
})
export type BoundaryStepDetailEvent = typeof BoundaryStepDetailEvent.Type

export const BoundaryStepDetailArtifact = Schema.Struct({
  name: Schema.mutableKey(Schema.String),
  sizeBytes: Schema.mutableKey(Schema.Number),
  text: Schema.mutableKey(Schema.NullOr(Schema.String)),
  truncated: Schema.mutableKey(Schema.Boolean)
})
export type BoundaryStepDetailArtifact = typeof BoundaryStepDetailArtifact.Type

export const BoundaryStepDetail = Schema.Struct({
  runId: Schema.mutableKey(Schema.String),
  epochId: Schema.mutableKey(Schema.String),
  ordinal: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  attempt: Schema.mutableKey(Schema.Number),
  step: Schema.mutableKey(Schema.String),
  window: Schema.mutableKey(Schema.Struct({ from: Schema.mutableKey(Schema.NullOr(Schema.String)), to: Schema.mutableKey(Schema.NullOr(Schema.String)) })),
  stepWindow: Schema.mutableKey(Schema.Struct({ from: Schema.mutableKey(Schema.NullOr(Schema.String)), to: Schema.mutableKey(Schema.NullOr(Schema.String)) })),
  events: Schema.mutableKey(Schema.mutable(Schema.Array(BoundaryStepDetailEvent))),
  error: Schema.mutableKey(Schema.NullOr(Schema.String)),
  artifactDir: Schema.mutableKey(Schema.NullOr(Schema.String)),
  artifacts: Schema.mutableKey(Schema.mutable(Schema.Array(BoundaryStepDetailArtifact))),
  stderrLog: Schema.mutableKey(Schema.NullOr(Schema.Struct({ path: Schema.mutableKey(Schema.String), from: Schema.mutableKey(Schema.String), to: Schema.mutableKey(Schema.String), lines: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))), truncated: Schema.mutableKey(Schema.Boolean) })))
})
export type BoundaryStepDetail = typeof BoundaryStepDetail.Type
