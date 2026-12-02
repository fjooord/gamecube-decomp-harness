import { Schema } from "effect"

export const JsonObject = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))
export type JsonObject = typeof JsonObject.Type

export const GraphStatus = Schema.Union([Schema.Literal("accepted"), Schema.Literal("proposal"), Schema.Literal("rejected"), Schema.Literal("stale"), Schema.String])
export type GraphStatus = typeof GraphStatus.Type

export const KnownGraphEntityType = Schema.Literals(["address_reference", "decomp_standard", "function", "historical_tool_issue", "legacy_function", "mismatch_pattern", "mismatch_pattern_evidence", "object_unit", "pull_request", "source_file"])
export type KnownGraphEntityType = typeof KnownGraphEntityType.Type

// TODO(port:S-ALIAS) GraphEntityType stays a TypeScript type: it uses ``curated_${string}``, which has no exact Schema.
export type GraphEntityType = KnownGraphEntityType | `curated_${string}` | (string & {});

export const KnownGraphFactType = Schema.Literals(["call_graph_profile", "decomp_standard", "editability", "file_match_status", "function_status", "ghidra_xref_profile", "historical_function_hint", "historical_tool_issue", "mismatch_pattern", "mismatch_pattern_evidence", "opseq_analog_profile", "past_pr_file_rollup", "past_pr_key_file", "sibling_profile"])
export type KnownGraphFactType = typeof KnownGraphFactType.Type

// TODO(port:S-ALIAS) GraphFactType stays a TypeScript type: it uses ``curated_${string}``, which has no exact Schema.
export type GraphFactType = KnownGraphFactType | `curated_${string}` | (string & {});

export const KnownGraphEdgeType = Schema.Literals(["ANALOGOUS_TO", "CALLS", "COMPILES_TO", "CONTAINS", "EVIDENCED_BY_PR", "FUNCTION_HAS_MISMATCH_PATTERN", "HAS_CURATED_KNOWLEDGE", "HAS_CURATED_PR_LESSON", "HAS_CURATED_WORKER_LESSON", "HAS_DECOMP_STANDARD", "HAS_HISTORICAL_FUNCTION_HINT", "HAS_HISTORICAL_TOOL_LESSON", "HAS_MISMATCH_PATTERN", "HAS_MISMATCH_PATTERN_EVIDENCE", "HAS_RESOURCE_EVIDENCE", "HAS_SOURCE_UPDATE_PROPOSAL", "MENTIONED_IN_HISTORICAL_TOOL_ISSUE", "REFERENCES_DATA", "SIBLING_OF", "TOUCHED_BY_PR"])
export type KnownGraphEdgeType = typeof KnownGraphEdgeType.Type

// TODO(port:S-ALIAS) GraphEdgeType stays a TypeScript type: it uses `string & {}`, which has no exact Schema.
export type GraphEdgeType = KnownGraphEdgeType | (string & {});

// TODO(port:S-STRUCT) EditabilityPayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface EditabilityPayload extends JsonObject {
  mode?: "editable" | "read_only_complete" | "locked" | "blocked" | "unknown";
  reason?: string;
}

// TODO(port:S-STRUCT) FunctionStatusPayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface FunctionStatusPayload extends JsonObject {
  unit?: string;
  sourcePath?: string;
  source_path?: string;
  symbol?: string;
  size?: number;
  fuzzy?: number;
  address?: string;
}

// TODO(port:S-STRUCT) FileMatchStatusPayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface FileMatchStatusPayload extends JsonObject {
  source_path?: string;
  units?: string[];
  function_count?: number;
  unmatched_function_count?: number;
  matched_function_count?: number;
  editability?: EditabilityPayload;
  functions?: JsonObject[];
  unmatched_functions?: JsonObject[];
}

// TODO(port:S-STRUCT) PastPrFileRollupPayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface PastPrFileRollupPayload extends JsonObject {
  source_path?: string;
  touching_pr_count?: number;
  touching_prs?: JsonObject[];
  review_risks?: unknown[];
  tactics?: unknown[];
}

// TODO(port:S-STRUCT) SourceFilePayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface SourceFilePayload extends JsonObject {
  source_path?: string;
  units?: string[];
  function_count?: number;
  unmatched_function_count?: number;
  matched_function_count?: number;
  editability?: EditabilityPayload;
}

