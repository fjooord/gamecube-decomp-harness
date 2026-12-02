import type { SyncMergePolicy } from "@server/core/game-registry/runtime-options.js";
import type { EventActor, JsonObject } from "@server/core/harness-state/events.js";
import type { Blocker } from "@server/core/harness-state/types.js";
import { Schema } from "effect"

export const SYNC_STATUSES = [
  "requested",
  "ingesting",
  "reconciling",
  "validating",
  "validated",
  "publishing",
  "published",
  "blocked",
  "cancelled",
] as const;

export type SyncStatus = (typeof SYNC_STATUSES)[number];

// sync.pr_push_* events intentionally use subject_kind "sync_push", not this sync_workflow union.
export const SYNC_WORKFLOW_EVENT_TYPES = [
  "sync.requested",
  "sync.observation_refreshed",
  "sync.discord_refresh_requested",
  "sync.discord_refresh_completed",
  "sync.ingesting",
  "sync.reconciling",
  "sync.staging_progressed",
  "sync.validating",
  "sync.validated",
  "sync.publishing",
  "sync.blocked",
  "sync.reconciliation_blocked",
  "sync.recovered",
  "sync.cancelled",
  "sync.boundary_published",
  "sync.published",
] as const;

export type SyncWorkflowEventType = (typeof SYNC_WORKFLOW_EVENT_TYPES)[number];
// TODO(port:S-ALIAS) SyncEventType stays a TypeScript type: it uses SyncWorkflowEventType, which stays a TypeScript type.
export type SyncEventType = SyncWorkflowEventType;

// TODO(port:S-STRUCT) SyncReconciliationBlockedPayload stays a TypeScript type: it uses the imported type JsonObject.
export interface SyncReconciliationBlockedPayload extends JsonObject {
  conflict_identities: string[];
  conflicts_awaiting_operator: number;
}

// TODO(port:S-STRUCT) SyncObservationRefreshedPayload stays a TypeScript type: it uses the imported type JsonObject.
export interface SyncObservationRefreshedPayload extends JsonObject {
  prior_upstream_revision: string;
  observed_upstream_revision: string;
  merged_pr_ids: string[];
  corpus_batch_ids: string[];
  knowledge_only: boolean;
  observation_source_identity: string;
  state_revision: number;
}

// TODO(port:S-STRUCT) SyncRecoveredPayload stays a TypeScript type: it uses SyncStatus, which stays a TypeScript type.
export interface SyncRecoveredPayload {
  staging_preserved: boolean;
  staging_discarded: boolean;
  resume_stage: SyncStatus | null;
  recovery_reason: string;
  untouched_submodule_heads?: JsonObject[];
}

// TODO(port:S-STRUCT) SyncCancelledPayload stays a TypeScript type: it uses the imported type JsonObject.
export interface SyncCancelledPayload {
  discarded_staging_workspace_id: string | null;
  untouched_harness_head: string;
  untouched_submodule_heads: JsonObject[];
}

// TODO(port:S-STRUCT) SyncSubmodulePointer stays a TypeScript type: it uses the imported type JsonObject.
export interface SyncSubmodulePointer extends JsonObject {
  path: string;
  gitlink_head: string;
  checked_out_head: string;
}

// TODO(port:S-STRUCT) SyncBoundaryPublishedPayload stays a TypeScript type: it uses the imported type JsonObject.
export interface SyncBoundaryPublishedPayload extends JsonObject {
  upstream_revision: string;
  knowledge_intake: JsonObject;
  validation_evidence: JsonObject;
}

export const SyncIntake = Schema.Struct({
  upstream_from: Schema.mutableKey(Schema.String),
  upstream_to: Schema.mutableKey(Schema.String),
  merged_pr_ids: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  corpus_batch_ids: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  knowledge_only: Schema.mutableKey(Schema.Boolean)
})
export type SyncIntake = typeof SyncIntake.Type

