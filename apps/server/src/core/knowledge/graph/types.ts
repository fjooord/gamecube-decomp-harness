import type { GraphEdgeType, GraphEntityPayload, GraphEntityType, GraphFactPayload, GraphFactType, GraphStatus } from "./payloads.js";
import { Schema } from "effect"

export const SourceKind = Schema.Literals(["code_graph", "pr_corpus", "document", "csv_corpus", "external_mirror", "tool_evidence"])
export type SourceKind = typeof SourceKind.Type

export const TrustTier = Schema.Literals(["canonical", "local", "reference", "historical", "external_hint", "tool_evidence"])
export type TrustTier = typeof TrustTier.Type

export const SourceSection = Schema.Literals(["injectable", "rag_search", "code_context"])
export type SourceSection = typeof SourceSection.Type

export const SourceAccessMode = Schema.Literals(["address_lookup", "editability", "file_card", "file_edges", "global_injection", "graph_search", "instruction_lookup", "offset_lookup", "path_scoped_injection", "proposal_listing", "refreshable_corpus", "resolve_for_path", "review_risks", "source_search", "symbol_lookup", "topic_lookup", "worker_bootstrap"])
export type SourceAccessMode = typeof SourceAccessMode.Type

export const SourceDescriptor = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  kind: Schema.mutableKey(SourceKind),
  title: Schema.mutableKey(Schema.String),
  trust_tier: Schema.mutableKey(TrustTier),
  freshness: Schema.mutableKey(Schema.Literals(["current_checkout", "generated", "snapshot", "refreshable", "live"])),
  section: Schema.mutableKey(Schema.optionalKey(SourceSection)),
  access_modes: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(SourceAccessMode)))),
  active: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  path: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  data_paths: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  index_outputs: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  commands: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))),
  capabilities: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  description: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type SourceDescriptor = typeof SourceDescriptor.Type

// TODO(port:S-STRUCT) SourceRegistryObject stays a TypeScript type: it mixes an index signature with named keys.
export interface SourceRegistryObject {
  id: string;
  path?: string;
  section?: SourceSection;
  active?: boolean;
  access_modes?: SourceAccessMode[];
  reason?: string;
  [key: string]: unknown;
}

// TODO(port:S-ALIAS) SourceRegistryEntry stays a TypeScript type: it uses SourceRegistryObject, which stays a TypeScript type.
export type SourceRegistryEntry = string | SourceRegistryObject;

export const ToolDescriptor = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  title: Schema.mutableKey(Schema.String),
  trust_tier: Schema.mutableKey(TrustTier),
  commands: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))),
  capabilities: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  category: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  description: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  path: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  process_role: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  usage: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))
})
export type ToolDescriptor = typeof ToolDescriptor.Type

// TODO(port:S-STRUCT) ToolRegistryObject stays a TypeScript type: it mixes an index signature with named keys.
export interface ToolRegistryObject {
  id: string;
  path?: string;
  category?: string;
  process_role?: string;
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

// TODO(port:S-ALIAS) ToolRegistryEntry stays a TypeScript type: it uses ToolRegistryObject, which stays a TypeScript type.
export type ToolRegistryEntry = string | ToolRegistryObject;

export interface GraphEntity<TType extends GraphEntityType = GraphEntityType> {
  id: string;
  entityType: TType;
  stableKey: string;
  payload: GraphEntityPayload<TType>;
  replace?: boolean;
}

export interface GraphFact<TType extends GraphFactType = GraphFactType> {
  id: string;
  entityId: string;
  factType: TType;
  payload: GraphFactPayload<TType>;
  confidence: number;
  trustTier: TrustTier;
  evidenceRef: string;
  sourceVersionId: string;
  status?: GraphStatus;
}

// TODO(port:S-STRUCT) GraphEdge stays a TypeScript type: it uses the imported type GraphEdgeType.
export interface GraphEdge {
  id: string;
  fromEntityId: string;
  edgeType: GraphEdgeType;
  toEntityId: string;
  weight: number;
  evidenceRef: string;
  sourceVersionId: string;
  status?: GraphStatus;
}

export const SearchChunk = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  sourceVersionId: Schema.mutableKey(Schema.String),
  sourceId: Schema.mutableKey(Schema.String),
  entityId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  title: Schema.mutableKey(Schema.String),
  text: Schema.mutableKey(Schema.String),
  evidenceRef: Schema.mutableKey(Schema.String),
  payload: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))
})
export type SearchChunk = typeof SearchChunk.Type

// TODO(port:S-STRUCT) GraphRecords stays a TypeScript type: it uses GraphEntity, which stays a TypeScript type.
export interface GraphRecords {
  sourceVersion: {
    id: string;
    sourceId: string;
    contentHash: string;
    sourcePaths: string[];
  };
  entities: GraphEntity[];
  facts: GraphFact[];
  edges: GraphEdge[];
  chunks: SearchChunk[];
}

export const FileGraphCard = Schema.Struct({
  entity_id: Schema.mutableKey(Schema.String),
  source_path: Schema.mutableKey(Schema.String),
  editability: Schema.mutableKey(Schema.Struct({ mode: Schema.mutableKey(Schema.Literals(["editable", "read_only_complete", "locked", "blocked", "unknown"])), reason: Schema.mutableKey(Schema.String) })),
  match_status: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))),
  units: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))),
  functions: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))),
  pr_history: Schema.mutableKey(Schema.Struct({ touching_prs: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))), review_risks: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))), tactics: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))) })),
  resource_hits: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))),
  mismatch_patterns: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))),
  tool_hits: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))),
  callers: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))),
  callees: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))),
  data_references: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)))))
})
export type FileGraphCard = typeof FileGraphCard.Type

export const RelatedFunctionsQuery = Schema.Struct({
  sourcePath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  unit: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  symbol: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  entityId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  limit: Schema.mutableKey(Schema.optionalKey(Schema.Number))
})
export type RelatedFunctionsQuery = typeof RelatedFunctionsQuery.Type

export const RelatedFunctionsResult = Schema.Struct({
  query: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))),
  resolved_function_count: Schema.mutableKey(Schema.Number),
  functions: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ entity_id: Schema.mutableKey(Schema.String), function: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))), opseq_analogs: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))), callers: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))), callees: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))), data_references: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))))) }))))
})
export type RelatedFunctionsResult = typeof RelatedFunctionsResult.Type

export const SearchResult = Schema.Struct({
  source_id: Schema.mutableKey(Schema.String),
  result_id: Schema.mutableKey(Schema.String),
  title: Schema.mutableKey(Schema.String),
  snippet: Schema.mutableKey(Schema.String),
  evidence_ref: Schema.mutableKey(Schema.String),
  entity_id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  confidence: Schema.mutableKey(Schema.Number),
  trust_tier: Schema.mutableKey(TrustTier)
})
export type SearchResult = typeof SearchResult.Type