// TODO(port:S-STRUCT) FunctionEntityPayload stays a TypeScript type: it uses FunctionStatusPayload, which stays a TypeScript type.
export interface FunctionEntityPayload extends FunctionStatusPayload {}

// TODO(port:S-STRUCT) ObjectUnitPayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface ObjectUnitPayload extends JsonObject {
  unit?: string;
  source_path?: string;
}

// TODO(port:S-STRUCT) PullRequestPayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface PullRequestPayload extends JsonObject {
  pr?: number;
  title?: string;
  state?: string;
  author?: string;
  created_at?: string;
  merged_at?: string;
  url?: string;
  source_version_id?: string;
}

// TODO(port:S-STRUCT) MismatchPatternPayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface MismatchPatternPayload extends JsonObject {
  id?: string;
  title?: string;
  category?: string;
  symptoms?: string[];
  tactics?: string[];
  evidence_count?: number;
  evidence_refs?: string[];
}

// TODO(port:S-STRUCT) MismatchPatternEvidencePayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface MismatchPatternEvidencePayload extends JsonObject {
  pattern_id?: string;
  evidence_id?: string;
  kind?: string;
  title?: string;
  evidence_ref?: string;
  source_paths?: string[];
  unit?: string | null;
  symbol?: string | null;
  pr?: number | null;
  text?: string;
}

// TODO(port:S-STRUCT) OpseqAnalogProfilePayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface OpseqAnalogProfilePayload extends JsonObject {
  source?: JsonObject;
  analog_count?: number;
  best_score?: number;
  exact_analog_count?: number;
  matched_analog_count?: number;
  top_analogs?: JsonObject[];
}

// TODO(port:S-STRUCT) GhidraXrefProfilePayload stays a TypeScript type: it extends JsonObject, which is not a struct.
export interface GhidraXrefProfilePayload extends JsonObject {
  source?: JsonObject;
  xref_count?: number;
  call_count?: number;
  data_ref_count?: number;
  other_ref_count?: number;
  resolved_target_count?: number;
  top_calls?: JsonObject[];
  top_data_refs?: JsonObject[];
  top_other_refs?: JsonObject[];
}

// TODO(port:S-STRUCT) GraphEntityPayloadByType stays a TypeScript type: it uses FunctionEntityPayload, which stays a TypeScript type.
export type GraphEntityPayloadByType = {
  function: FunctionEntityPayload;
  mismatch_pattern: MismatchPatternPayload;
  mismatch_pattern_evidence: MismatchPatternEvidencePayload;
  object_unit: ObjectUnitPayload;
  pull_request: PullRequestPayload;
  source_file: SourceFilePayload;
};

// TODO(port:S-STRUCT) GraphFactPayloadByType stays a TypeScript type: it uses EditabilityPayload, which stays a TypeScript type.
export type GraphFactPayloadByType = {
  editability: EditabilityPayload;
  file_match_status: FileMatchStatusPayload;
  function_status: FunctionStatusPayload;
  ghidra_xref_profile: GhidraXrefProfilePayload;
  mismatch_pattern: MismatchPatternPayload;
  mismatch_pattern_evidence: MismatchPatternEvidencePayload;
  opseq_analog_profile: OpseqAnalogProfilePayload;
  past_pr_file_rollup: PastPrFileRollupPayload;
};

export type GraphEntityPayload<TType extends string = string> = TType extends keyof GraphEntityPayloadByType
  ? GraphEntityPayloadByType[TType]
  : JsonObject;

export type GraphFactPayload<TType extends string = string> = TType extends keyof GraphFactPayloadByType ? GraphFactPayloadByType[TType] : JsonObject;

export const KnowledgeGraphPayload = JsonObject
export type KnowledgeGraphPayload = typeof KnowledgeGraphPayload.Type

export function graphPayload(value: unknown): JsonObject {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
  } catch {
    return {};
  }
}

export function graphEntityPayload<TType extends string>(entityType: TType, value: unknown): GraphEntityPayload<TType> {
  void entityType;
  return graphPayload(value) as GraphEntityPayload<TType>;
}

export function graphFactPayload<TType extends string>(factType: TType, value: unknown): GraphFactPayload<TType> {
  void factType;
  return graphPayload(value) as GraphFactPayload<TType>;
}