// TODO(port:S-STRUCT) SyncStagingProgress stays a TypeScript type: it uses the imported type SyncMergePolicy.
export interface SyncStagingProgress {
  workspace_id: string;
  commits_behind: number;
  merge_policy?: SyncMergePolicy;
  minor_conflicts_resolved: number;
  conflicts_awaiting_operator: number;
  auto_resolved_paths?: string[];
  workspace_path?: string;
  harness_head_sha?: string;
  staging_head_sha?: string;
  observed_upstream?: string;
  validated_upstream?: string;
  last_durable_stage?: "workspace_created" | "harness_merged" | "pr_series_reconciled" | "validated";
  merge_in_progress?: boolean;
  conflicting_paths?: string[];
  pr_workspaces?: Array<{
    series_id: string;
    branch: string;
    workspace_path: string;
    source_head: string;
    staging_head?: string;
    auto_resolved_paths?: string[];
    conflicting_paths?: string[];
  }>;
  validation_evidence?: JsonObject;
}

export const SyncPrReconciliationResult = Schema.Literals(["clean", "auto_resolved", "needs_operator"])
export type SyncPrReconciliationResult = typeof SyncPrReconciliationResult.Type

export const SyncPrReconciliation = Schema.Struct({
  series_id: Schema.mutableKey(Schema.String),
  branch: Schema.mutableKey(Schema.String),
  result: Schema.mutableKey(SyncPrReconciliationResult),
  pushed: Schema.mutableKey(Schema.Boolean)
})
export type SyncPrReconciliation = typeof SyncPrReconciliation.Type

// TODO(port:S-STRUCT) SyncPublication stays a TypeScript type: it uses the imported type JsonObject.
export interface SyncPublication {
  remote_application_id?: string;
  prior_head: string;
  new_head: string;
  knowledge_intake: JsonObject;
}

// TODO(port:S-STRUCT) SyncState stays a TypeScript type: it uses SyncStatus, which stays a TypeScript type.
export interface SyncState {
  sync_id: string;
  game_id: string;
  revision: number;
  status: SyncStatus;
  trace_id: string;
  caused_by_event_id: string;
  blockers: Blocker[];
  created_at: string;
  updated_at: string;
  latest_event_sequence: number;
  intake: SyncIntake;
  staging: SyncStagingProgress | null;
  pr_reconciliation: SyncPrReconciliation[];
  publication: SyncPublication | null;
  blocked_origin_status: SyncStatus | null;
  validation_evidence: JsonObject | null;
  resolved_conflict_paths: string[];
}

// TODO(port:S-STRUCT) SyncTransitionPatch stays a TypeScript type: it uses SyncStatus, which stays a TypeScript type.
export interface SyncTransitionPatch {
  status?: SyncStatus;
  blockers?: Blocker[];
  intake?: SyncIntake;
  staging?: SyncStagingProgress | null;
  prReconciliation?: SyncPrReconciliation[];
  publication?: SyncPublication | null;
  validationEvidence?: JsonObject | null;
  resolvedConflictPaths?: string[];
}

// TODO(port:S-STRUCT) SyncTransitionInput stays a TypeScript type: it uses the imported type EventActor.
export interface SyncTransitionInput {
  actor: EventActor;
  commandId: string;
  correlationId: string;
  causationId?: string;
  eventType?: SyncWorkflowEventType;
  expectedRevision: number;
  occurredAt?: string;
  patch: SyncTransitionPatch;
  payload?: JsonObject;
  spanId?: string;
  parentSpanId?: string;
}

// TODO(port:S-STRUCT) RecordSyncRequestedInput stays a TypeScript type: it uses the imported type EventActor.
export interface RecordSyncRequestedInput {
  gameId: string;
  intake: SyncIntake;
  observationSourceIdentity: string;
  syncId?: string;
  traceId?: string;
  actor: EventActor;
  commandId: string;
  correlationId: string;
  spanId?: string;
  occurredAt?: string;
}
