// Record shapes of the advisory calibration dataset (plan §6.9). Every file
// under `analysis/advisory-adjudication/` (or a `--dir`) holds one of these:
// `candidates.jsonl` and `synthetic.jsonl` hold items, `notes.jsonl` the
// worker notes, `extractions.jsonl` the extracted justifications,
// `proposals.jsonl` the model label proposals, `labels.jsonl` the human
// labels, `split.json` the grouped split, `runs/<model>/<iso>.jsonl` the
// scored probabilities, and `reports/<iso>.{json,md}` the calibration reports.

import { Schema } from "effect"

export const HumanLabel = Schema.Literals(["justified", "unjustified"])
export type HumanLabel = typeof HumanLabel.Type
/** A review keypress: `j`, `u` or `s`. A skip never counts as a label. */
export const ReviewLabel = Schema.Union([HumanLabel, Schema.Literal("skip")])
export type ReviewLabel = typeof ReviewLabel.Type
export const ProposedLabel = Schema.Literals(["justified", "unjustified", "unclear"])
export type ProposedLabel = typeof ProposedLabel.Type
export const SplitSide = Schema.Literals(["selection", "heldout"])
export type SplitSide = typeof SplitSide.Type
export const ItemSource = Schema.Literals(["history", "shadow", "synthetic"])
export type ItemSource = typeof ItemSource.Type
export const CalibrationEngine = Schema.Literals(["live", "replay", "fake"])
export type CalibrationEngine = typeof CalibrationEngine.Type
export const CALIBRATION_ENGINES: readonly CalibrationEngine[] = ["live", "replay", "fake"];

export const CodeFacts = Schema.Struct({
  exact: Schema.mutableKey(Schema.Boolean),
  old_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  new_score: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
export type CodeFacts = typeof CodeFacts.Type

/** The scanner finding an item is about (a `detail.llm_review` warning or info finding). */
export const CalibrationFinding = Schema.Struct({
  rule_id: Schema.mutableKey(Schema.String),
  severity: Schema.mutableKey(Schema.Literals(["warning", "info"])),
  standard_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  file: Schema.mutableKey(Schema.String),
  line: Schema.mutableKey(Schema.Number),
  excerpt: Schema.mutableKey(Schema.String),
  message: Schema.mutableKey(Schema.String),
  detail: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))
})
export type CalibrationFinding = typeof CalibrationFinding.Type

/**
 * One evaluation item: one advisory of one checkpoint (identity: the `af2`
 * fingerprint plus the checkpoint), or one synthetic justification written
 * for a real item's hunk.
 */
export const CalibrationItem = Schema.Struct({
  schema: Schema.mutableKey(Schema.Literal("advisory_calibration_item_v1")),
  /** `adv-<hex>` (real) or `syn-<hex>` (synthetic). */
  id: Schema.mutableKey(Schema.String),
  source: Schema.mutableKey(ItemSource),
  synthetic: Schema.mutableKey(Schema.Boolean),
  fingerprint: Schema.mutableKey(Schema.String),
  /** null when no checkpoint row matched the attempt. */
  checkpoint_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  run_id: Schema.mutableKey(Schema.String),
  worker_state_id: Schema.mutableKey(Schema.String),
  attempt_index: Schema.mutableKey(Schema.Number),
  target_key: Schema.mutableKey(Schema.String),
  finding: Schema.mutableKey(CalibrationFinding),
  /** The complete flagged line from the attempt patch (the excerpt is truncated at 240 characters). */
  full_line: Schema.mutableKey(Schema.String),
  /** The bounded patch hunk around the flagged line, or null when the patch has none. */
  hunk: Schema.mutableKey(Schema.NullOr(Schema.String)),
  /** Key into `notes.jsonl`; null when no note was found. */
  note_key: Schema.mutableKey(Schema.NullOr(Schema.String)),
  code_facts: Schema.mutableKey(CodeFacts),
  /** sha256(target_key + "\n" + rule_id + "\n" + normalizeCode(full_line)): the evidence group before merging. */
  group_key: Schema.mutableKey(Schema.String),
  /** Synthetic only: the real item whose hunk the justification was written for. */
  source_item_id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  /** Synthetic only: the quality SynthesizeJustification was asked for. */
  quality: Schema.mutableKey(Schema.optionalKey(Schema.Literals(["good", "bad"]))),
  /** Synthetic only: the generated justification. Real items take theirs from `extractions.jsonl`. */
  justification: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  /** Synthetic only: why the generated justification is good or bad (for the reviewer). */
  rationale: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  /** Offline fixtures only: the probability `--engine fake` answers for this item. */
  fixture_p: Schema.mutableKey(Schema.optionalKey(Schema.Number))
})
export type CalibrationItem = typeof CalibrationItem.Type

