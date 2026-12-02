import type { StateStore } from "@server/core/orchestrator-state";
import {
  appendGameEvent,
  eventSpan,
  type AppendedGameEvent,
  type JsonObject,
} from "@server/core/harness-state/events.js";
import { Schema } from "effect"

export const SandboxEventActor = Schema.Literals(["operator", "runner"])
export type SandboxEventActor = typeof SandboxEventActor.Type
export const SandboxDeleteReason = Schema.Literals(["settlement", "reap", "reconciliation", "provision_failure", "retry_reprovision"])
export type SandboxDeleteReason = typeof SandboxDeleteReason.Type

const SandboxEventContext = Schema.Struct({
  gameId: Schema.mutableKey(Schema.String),
  sandboxId: Schema.mutableKey(Schema.String),
  correlationId: Schema.mutableKey(Schema.String),
  causationId: Schema.mutableKey(Schema.String),
  traceId: Schema.mutableKey(Schema.String),
  actor: Schema.mutableKey(Schema.optionalKey(SandboxEventActor)),
  occurredAt: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  parentSpanId: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String)))
})
type SandboxEventContext = typeof SandboxEventContext.Type

export const SandboxCreatedEventInput = Schema.Struct({
  ...SandboxEventContext.fields,
  snapshot: Schema.mutableKey(Schema.String),
  cpu: Schema.mutableKey(Schema.Number),
  memoryGiB: Schema.mutableKey(Schema.Number),
  diskGiB: Schema.mutableKey(Schema.Number),
  jobId: Schema.mutableKey(Schema.String),
  claimId: Schema.mutableKey(Schema.String),
  workerStateId: Schema.mutableKey(Schema.String)
})
export type SandboxCreatedEventInput = typeof SandboxCreatedEventInput.Type

export const SandboxDeletedEventInput = Schema.Struct({
  ...SandboxEventContext.fields,
  reason: Schema.mutableKey(SandboxDeleteReason),
  jobId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  claimId: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
export type SandboxDeletedEventInput = typeof SandboxDeletedEventInput.Type

function appendSandboxEvent(
  store: StateStore,
  input: SandboxEventContext,
  eventType: "sandbox.created" | "sandbox.deleted",
  payload: JsonObject,
): AppendedGameEvent {
  return appendGameEvent(store.db, {
    eventType,
    gameId: input.gameId,
    subjectKind: "sandbox",
    subjectId: input.sandboxId,
    correlationId: input.correlationId,
    causationId: input.causationId,
    traceId: input.traceId,
    ...eventSpan(input.parentSpanId),
    actor: input.actor ?? "runner",
    ...(input.occurredAt === undefined ? {} : { occurredAt: input.occurredAt }),
    payload,
  });
}

export function emitSandboxCreatedEvent(
  store: StateStore,
  input: SandboxCreatedEventInput,
): AppendedGameEvent {
  return appendSandboxEvent(store, input, "sandbox.created", {
    sandbox_id: input.sandboxId,
    snapshot: input.snapshot,
    cpu: input.cpu,
    memory_gib: input.memoryGiB,
    disk_gib: input.diskGiB,
    job_id: input.jobId,
    claim_id: input.claimId,
    worker_state_id: input.workerStateId,
  });
}

export function emitSandboxDeletedEvent(
  store: StateStore,
  input: SandboxDeletedEventInput,
): AppendedGameEvent {
  return appendSandboxEvent(store, input, "sandbox.deleted", {
    sandbox_id: input.sandboxId,
    reason: input.reason,
    ...(input.jobId === undefined ? {} : { job_id: input.jobId }),
    ...(input.claimId === undefined ? {} : { claim_id: input.claimId }),
  });
}
