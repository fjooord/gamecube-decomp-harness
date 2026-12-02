// Metadata records of llm_review advisory adjudication (plan §6.4, §6.5):
// the worker's data-only candidate (`metadata.llm_review_candidate`) and the
// adjudication result (`metadata.llm_review_adjudication`, also the candidate's
// `inline_result` in enforce). Both are JSON stored on worker_checkpoints.
import type { AdvisoryAdjudicationMode } from "@server/core/game-registry/runtime-options.js";
import type { QaScanFinding } from "@server/core/validation/qa/scan-diff.js";
import { Schema } from "effect"

export const LlmReviewIneligibleReason = Schema.Literals(["not-advisory-only", "pre-qa-failed", "review-lint-failed", "out-of-write-set", "no-kernel-run"])
export type LlmReviewIneligibleReason = typeof LlmReviewIneligibleReason.Type

/** A type alias (not an interface) so it stays assignable to a decision's JSON state. */
export const LlmReviewCodeFacts = Schema.Struct({
  exact: Schema.mutableKey(Schema.Boolean),
  old_score: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  new_score: Schema.mutableKey(Schema.NullOr(Schema.Number))
})
export type LlmReviewCodeFacts = typeof LlmReviewCodeFacts.Type

/** The worker's kernel run the adjudication nests under. */
export const LlmReviewKernelRun = Schema.Struct({
  run_id: Schema.mutableKey(Schema.String),
  container_id: Schema.mutableKey(Schema.String),
  pi_session_id: Schema.mutableKey(Schema.String)
})
export type LlmReviewKernelRun = typeof LlmReviewKernelRun.Type

// TODO(port:S-STRUCT) LlmReviewCandidate stays a TypeScript type: it uses the imported type AdvisoryAdjudicationMode.
export interface LlmReviewCandidate {
  schema: "llm_review_candidate_v1";
  /** Effective mode (after `effectiveMode`). */
  mode: "shadow" | "enforce";
  /** The configured mode; differs from `mode` when enforce was downgraded to shadow. */
  requested_mode?: AdvisoryAdjudicationMode;
  downgraded_reason?: string;
  eligible: boolean;
  ineligible_reason?: LlmReviewIneligibleReason;
  pre_qa: { status: string; reasons: string[] };
  /** Shadow: always "not-run" (today's branch skips it for a QA-failed attempt). */
  post_return_check: "not-run" | "passed" | "failed";
  /** `detail.llm_review` findings, warning and info. Fingerprint null in shadow (the lane computes af2 from the patch). */
  advisories: Array<{ fingerprint: string | null; finding: QaScanFinding }>;
  kernel: LlmReviewKernelRun | null;
  attempt_index: number;
  agent_output_path: string | null;
  /** The attempt's qa_diff.patch. */
  scan_path: string | null;
  code_facts: LlmReviewCodeFacts;
  /** Enforce only. */
  inline_result?: AdvisoryAdjudication;
}

/**
 * pass: every warning accepted. fail: at least one warning rejected.
 * abstain: none rejected, at least one undecided at low confidence.
 * error: none rejected, at least one could not be adjudicated (reviewer
 * unavailable, timeout, missing evidence, insufficient time).
 */
export const AdvisoryVerdict = Schema.Literals(["pass", "fail", "abstain", "error"])
export type AdvisoryVerdict = typeof AdvisoryVerdict.Type

/** "noted" for info advisories, which are recorded from extraction only and never block. */
export const AdvisoryResult = Schema.Literals(["pass", "fail", "abstain", "noted"])
export type AdvisoryResult = typeof AdvisoryResult.Type

export const AdvisoryFailReason = Schema.Literals(["justification-missing", "judged-unjustified", "judge-rejected", "evidence-unreadable"])
export type AdvisoryFailReason = typeof AdvisoryFailReason.Type

export const AdvisoryAbstainReason = Schema.Literals(["low-confidence", "refusal", "engine-error", "kernel-error", "aborted", "skipped", "served-model-unverified", "extraction-error", "insufficient-time", "no-kernel-run", "no-node-kernel", "evidence-missing", "ineligible", "no-thresholds", "exception"])
export type AdvisoryAbstainReason = typeof AdvisoryAbstainReason.Type

