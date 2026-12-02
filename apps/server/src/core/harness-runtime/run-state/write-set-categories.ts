import { Schema } from "effect"

export const WriteSetCategory = Schema.Literals(["target-source", "config-metadata", "owning-header", "foreign-source", "other"])
export type WriteSetCategory = typeof WriteSetCategory.Type

export const WriteSetEntry = Schema.Struct({
  path: Schema.mutableKey(Schema.String),
  category: Schema.mutableKey(WriteSetCategory),
  rung: Schema.mutableKey(Schema.Literals([1, 2, 3, 4])),
  addedBy: Schema.mutableKey(Schema.Literals(["claim", "widening"])),
  wideningId: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type WriteSetEntry = typeof WriteSetEntry.Type

// TODO(port:S-STRUCT) WideningRequest stays a TypeScript type: it uses the generic type `Exclude<WriteSetCategory, "target-source" | "other">`.
export interface WideningRequest {
  schema_version: "write_set_widening_request_v1";
  paths: string[];
  category: Exclude<WriteSetCategory, "target-source" | "other">;
  rung: 2 | 3 | 4;
  evidence: {
    mismatched_declaration: {
      symbol: string;
      current: string;
      required: string;
      expected_owner: string;
    };
    objdiff: {
      unit: string;
      score_without: number;
      score_with: number | null;
      artifact_path?: string;
    };
    ladder_evidence: {
      rung1_in_slice: string;
      rung2_config?: string;
      rung3_header?: string;
    };
  };
}

export const WideningDecision = Schema.Struct({
  schema_version: Schema.mutableKey(Schema.Literal("write_set_widening_decision_v1")),
  wideningId: Schema.mutableKey(Schema.String),
  status: Schema.mutableKey(Schema.Literals(["approved", "denied", "routed_cross_module"])),
  approvedPaths: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  validationTier: Schema.mutableKey(Schema.Literals([2, 3, 4])),
  reason: Schema.mutableKey(Schema.String),
  decidedBy: Schema.mutableKey(Schema.Literals(["runner-policy", "cross-module-lane", "operator"])),
  /**
   * Ordering shadow only: the rung-3 readiness denial enforce would have
   * applied. The decision itself is unchanged (shadow never changes outcomes).
   */
  wouldDeny: Schema.mutableKey(Schema.optionalKey(Schema.Struct({ classes: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.Struct({ class: Schema.mutableKey(Schema.String), owner_unit: Schema.mutableKey(Schema.NullOr(Schema.String)), state: Schema.mutableKey(Schema.String) })))), reason: Schema.mutableKey(Schema.String) })))
})
export type WideningDecision = typeof WideningDecision.Type

function normalizeRepoPath(path: string): string {
  return path.trim().replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/{2,}/g, "/");
}

export function categorizePath(path: string, sourcePath: string): WriteSetCategory {
  const normalizedPath = normalizeRepoPath(path);
  const normalizedSourcePath = normalizeRepoPath(sourcePath);

  if (normalizedPath !== "" && normalizedPath === normalizedSourcePath) return "target-source";
  if (/^config\/(?:.*\/)?(?:symbols|splits)\.txt$/.test(normalizedPath)) return "config-metadata";
  if (/^(?:include|src|libs\/[^/]+\/include)\/.+\.h(?:pp)?$/i.test(normalizedPath)) return "owning-header";
  if (/^src\/.+\.c(?:pp)?$/i.test(normalizedPath)) return "foreign-source";
  return "other";
}
