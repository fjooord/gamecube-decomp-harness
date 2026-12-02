import { Schema } from "effect"

export const BoardMeasures = Schema.Struct({
  /** Completion figures are null when steering evidence cannot bound them. */
  fuzzy_match_percent: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  matched_code_percent: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  complete_code_percent: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  matched_functions_percent: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  total_units: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  complete_units: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  unmatched_targets: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  /**
   * Steering-gated games with active `unverified_match` rows: the separate
   * "100% but unverified" figure, withheld from every count above. Presence marks
   * the measures as adjusted (see board/unverified-measures.ts). A figure that
   * cannot be bounded without a denominator is null in the JSON (unknown).
   */
  unverified_functions: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  unverified_code: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  unverified_code_percent: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  unverified_targets: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  unverified_fuzzy_percent: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  unverified_complete_units: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.Number))),
  unverified_unbounded: Schema.mutableKey(Schema.optionalKey(Schema.Boolean))
})
export type BoardMeasures = typeof BoardMeasures.Type

/** A class a function's target code constructs (or uses the vtable/RTTI of) whose owner unit is not decompiled. */
export const ReadinessClassRef = Schema.Struct({
  class: Schema.mutableKey(Schema.String),
  owner_unit: Schema.mutableKey(Schema.NullOr(Schema.String)),
  kind: Schema.mutableKey(Schema.String)
})
export type ReadinessClassRef = typeof ReadinessClassRef.Type

export const ReadinessFunctionState = Schema.Literals(["ready", "deferred", "blocked"])
export type ReadinessFunctionState = typeof ReadinessFunctionState.Type

/** Class readiness of one target at the epoch-start revision (`readiness.py index`). */
export const TargetReadiness = Schema.Struct({
  state: Schema.mutableKey(ReadinessFunctionState),
  unmet: Schema.mutableKey(Schema.mutable(Schema.Array(ReadinessClassRef))),
  unresolved: Schema.mutableKey(Schema.mutable(Schema.Array(ReadinessClassRef)))
})
export type TargetReadiness = typeof TargetReadiness.Type

export const TargetCandidate = Schema.Struct({
  unit: Schema.mutableKey(Schema.String),
  sourcePath: Schema.mutableKey(Schema.String),
  symbol: Schema.mutableKey(Schema.String),
  size: Schema.mutableKey(Schema.Number),
  fuzzy: Schema.mutableKey(Schema.Number),
  kind: Schema.mutableKey(Schema.Literals(["function", "section"])),
  /** Set only when ordering is active and the target has not-ready or unresolved classes. */
  readiness: Schema.mutableKey(Schema.optionalKey(TargetReadiness)),
  /**
   * `unverified_match`: the steering backfill could not certify the function's
   * code (often already 100%). Claimable, never done; admitted ahead of untouched targets.
   */
  verification: Schema.mutableKey(Schema.optionalKey(Schema.Literal("unverified_match")))
})
export type TargetCandidate = typeof TargetCandidate.Type

/** Why a candidate is held out: its classes are not ready, readiness could not be loaded, or the loaded index does not list it. */
export const BlockedCandidateReason = Schema.Literals(["not_ready", "readiness_unavailable", "not_in_index"])
export type BlockedCandidateReason = typeof BlockedCandidateReason.Type

export const BlockedCandidate = Schema.Struct({
  key: Schema.mutableKey(Schema.String),
  unit: Schema.mutableKey(Schema.String),
  symbol: Schema.mutableKey(Schema.String),
  sourcePath: Schema.mutableKey(Schema.String),
  size: Schema.mutableKey(Schema.Number),
  fuzzy: Schema.mutableKey(Schema.Number),
  reason: Schema.mutableKey(BlockedCandidateReason),
  unmet: Schema.mutableKey(Schema.mutable(Schema.Array(ReadinessClassRef)))
})
export type BlockedCandidate = typeof BlockedCandidate.Type

export const BoardReadinessSummary = Schema.Struct({
  mode: Schema.mutableKey(Schema.Literals(["shadow", "enforce"])),
  /** Identity of the readiness index the board used; null when it was unavailable. */
  identity: Schema.mutableKey(Schema.NullOr(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))),
  rev: Schema.mutableKey(Schema.NullOr(Schema.String)),
  /** Loader failure (`readiness_unavailable`); gated functions are blocked in enforce. */
  unavailable: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type BoardReadinessSummary = typeof BoardReadinessSummary.Type

export const BoardSnapshot = Schema.Struct({
  generatedAt: Schema.mutableKey(Schema.String),
  reportPath: Schema.mutableKey(Schema.String),
  objdiffPath: Schema.mutableKey(Schema.String),
  measures: Schema.mutableKey(BoardMeasures),
  candidates: Schema.mutableKey(Schema.mutable(Schema.Array(TargetCandidate))),
  /** Enforce: order-gated candidates with unmet classes (or readiness unavailable); never admitted. */
  blocked: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(BlockedCandidate)))),
  /** Enforce: `unit::symbol` keys admitted after every ready candidate. */
  deferred: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  /** Shadow: what enforce would block; nothing is held back. */
  wouldBlock: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(BlockedCandidate)))),
  /** Shadow: what enforce would defer; order is unchanged. */
  wouldDefer: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  readiness: Schema.mutableKey(Schema.optionalKey(BoardReadinessSummary))
})
export type BoardSnapshot = typeof BoardSnapshot.Type