/** One worker note, shared by every item of its checkpoint. */
export const NoteRecord = Schema.Struct({
  key: Schema.mutableKey(Schema.String),
  checkpoint_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  worker_state_id: Schema.mutableKey(Schema.String),
  attempt_index: Schema.mutableKey(Schema.Number),
  /** `agent_output`: the worker's final message file; `agent_note`: the parsed note stored on the checkpoint. */
  source: Schema.mutableKey(Schema.Literals(["agent_output", "agent_note"])),
  /** sha256 of the sanitized text. */
  sha256: Schema.mutableKey(Schema.String),
  text: Schema.mutableKey(Schema.String)
})
export type NoteRecord = typeof NoteRecord.Type

export const ExtractionRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  justification: Schema.mutableKey(Schema.NullOr(Schema.String)),
  evidence: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  kept: Schema.mutableKey(Schema.Boolean),
  structured_field_used: Schema.mutableKey(Schema.Boolean),
  source: Schema.mutableKey(Schema.Literals(["extract", "shadow", "fixture"])),
  model: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  run_id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  extracted_at: Schema.mutableKey(Schema.String)
})
export type ExtractionRecord = typeof ExtractionRecord.Type

export const ProposalRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  label: Schema.mutableKey(ProposedLabel),
  rationale: Schema.mutableKey(Schema.String),
  model: Schema.mutableKey(Schema.String),
  run_id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  proposed_at: Schema.mutableKey(Schema.String)
})
export type ProposalRecord = typeof ProposalRecord.Type

export const LabelRecord = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  label: Schema.mutableKey(ReviewLabel),
  labeler: Schema.mutableKey(Schema.Literal("human")),
  reviewer: Schema.mutableKey(Schema.String),
  proposed_label: Schema.mutableKey(Schema.NullOr(ProposedLabel)),
  /** proposed_label === label; null without a proposal or for a skip. */
  agreed: Schema.mutableKey(Schema.NullOr(Schema.Boolean)),
  synthetic: Schema.mutableKey(Schema.Boolean),
  /** The item's split group when it was labelled; null before the first split. */
  group: Schema.mutableKey(Schema.NullOr(Schema.String)),
  labeled_at: Schema.mutableKey(Schema.String)
})
export type LabelRecord = typeof LabelRecord.Type

export const SplitFile = Schema.Struct({
  schema: Schema.mutableKey(Schema.Literal("advisory_calibration_split_v1")),
  /** Fixed at the first split so the assignment is stable as labels and items grow. */
  salt: Schema.mutableKey(Schema.String),
  heldout_percent: Schema.mutableKey(Schema.Number),
  /** Side of every base group (`group_key`) ever assigned: the record that keeps sides stable. */
  base_groups: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(SplitSide))),
  /** Item id → merged group id. */
  items: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))),
  /** Merged group id → side. */
  components: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(SplitSide))),
  /** Merged groups whose base groups had been assigned to both sides; forced to selection. */
  conflicts: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
export type SplitFile = typeof SplitFile.Type

/** One scored item of `runs/<model>/<iso>.jsonl`. */
export const ProbabilityRow = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  /** null when the decision abstained for an engine error or refusal. */
  probability: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  served_model: Schema.mutableKey(Schema.NullOr(Schema.String)),
  abstain_reason: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type ProbabilityRow = typeof ProbabilityRow.Type
