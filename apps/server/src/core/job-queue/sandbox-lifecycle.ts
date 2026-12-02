import { getDispatchState, getDispatchStateEffect, requireActiveLease } from "@server/core/harness-state";
import type { StateStore } from "@server/core/orchestrator-state";
import { emitSandboxDeletedEvent } from "./sandbox-events.js";
import { getJob } from "./kernel.js";
import type { SandboxDeleteReason, SandboxProvider } from "./sandbox.js";
import type { JobRecord } from "./types.js";
import { Data, Effect, Result, Schema } from "effect"
import { fromPromise, fromSync, runPromise } from "@server/core/shared/run"

export type SandboxLifecycleWarning = (message: string, error?: unknown) => void;

const SandboxDeletionContext = Schema.Struct({
  gameId: Schema.mutableKey(Schema.String),
  sandboxId: Schema.mutableKey(Schema.String),
  correlationId: Schema.mutableKey(Schema.String),
  causationId: Schema.mutableKey(Schema.String),
  traceId: Schema.mutableKey(Schema.String),
  jobId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  claimId: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
type SandboxDeletionContext = typeof SandboxDeletionContext.Type

export interface SandboxLifecycleDeps {
  sandboxProvider?: SandboxProvider;
  warn?: SandboxLifecycleWarning;
  retryDelay?: (milliseconds: number) => Promise<void>;
  settlementDeleteTimeoutMs?: number;
}

export const SandboxReconciliationResult = Schema.Struct({
  scanned: Schema.mutableKey(Schema.Number),
  kept: Schema.mutableKey(Schema.Number),
  deleted: Schema.mutableKey(Schema.Number),
  failed: Schema.mutableKey(Schema.Number),
  /** Failed creates' quota holds: released (allocations confirmed gone), still held, or expired (reported). */
  held_allocations: Schema.mutableKey(Schema.optionalKey(Schema.Struct({ released: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))), held: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))), expired: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))) })))
})
export type SandboxReconciliationResult = typeof SandboxReconciliationResult.Type

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function alreadyDeleted(store: StateStore, sandboxId: string): boolean {
  return Boolean(store.db.query(`SELECT 1 FROM game_events
    WHERE event_type = 'sandbox.deleted' AND subject_kind = 'sandbox' AND subject_id = ?
    LIMIT 1`).get(sandboxId));
}

function providerError(error: unknown): {
  name?: unknown;
  message?: unknown;
  status?: unknown;
  statusCode?: unknown;
  response?: { status?: unknown };
} {
  return error && typeof error === "object" ? error : {};
}

function isNotFound(error: unknown): boolean {
  const candidate = providerError(error);
  return candidate.name === "DaytonaNotFoundError"
    || candidate.status === 404
    || candidate.statusCode === 404
    || candidate.response?.status === 404;
}

