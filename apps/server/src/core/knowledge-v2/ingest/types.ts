import { Schema } from "effect"

export interface LaneOptions {
  dryRun?: boolean;
  now?: () => string;
}

export const LaneCounts = Schema.Struct({
  inserted: Schema.mutableKey(Schema.Number),
  skipped: Schema.mutableKey(Schema.Number),
  tasksEnqueued: Schema.mutableKey(Schema.Number)
})
export type LaneCounts = typeof LaneCounts.Type

export const DiscordImportResult = Schema.Struct({
  ...LaneCounts.fields,
  channels: Schema.mutableKey(Schema.Number),
  watermark: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type DiscordImportResult = typeof DiscordImportResult.Type

export const WikiImportResult = Schema.Struct({
  ...LaneCounts.fields,
  pagesChanged: Schema.mutableKey(Schema.Number),
  watermark: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type WikiImportResult = typeof WikiImportResult.Type

export const PrImportResult = Schema.Struct({
  ...LaneCounts.fields,
  prsImported: Schema.mutableKey(Schema.Number),
  prsArchiveSkipped: Schema.mutableKey(Schema.Number),
  prsWithBotReport: Schema.mutableKey(Schema.Number),
  targetRowsInserted: Schema.mutableKey(Schema.Number),
  targetRowsSkippedUnresolved: Schema.mutableKey(Schema.Number),
  targetRowsSkippedUnresolvedSample: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ unit: Schema.mutableKey(Schema.String), symbol: Schema.mutableKey(Schema.String) })))),
  watermark: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type PrImportResult = typeof PrImportResult.Type

export const AttemptsImportResult = Schema.Struct({
  ...LaneCounts.fields,
  runs: Schema.mutableKey(Schema.Number),
  submissions: Schema.mutableKey(Schema.Number),
  skippedNoTarget: Schema.mutableKey(Schema.Number),
  skippedNoSignal: Schema.mutableKey(Schema.Number),
  watermark: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type AttemptsImportResult = typeof AttemptsImportResult.Type

export const ReconcileResult = Schema.Struct({
  reportRevision: Schema.mutableKey(Schema.String),
  report_digest: Schema.mutableKey(Schema.String),
  unitsInserted: Schema.mutableKey(Schema.Number),
  functionsInserted: Schema.mutableKey(Schema.Number),
  dataInserted: Schema.mutableKey(Schema.Number),
  refreshed: Schema.mutableKey(Schema.Number),
  unresolved: Schema.mutableKey(Schema.Number),
  statusesUpserted: Schema.mutableKey(Schema.Number),
  skippedMalformed: Schema.mutableKey(Schema.Number),
  skippedMalformedSample: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ unit: Schema.mutableKey(Schema.String), symbol: Schema.mutableKey(Schema.NullOr(Schema.String)), reason: Schema.mutableKey(Schema.String) })))),
  renames: Schema.mutableKey(Schema.Struct({ applied: Schema.mutableKey(Schema.Number), ambiguous: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ unit: Schema.mutableKey(Schema.String), address: Schema.mutableKey(Schema.String), unresolved: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))), inserted: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))), cross_unit: Schema.mutableKey(Schema.optionalKey(Schema.Literal(true))) })))), pairs: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ from_stable_key: Schema.mutableKey(Schema.String), to_stable_key: Schema.mutableKey(Schema.String), from_unit: Schema.mutableKey(Schema.String), to_unit: Schema.mutableKey(Schema.String), address: Schema.mutableKey(Schema.String), moved_rows: Schema.mutableKey(Schema.Struct({ fact: Schema.mutableKey(Schema.Number), link: Schema.mutableKey(Schema.Number), worker_run: Schema.mutableKey(Schema.Number), pull_request: Schema.mutableKey(Schema.Number), event: Schema.mutableKey(Schema.Number), subject_index_state: Schema.mutableKey(Schema.Number) })), fact_collisions: Schema.mutableKey(Schema.Number) })))), moved_units: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ from_unit: Schema.mutableKey(Schema.String), to_unit: Schema.mutableKey(Schema.String), targets: Schema.mutableKey(Schema.Number), entity_merged: Schema.mutableKey(Schema.Boolean), moved_rows: Schema.mutableKey(Schema.Struct({ target: Schema.mutableKey(Schema.Number), entity: Schema.mutableKey(Schema.Number), fact: Schema.mutableKey(Schema.Number), link: Schema.mutableKey(Schema.Number), pull_request: Schema.mutableKey(Schema.Number), subject_index_state: Schema.mutableKey(Schema.Number) })), fact_collisions: Schema.mutableKey(Schema.Number) })))) }))
})
export type ReconcileResult = typeof ReconcileResult.Type

export const EntityExtractResult = Schema.Struct({
  structs: Schema.mutableKey(Schema.Number),
  fields: Schema.mutableKey(Schema.Number),
  parameters: Schema.mutableKey(Schema.Number),
  skippedParameters: Schema.mutableKey(Schema.Number),
  skippedConstructs: Schema.mutableKey(Schema.Number),
  inserted: Schema.mutableKey(Schema.Number)
})
export type EntityExtractResult = typeof EntityExtractResult.Type
