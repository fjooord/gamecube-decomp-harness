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

// TODO(port:S-STRUCT) DispatchHandoffRequest stays a TypeScript type: it uses the imported type EventActor.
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

// TODO(port:S-STRUCT) DispatchLease stays a TypeScript type: it uses DispatchHandoffRequest, which stays a TypeScript type.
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

// TODO(port:S-STRUCT) QueuedDispatchRequest stays a TypeScript type: it uses the imported type EventActor.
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

// TODO(port:S-STRUCT) DispatchState stays a TypeScript type: it uses DispatchLease, which stays a TypeScript type.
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

// TODO(port:S-STRUCT) TransitionContext stays a TypeScript type: it uses the imported type EventActor.
export interface TransitionContext {
  gameId?: string;
  commandId: string;
  causationId?: string;
  actor: EventActor;
  correlationId: string;
  spanId?: string;
  now?: string;
}

// TODO(port:S-STRUCT) RequestDispatchInput stays a TypeScript type: it uses TransitionContext, which stays a TypeScript type.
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

// TODO(port:S-STRUCT) CancelDispatchRequestInput stays a TypeScript type: it uses TransitionContext, which stays a TypeScript type.
export interface CancelDispatchRequestInput extends TransitionContext {
  kind: DispatchKind;
  workflowId: string;
  reason: string;
}

// TODO(port:S-STRUCT) ReleaseDispatchInput stays a TypeScript type: it uses TransitionContext, which stays a TypeScript type.
export interface ReleaseDispatchInput extends TransitionContext {
  leaseId: string;
  handoffSnapshotId?: string;
}

// TODO(port:S-STRUCT) RecoverDispatchInput stays a TypeScript type: it uses TransitionContext, which stays a TypeScript type.
export interface RecoverDispatchInput extends TransitionContext {
  leaseId: string;
  recoveryReason: string;
  cancelledSubjectIds: string[];
}

// TODO(port:S-STRUCT) DispatchAcquiredDecision stays a TypeScript type: it uses DispatchState, which stays a TypeScript type.
export interface DispatchAcquiredDecision {
  queued: false;
  leaseId: string;
  acquiredEventId: string;
  state: DispatchState;
}

// TODO(port:S-STRUCT) DispatchQueuedDecision stays a TypeScript type: it uses DispatchLease, which stays a TypeScript type.
export interface DispatchQueuedDecision {
  queued: true;
  blockedBy: DispatchLease;
  state: DispatchState;
}

// TODO(port:S-ALIAS) RequestDispatchDecision stays a TypeScript type: it uses DispatchAcquiredDecision, which stays a TypeScript type.
export type RequestDispatchDecision = DispatchAcquiredDecision | DispatchQueuedDecision;

// TODO(port:S-STRUCT) DispatchSuccessorActivationContext stays a TypeScript type: it uses the imported type EventActor.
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

// TODO(port:S-STRUCT) ReleaseDispatchResult stays a TypeScript type: it uses DispatchState, which stays a TypeScript type.
export interface ReleaseDispatchResult {
  state: DispatchState;
  releasedEventId?: string;
  acquiredEventId?: string;
  successorActivation?: DispatchSuccessorActivationContext;
}

// TODO(port:S-STRUCT) DispatchRecoveryResult stays a TypeScript type: it uses DispatchState, which stays a TypeScript type.
export interface DispatchRecoveryResult {
  recovered: true;
  cancelledSubjectIds: string[];
  state: DispatchState;
}
