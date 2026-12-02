import type { EventActor } from "./events.js";
import { Schema } from "effect"

export const DispatchKind = Schema.Literals(["run", "pr", "sync"])
export type DispatchKind = typeof DispatchKind.Type
export const DispatchLeaseStatus = Schema.Literals(["acquiring", "active", "blocked", "releasing"])
export type DispatchLeaseStatus = typeof DispatchLeaseStatus.Type

export const Blocker = Schema.Struct({
  code: Schema.mutableKey(Schema.String),
  message: Schema.mutableKey(Schema.String),
  source_kind: Schema.mutableKey(Schema.String),
  source_id: Schema.mutableKey(Schema.String),
  recoverable: Schema.mutableKey(Schema.Boolean)
})
export type Blocker = typeof Blocker.Type

export interface DispatchHandoffRequest {
  target_kind: DispatchKind;
  target_workflow_id: string;
  reason: string;
  requested_at: string;
  requested_by: EventActor;
  request_command_id: string;
  request_root_span_id: string;
  request_event_id: string;
}

export interface DispatchLease {
  kind: DispatchKind;
  workflow_id: string;
  lease_id: string;
  status: DispatchLeaseStatus;
  acquired_at: string;
  heartbeat_at: string;
  requested_handoff?: DispatchHandoffRequest;
  blockers: Blocker[];
}

export interface QueuedDispatchRequest {
  kind: DispatchKind;
  workflow_id: string;
  reason: string;
  requested_at: string;
  requested_by: EventActor;
  request_command_id: string;
  request_root_span_id: string;
  request_event_id: string;
}

export interface DispatchState {
  game_id: string;
  revision: number;
  active_workflow: DispatchLease | null;
  blockers: Blocker[];
  queued_dispatch_requests: QueuedDispatchRequest[];
  trace_id: string;
  caused_by_event_id: string | null;
  created_at: string;
  updated_at: string;
}

export const InitializeDispatchStateInput = Schema.Struct({
  gameId: Schema.mutableKey(Schema.String),
  traceId: Schema.mutableKey(Schema.String),
  now: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type InitializeDispatchStateInput = typeof InitializeDispatchStateInput.Type

export interface TransitionContext {
  gameId?: string;
  commandId: string;
  causationId?: string;
  actor: EventActor;
  correlationId: string;
  spanId?: string;
  now?: string;
}

export interface RequestDispatchInput extends TransitionContext {
  handoffOnQueue?: boolean;
  kind: DispatchKind;
  workflowId: string;
  reason: string;
}

export const HeartbeatDispatchInput = Schema.Struct({
  leaseId: Schema.mutableKey(Schema.String),
  gameId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  now: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type HeartbeatDispatchInput = typeof HeartbeatDispatchInput.Type

export interface CancelDispatchRequestInput extends TransitionContext {
  kind: DispatchKind;
  workflowId: string;
  reason: string;
}

export interface ReleaseDispatchInput extends TransitionContext {
  leaseId: string;
  handoffSnapshotId?: string;
}

export interface RecoverDispatchInput extends TransitionContext {
  leaseId: string;
  recoveryReason: string;
  cancelledSubjectIds: string[];
}

export interface DispatchAcquiredDecision {
  queued: false;
  leaseId: string;
  acquiredEventId: string;
  state: DispatchState;
}

export interface DispatchQueuedDecision {
  queued: true;
  blockedBy: DispatchLease;
  state: DispatchState;
}

export type RequestDispatchDecision = DispatchAcquiredDecision | DispatchQueuedDecision;

export interface DispatchSuccessorActivationContext {
  actor: EventActor;
  commandId: string;
  correlationId: string;
  causationId: string;
  spanId: string;
  kind: DispatchKind;
  workflowId: string;
  leaseId: string;
}

export interface ReleaseDispatchResult {
  state: DispatchState;
  releasedEventId?: string;
  acquiredEventId?: string;
  successorActivation?: DispatchSuccessorActivationContext;
}

export interface DispatchRecoveryResult {
  recovered: true;
  cancelledSubjectIds: string[];
  state: DispatchState;
}