function isTransientDeleteFailure(error: unknown): boolean {
  const candidate = providerError(error);
  const status = candidate.status ?? candidate.statusCode ?? candidate.response?.status;
  return status === 502
    || (candidate.name === "DaytonaConflictError"
      && typeof candidate.message === "string"
      && candidate.message.toLowerCase().includes("state change in progress"));
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** A settlement delete passed its deadline; the sandbox is left to reconciliation. */
class SettlementDeleteTimeoutError extends Data.TaggedError("SettlementDeleteTimeoutError")<{}> {}

/** `work`, failing with SettlementDeleteTimeoutError once `deadline` (epoch ms) passes. */
const beforeDeadline = <A, E>(work: Effect.Effect<A, E>, deadline: number | undefined): Effect.Effect<A, E | SettlementDeleteTimeoutError> =>
  deadline === undefined
    ? work
    : Effect.suspend(() => {
        const remaining = deadline - Date.now();
        const timeout = Effect.fail(new SettlementDeleteTimeoutError());
        return remaining <= 0 ? timeout : Effect.raceFirst(work, Effect.sleep(remaining).pipe(Effect.andThen(timeout)));
      });

type DeletionOutcome = "deleted" | "failed" | "skipped";

const deleteSandbox = Effect.fnUntraced(function* (
  store: StateStore,
  context: SandboxDeletionContext,
  reason: SandboxDeleteReason,
  deps: SandboxLifecycleDeps,
) {
  const provider = deps.sandboxProvider;
  if (!provider || (yield* fromSync(() => alreadyDeleted(store, context.sandboxId)))) return "skipped" as DeletionOutcome;
  const warn = deps.warn ?? ((message: string, error?: unknown) => console.warn(message, error));
  const retryDelay = deps.retryDelay ?? delay;
  const deadline = reason === "settlement"
    ? Date.now() + (deps.settlementDeleteTimeoutMs ?? 120_000)
    : undefined;
  const timedOut = (): DeletionOutcome => {
    warn(`[sandbox] settlement delete timed out for ${context.sandboxId}; leaving to reconciliation`);
    return "failed";
  };
  const retryWaits = [5_000, 15_000];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const deletion = yield* beforeDeadline(fromPromise(() => provider.delete(context.sandboxId, reason)), deadline).pipe(Effect.result);
    if (Result.isSuccess(deletion)) break;
    if (deletion.failure._tag === "SettlementDeleteTimeoutError") return timedOut();
    const error = deletion.failure.cause;
    if (isNotFound(error)) break;
    const retryWait = retryWaits[attempt];
    if (retryWait !== undefined && isTransientDeleteFailure(error)) {
      const waited = yield* beforeDeadline(fromPromise(() => retryDelay(retryWait)), deadline).pipe(Effect.result);
      if (Result.isFailure(waited)) {
        if (waited.failure._tag === "SettlementDeleteTimeoutError") return timedOut();
        return yield* waited.failure;
      }
      continue;
    }
    warn(`[sandbox] failed to delete ${context.sandboxId} (${reason})`, error);
    return "failed" as DeletionOutcome;
  }
  const emitted = yield* fromSync(() => emitSandboxDeletedEvent(store, {
    gameId: context.gameId,
    sandboxId: context.sandboxId,
    correlationId: context.correlationId,
    causationId: context.causationId,
    traceId: context.traceId,
    reason,
    ...(context.jobId === undefined ? {} : { jobId: context.jobId }),
    ...(context.claimId === undefined ? {} : { claimId: context.claimId }),
  })).pipe(Effect.result);
  if (Result.isFailure(emitted)) {
    warn(`[sandbox] deleted ${context.sandboxId} (${reason}) but failed to emit sandbox.deleted`, emitted.failure.cause);
    return "failed" as DeletionOutcome;
  }
  return "deleted" as DeletionOutcome;
});

const jobDeletionContext = (job: JobRecord, sandboxId: string): SandboxDeletionContext => {
  const claimId = nonempty(job.payload.target_claim_id);
  return {
    gameId: job.gameId,
    sandboxId,
    correlationId: job.runId ?? job.jobId,
    causationId: job.causedByEventId ?? job.jobId,
    traceId: job.traceId ?? `trace-job-${job.jobId}`,
    jobId: job.jobId,
    ...(claimId === undefined ? {} : { claimId }),
  };
};

export function deleteSandboxForJob(
  store: StateStore,
  job: JobRecord,
  reason: Extract<SandboxDeleteReason, "settlement" | "reap">,
  deps: SandboxLifecycleDeps = {},
): Promise<boolean> {
  const sandboxId = nonempty(job.payload.sandbox_id);
  if (!sandboxId || !deps.sandboxProvider) return Promise.resolve(false);
  return runPromise(deleteSandbox(store, jobDeletionContext(job, sandboxId), reason, deps).pipe(
    Effect.map((result) => result === "deleted"),
  ));
}

export function deleteSandboxForRetryReprovision(
  store: StateStore,
  job: JobRecord,
  sandboxId: string,
  deps: SandboxLifecycleDeps = {},
): Promise<DeletionOutcome> {
  return runPromise(deleteSandbox(store, jobDeletionContext(job, sandboxId), "retry_reprovision", deps));
}

function hasActiveClaim(store: StateStore, claimId: string): boolean {
  const row = store.db.query("SELECT status FROM target_claims WHERE id = ?").get(claimId) as
    | { status: string }
    | null;
  return row?.status === "active";
}