export const AdjudicatedAdvisory = Schema.Struct({
  /** af2 fingerprint of the complete flagged line; null when that line is unreadable from the patch. */
  fingerprint: Schema.mutableKey(Schema.NullOr(Schema.String)),
  rule_id: Schema.mutableKey(Schema.String),
  standard_id: Schema.mutableKey(Schema.NullOr(Schema.String)),
  severity: Schema.mutableKey(Schema.Literals(["warning", "info"])),
  file: Schema.mutableKey(Schema.String),
  line: Schema.mutableKey(Schema.Number),
  excerpt: Schema.mutableKey(Schema.String),
  /** Bounded hunk kept for the librarian payload (A3-F7). */
  hunk: Schema.mutableKey(Schema.NullOr(Schema.String)),
  hunk_sha256: Schema.mutableKey(Schema.NullOr(Schema.String)),
  justification: Schema.mutableKey(Schema.NullOr(Schema.String)),
  evidence: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  result: Schema.mutableKey(AdvisoryResult),
  fail_reason: Schema.mutableKey(Schema.optionalKey(AdvisoryFailReason)),
  probability: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  abstain_reason: Schema.mutableKey(Schema.optionalKey(AdvisoryAbstainReason)),
  /** The decision; engine, served model and confidence source are known for answered (done) decisions only. */
  decision: Schema.mutableKey(Schema.optionalKey(Schema.Struct({ run_id: Schema.mutableKey(Schema.String), engine: Schema.mutableKey(Schema.optionalKey(Schema.String)), served_model: Schema.mutableKey(Schema.optionalKey(Schema.String)), confidence_source: Schema.mutableKey(Schema.optionalKey(Schema.String)), thresholds: Schema.mutableKey(Schema.Struct({ passAt: Schema.mutableKey(Schema.Number), failAt: Schema.mutableKey(Schema.Number) })) }))),
  /** Escalation judge (enforce, `escalateLowConfidence`); run_id absent when the call replayed. */
  judge: Schema.mutableKey(Schema.optionalKey(Schema.Struct({ verdict: Schema.mutableKey(Schema.String), rationale: Schema.mutableKey(Schema.String), run_id: Schema.mutableKey(Schema.optionalKey(Schema.String)) })))
})
export type AdjudicatedAdvisory = typeof AdjudicatedAdvisory.Type

export const AdvisoryAdjudication = Schema.Struct({
  schema: Schema.mutableKey(Schema.Literal("llm_review_adjudication_v1")),
  requested_mode: Schema.mutableKey(Schema.Literals(["shadow", "enforce"])),
  mode: Schema.mutableKey(Schema.Literals(["shadow", "enforce"])),
  downgraded_reason: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  verdict: Schema.mutableKey(AdvisoryVerdict),
  /** True only in enforce. */
  applied: Schema.mutableKey(Schema.Boolean),
  advisories: Schema.mutableKey(Schema.mutable(Schema.Array(AdjudicatedAdvisory))),
  /** Warnings accepted on their own (enforce writes accepted_advisory rows only when `verdict` is "pass"). */
  accepted_fingerprints: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  extraction: Schema.mutableKey(Schema.Struct({ status: Schema.mutableKey(Schema.Literals(["ok", "error", "skipped"])), run_id: Schema.mutableKey(Schema.optionalKey(Schema.String)), error_kind: Schema.mutableKey(Schema.optionalKey(Schema.String)), structured_field_used: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)) })),
  gate_span_id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  sources: Schema.mutableKey(Schema.Struct({ note_sha256: Schema.mutableKey(Schema.NullOr(Schema.String)), patch_sha256: Schema.mutableKey(Schema.NullOr(Schema.String)) })),
  model: Schema.mutableKey(Schema.Struct({ requested: Schema.mutableKey(Schema.String), served: Schema.mutableKey(Schema.optionalKey(Schema.String)) })),
  thresholds: Schema.mutableKey(Schema.Struct({ passAt: Schema.mutableKey(Schema.Number), failAt: Schema.mutableKey(Schema.Number), qualification: Schema.mutableKey(Schema.String) })),
  /** Enforce only. */
  budget_ms: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  duration_ms: Schema.mutableKey(Schema.Number),
  /** Exception class and message, or a "reviewer-unavailable: <kind>" / "evidence-missing: <file>" code; never payloads. */
  error: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  /**
   * An infrastructure failure (node kernel missing, kernel write failure,
   * unexpected exception), not an engine result: the shadow lane retries the
   * job; enforce fails closed regardless.
   */
  retryable: Schema.mutableKey(Schema.optionalKey(Schema.Boolean))
})
export type AdvisoryAdjudication = typeof AdvisoryAdjudication.Type