function isLiveSandbox(
  store: StateStore,
  sandbox: { sandboxId: string; labels: Record<string, string> },
  gameId: string,
): { job: JobRecord; claimId: string } | null {
  const jobId = nonempty(sandbox.labels.job_id);
  const jobLeaseId = nonempty(sandbox.labels.job_lease_id);
  const dispatchLeaseId = nonempty(sandbox.labels.dispatch_lease_id);
  const claimId = nonempty(sandbox.labels.claim_id);
  const runId = nonempty(sandbox.labels.run_id);
  if (!jobId || !jobLeaseId || !dispatchLeaseId || !claimId || !runId) return null;

  const job = getJob(store, jobId);
  if (!job || job.kind !== "worker" || !["claimed", "running", "waiting"].includes(job.status)) return null;
  if (job.gameId !== gameId || job.runId !== runId) return null;
  if (job.payload.sandbox_id !== sandbox.sandboxId) return null;

  const activeLeaseId = getDispatchState(store, gameId)?.active_workflow?.lease_id;
  if (!activeLeaseId) return null;
  let dispatch: ReturnType<typeof requireActiveLease>;
  try {
    dispatch = requireActiveLease(store, activeLeaseId, gameId);
  } catch {
    return null;
  }
  if (dispatch.kind !== "run" || dispatch.workflow_id !== runId) return null;
  return hasActiveClaim(store, claimId) ? { job, claimId } : null;
}

export function reconcileSandboxes(
  store: StateStore,
  input: { gameId: string; at?: string },
  deps: SandboxLifecycleDeps = {},
): Promise<SandboxReconciliationResult> {
  return runPromise(Effect.gen(function* () {
    const provider = deps.sandboxProvider;
    const result: SandboxReconciliationResult = { scanned: 0, kept: 0, deleted: 0, failed: 0 };
    if (!provider) return result;
    const scan = yield* reconcileLabelledSandboxes(store, input, provider, deps, result);
    // After the label sweep (which may itself have deleted a failed create's allocation): release
    // the quota holds of failed creates whose allocations are now confirmed gone.
    const reconcileHeld = provider.reconcileHeldAllocations?.bind(provider);
    const holds = reconcileHeld
      ? yield* fromPromise(reconcileHeld).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    return holds && (holds.released.length || holds.held.length || holds.expired.length) ? { ...scan, held_allocations: holds } : scan;
  }));
}

const reconcileLabelledSandboxes = Effect.fnUntraced(function* (
  store: StateStore,
  input: { gameId: string; at?: string },
  provider: SandboxProvider,
  deps: SandboxLifecycleDeps,
  result: SandboxReconciliationResult,
) {
  const warn = deps.warn ?? ((message: string, error?: unknown) => console.warn(message, error));
  const listed = yield* fromPromise(() => provider.listByLabels({ game_id: input.gameId })).pipe(Effect.result);
  if (Result.isFailure(listed)) {
    warn(`[sandbox] failed to list sandboxes for ${input.gameId} during reconciliation`, listed.failure.cause);
    return { ...result, failed: 1 };
  }
  const sandboxes = listed.success;
  result.scanned = sandboxes.length;
  if (sandboxes.length === 0) return result;

  const harness = yield* getDispatchStateEffect(store, input.gameId);
  for (const sandbox of sandboxes) {
    const live = yield* fromSync(() => isLiveSandbox(store, sandbox, input.gameId));
    if (live) {
      result.kept += 1;
      continue;
    }
    const jobId = nonempty(sandbox.labels.job_id);
    const job = jobId ? getJob(store, jobId) : null;
    const claimId = nonempty(sandbox.labels.claim_id);
    const deletion = yield* deleteSandbox(store, {
      gameId: input.gameId,
      sandboxId: sandbox.sandboxId,
      correlationId: nonempty(sandbox.labels.run_id) ?? job?.runId ?? sandbox.sandboxId,
      causationId: job?.causedByEventId ?? harness?.caused_by_event_id ?? sandbox.sandboxId,
      traceId: job?.traceId ?? nonempty(sandbox.labels.trace_id) ?? harness?.trace_id ?? `trace-sandbox-${sandbox.sandboxId}`,
      ...(jobId === undefined ? {} : { jobId }),
      ...(claimId === undefined ? {} : { claimId }),
    }, "reconciliation", { sandboxProvider: provider, warn, ...(deps.retryDelay ? { retryDelay: deps.retryDelay } : {}) });
    if (deletion === "deleted" || deletion === "skipped") result.deleted += 1;
    else result.failed += 1;
  }
  return result;
});
